import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { upsertContact, conversationOn } from "@/lib/contacts";
import { handleInbound } from "@/lib/conversations";
import { env } from "@/lib/env";
import { enqueue } from "@/lib/queue";
import { contextOf } from "./index";
import { API, enc, linkedinToken, liFetch, orgUrn } from "./linkedin";
import type { ChannelContext } from "./types";
import { ChannelError } from "./types";

/**
 * The LinkedIn jobs, all per channel (one company Page):
 *   linkedin.sync   every 10 minutes: new comments on the Page's posts of the last 30 days → inbox
 *   linkedin.leads  every 15 minutes (and on a lead webhook): Lead Gen Form responses → customers + follow-up
 *   linkedin.stats  daily: followers and impressions/clicks for the Page and its posts
 *
 * Calls are kept small (LinkedIn's daily limits are per app and per member): at most 20 posts and a few
 * pages of comments per run, and a 429 stops the run until next time.
 */

type Obj = Record<string, unknown>;
type Channel = typeof schema.channels.$inferSelect;
const o = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const s = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0);

export const SYNC_EVERY = { comments: 10, leads: 15, stats: 24 * 60 } as const;
const LOOKBACK_DAYS = 30;
const MAX_POSTS = 20;
const MAX_COMMENT_PAGES = 4;

// ------------------------------------------------------------------ cursors

export async function getCursor(channelId: string, key: string) {
  const [r] = await db.select().from(schema.linkedinCursors).where(and(eq(schema.linkedinCursors.channelId, channelId), eq(schema.linkedinCursors.key, key)));
  return r?.cursor ?? "";
}

export async function setCursor(channelId: string, key: string, cursor: string) {
  await db
    .insert(schema.linkedinCursors)
    .values({ channelId, key, cursor })
    .onConflictDoUpdate({ target: [schema.linkedinCursors.channelId, schema.linkedinCursors.key], set: { cursor, updatedAt: new Date() } });
}

/** sweep(): queue each LinkedIn job whose last run is older than its interval. */
export async function planLinkedInJobs() {
  let queued = 0;
  for (const [job, minutes] of Object.entries(SYNC_EVERY) as Array<[keyof typeof SYNC_EVERY, number]>) {
    const due = await db.execute<{ id: string; business_id: string }>(sql`
      select c.id, c.business_id from channels c
      where c.kind = 'linkedin' and c.status <> 'paused' and c.secrets <> ''
        and not exists (select 1 from linkedin_cursors k where k.channel_id = c.id and k.key = ${`run:${job}`}
                        and k.updated_at > now() - make_interval(mins => ${minutes}))
      limit 200`);
    const kind = job === "comments" ? "linkedin.sync" : job === "leads" ? "linkedin.leads" : "linkedin.stats";
    for (const r of due.rows) {
      const id = await enqueue(kind, { channelId: r.id }, { businessId: r.business_id, dedupeKey: `${kind}:${r.id}`, maxAttempts: 3 });
      if (id) queued++;
    }
  }
  return queued;
}

async function loadChannel(channelId: string) {
  const [ch] = await db.select().from(schema.channels).where(and(eq(schema.channels.id, channelId), eq(schema.channels.kind, "linkedin")));
  return ch && ch.status !== "paused" ? ch : null;
}

/** A dead sign-in is shown on the channel card; anything else is left to the job's retries. */
async function noteFailure(ch: Channel, e: unknown) {
  if (e instanceof ChannelError && e.code === "expired") {
    await db.update(schema.channels).set({ status: "error", lastError: e.message }).where(eq(schema.channels.id, ch.id));
    return true;
  }
  return false;
}

// ------------------------------------------------------------------ comments → inbox

type LiComment = { id?: string; commentUrn?: string; $URN?: string; actor?: string; agent?: string; created?: { time?: number }; message?: { text?: string }; object?: string; parentComment?: string };

/** The Page's recent posts: those Seseo published plus whatever LinkedIn lists for the author. */
export async function recentPostUrns(ch: Channel, ctx: ChannelContext, token: string) {
  const since = Date.now() - LOOKBACK_DAYS * 86400_000;
  const ours = await db.execute<{ urn: string }>(sql`
    select results->${ch.id}->>'externalId' as urn from posts
    where business_id = ${ch.businessId} and channel_ids ? ${ch.id}
      and results->${ch.id}->>'externalId' like 'urn:li:%'
      and coalesce(scheduled_at, created_at) > ${new Date(since)}
    order by coalesce(scheduled_at, created_at) desc limit ${MAX_POSTS}`);
  const urns = new Set(ours.rows.map((r) => r.urn));
  try {
    const r = await liFetch<{ elements?: Array<{ id?: string; createdAt?: number; publishedAt?: number }> }>(
      `${API}/rest/posts?q=author&author=${enc(orgUrn(ch.externalId))}&count=${MAX_POSTS}&sortBy=CREATED`,
      { token, ctx },
    );
    for (const p of r.json.elements ?? []) if (p.id && (p.publishedAt ?? p.createdAt ?? Date.now()) > since) urns.add(p.id);
  } catch (e) {
    if (e instanceof ChannelError && (e.code === "rate_limited" || e.code === "expired")) throw e;
    // Listing needs r_organization_social; Seseo's own posts are still followed.
  }
  return [...urns].slice(0, MAX_POSTS);
}

/** Names of members can't always be read by apps; a Page's name can. Unknown people stay "LinkedIn member". */
async function actorName(actor: string, token: string, ctx: ChannelContext, cache: Map<string, string | undefined>) {
  if (cache.has(actor)) return cache.get(actor);
  let name: string | undefined;
  try {
    if (actor.startsWith("urn:li:organization:")) {
      const r = await liFetch<{ localizedName?: string }>(`${API}/rest/organizations/${actor.split(":").pop()}`, { token, ctx });
      name = r.json.localizedName;
    } else if (actor.startsWith("urn:li:person:")) {
      const r = await liFetch<{ localizedFirstName?: string; localizedLastName?: string }>(`${API}/rest/people/(id:${enc(actor.split(":").pop() ?? "")})`, { token, ctx });
      name = [r.json.localizedFirstName, r.json.localizedLastName].filter(Boolean).join(" ") || undefined;
    }
  } catch (e) {
    if (e instanceof ChannelError && e.code === "rate_limited") throw e;
  }
  cache.set(actor, name);
  return name;
}

/** The linkedin.sync job: new comments on the Page's recent posts go to the inbox as comment conversations. */
export async function syncLinkedInComments(channelId: string) {
  const ch = await loadChannel(channelId);
  if (!ch) return { skipped: "channel gone or paused" };
  await setCursor(ch.id, "run:comments", new Date().toISOString());
  if (env.deliveryMode === "dry-run") return { skipped: "dry-run" };
  const ctx = contextOf(ch);
  const page = orgUrn(ch.externalId);
  let stored = 0;
  const names = new Map<string, string | undefined>();
  try {
    const token = await linkedinToken(ctx);
    for (const urn of await recentPostUrns(ch, ctx, token)) {
      const key = `comments:${urn}`;
      const since = Number(await getCursor(ch.id, key)) || 0;
      let newest = since;
      const fresh: LiComment[] = [];
      for (let p = 0; p < MAX_COMMENT_PAGES; p++) {
        const r = await liFetch<{ elements?: LiComment[]; paging?: { total?: number } }>(`${API}/rest/socialActions/${enc(urn)}/comments?count=50&start=${p * 50}`, { token, ctx });
        const els = r.json.elements ?? [];
        let older = false;
        for (const c of els) {
          const at = c.created?.time ?? 0;
          if (at <= since) {
            older = true;
            continue;
          }
          fresh.push(c);
          newest = Math.max(newest, at);
        }
        if (older || els.length < 50) break;
      }
      for (const c of fresh.reverse()) {
        const actor = s(c.actor);
        const commentUrn = c.commentUrn ?? c.$URN ?? (c.id ? `urn:li:comment:(${c.object ?? urn},${c.id})` : "");
        if (!actor || !commentUrn || actor === page || !c.message?.text) continue; // our own replies, or empty
        const [known] = await db
          .select({ id: schema.contactIdentities.id })
          .from(schema.contactIdentities)
          .where(and(eq(schema.contactIdentities.businessId, ch.businessId), eq(schema.contactIdentities.channelKind, "linkedin"), eq(schema.contactIdentities.handle, actor)));
        const name = known ? undefined : await actorName(actor, token, ctx, names);
        const r = await handleInbound({
          type: "comment",
          channelKind: "linkedin",
          channelExternalId: ch.externalId,
          from: { handle: actor, name: name ?? (known ? undefined : actor.startsWith("urn:li:organization:") ? "LinkedIn Page" : "LinkedIn member") },
          externalId: commentUrn,
          postId: urn,
          parentId: c.parentComment,
          text: c.message.text,
          at: new Date(c.created?.time ?? Date.now()),
        });
        if (r.conversationId && !r.duplicate) stored++;
      }
      if (newest > since) await setCursor(ch.id, key, String(newest));
    }
  } catch (e) {
    if (await noteFailure(ch, e)) return { stored, error: "expired" };
    if (e instanceof ChannelError && e.code === "rate_limited") return { stored, error: "rate_limited" }; // next run picks up
    throw e;
  }
  return { stored };
}

// ------------------------------------------------------------------ lead gen forms → customers

type LeadAnswer = { questionId?: number | string; answerDetails?: { textQuestionAnswer?: { answer?: string }; multipleChoiceAnswer?: { options?: Array<number | string> } } };
type LeadResponse = {
  id?: string;
  owner?: Obj;
  leadType?: string;
  submittedAt?: number;
  versionedLeadGenFormUrn?: string;
  testLead?: boolean;
  formResponse?: { answers?: LeadAnswer[] };
};
type FormQuestion = { questionId?: number | string; name?: string; predefinedField?: string; question?: { localized?: Record<string, string> }; questionDetails?: Obj };

const FIELD: Record<string, string> = {
  FIRST_NAME: "firstName",
  LAST_NAME: "lastName",
  EMAIL: "email",
  WORK_EMAIL: "workEmail",
  PHONE_NUMBER: "phone",
  WORK_PHONE_NUMBER: "workPhone",
  COMPANY_NAME: "company",
  JOB_TITLE: "jobTitle",
  CITY: "city",
  COUNTRY: "country",
  SENIORITY: "seniority",
  INDUSTRY: "industry",
};

/** Lead owners to read for a Page: the Page itself, and any ad accounts listed on the channel. */
export function leadOwners(ch: Pick<Channel, "externalId" | "config">) {
  const ads = ((o(ch.config).sponsoredAccountIds as unknown[]) ?? []).map(String).filter((x) => /^\d+$/.test(x));
  return [
    { key: `leads:${orgUrn(ch.externalId)}`, param: `(organization:${enc(orgUrn(ch.externalId))})`, leadType: "ORGANIZATION_PRODUCT" },
    ...ads.map((id) => ({ key: `leads:urn:li:sponsoredAccount:${id}`, param: `(sponsoredAccount:${enc(`urn:li:sponsoredAccount:${id}`)})`, leadType: "SPONSORED" })),
  ];
}

async function formQuestions(formUrn: string, token: string, ctx: ChannelContext, cache: Map<string, { name: string; questions: Map<string, { field?: string; label: string }> }>) {
  const formId = formUrn.match(/urn:li:leadGenForm:(\d+)/)?.[1] ?? "";
  if (cache.has(formId)) return cache.get(formId)!;
  const out = { name: "", questions: new Map<string, { field?: string; label: string }>() };
  if (formId) {
    try {
      const r = await liFetch<{ name?: string; content?: { questions?: FormQuestion[] } }>(`${API}/rest/leadForms/${formId}`, { token, ctx });
      out.name = r.json.name ?? "";
      for (const q of r.json.content?.questions ?? []) {
        const label = q.question?.localized ? Object.values(q.question.localized)[0] : (q.name ?? "");
        out.questions.set(String(q.questionId), { field: q.predefinedField ? FIELD[q.predefinedField] : undefined, label: label || q.name || `Question ${q.questionId}` });
      }
    } catch (e) {
      if (e instanceof ChannelError && e.code === "rate_limited") throw e;
    }
  }
  cache.set(formId, out);
  return out;
}

/** One lead → a customer (tagged linkedin-lead, with company and job title as facts) and an enquiry follow-up. */
export async function storeLead(ch: Channel, lead: LeadResponse, form: { name: string; questions: Map<string, { field?: string; label: string }> }) {
  const leadId = s(lead.id);
  if (!leadId) return { skipped: "no id" };
  const fields: Record<string, string> = {};
  const extra: Record<string, string> = {};
  for (const a of lead.formResponse?.answers ?? []) {
    const q = form.questions.get(String(a.questionId));
    const value = a.answerDetails?.textQuestionAnswer?.answer ?? (a.answerDetails?.multipleChoiceAnswer?.options ?? []).join(", ");
    if (!value) continue;
    if (q?.field) fields[q.field] = value;
    else extra[(q?.label ?? `Question ${a.questionId}`).slice(0, 60)] = value;
  }
  const email = fields.email || fields.workEmail;
  const phone = fields.phone || fields.workPhone;
  if (!email && !phone) return { skipped: "no email or phone in the form" };
  const name = [fields.firstName, fields.lastName].filter(Boolean).join(" ") || undefined;
  const facts: Record<string, string> = {
    ...(fields.company ? { company: fields.company } : {}),
    ...(fields.jobTitle ? { "job title": fields.jobTitle } : {}),
    ...(fields.seniority ? { seniority: fields.seniority } : {}),
    ...(fields.industry ? { industry: fields.industry } : {}),
    ...(fields.country ? { country: fields.country } : {}),
    ...(fields.workEmail && fields.email && fields.workEmail !== fields.email ? { "work email": fields.workEmail } : {}),
    ...extra,
  };
  const contact = await upsertContact(ch.businessId, {
    name,
    email,
    phone,
    city: fields.city,
    tags: ["linkedin-lead"],
    facts,
    source: { system: "linkedin", channel: "linkedin", leadForm: form.name || lead.versionedLeadGenFormUrn, leadId, leadType: lead.leadType },
  });
  // One follow-up per lead, however many times LinkedIn tells us about it.
  const related = `linkedin-lead:${leadId}`;
  const [already] = await db.select({ id: schema.followUps.id }).from(schema.followUps).where(and(eq(schema.followUps.businessId, ch.businessId), eq(schema.followUps.relatedId, related))).limit(1);
  if (already) return { contactId: contact.id, followUpId: already.id, duplicate: true };
  const conv = contact.phone ? await conversationOn(ch.businessId, contact.id, "whatsapp") : null;
  const conversation = conv ?? (contact.email ? await conversationOn(ch.businessId, contact.id, "email") : null);
  const [channel] = conversation ? await db.select().from(schema.channels).where(eq(schema.channels.id, conversation.channelId)) : [];
  const templates = ((channel?.config as { templates?: Record<string, string> })?.templates ?? {}) as Record<string, string>;
  const about = [fields.jobTitle, fields.company].filter(Boolean).join(" at ");
  const answers = Object.entries(extra).map(([k, v]) => `${k}: ${v}`).join("; ").slice(0, 300);
  const [f] = await db
    .insert(schema.followUps)
    .values({
      businessId: ch.businessId,
      contactId: contact.id,
      conversationId: conversation?.id ?? null,
      kind: "custom",
      dueAt: new Date(),
      brief: `They filled in the LinkedIn lead form${form.name ? ` "${form.name}"` : ""} on ${ch.name.replace(/^LinkedIn · /, "")}${about ? ` (${about})` : ""}${answers ? `. Their answers: ${answers}` : ""}. Introduce yourself, thank them for their interest on LinkedIn, and help them take the next step.`,
      templateName: templates.first_contact ?? null,
      cancelOn: ["replied"],
      relatedId: related,
      createdBy: "linkedin",
    })
    .returning({ id: schema.followUps.id });
  return { contactId: contact.id, followUpId: f.id };
}

/** The linkedin.leads job. With a lead id (from the webhook) only that response is fetched. */
export async function syncLinkedInLeads(channelId: string, opts: { leadId?: string } = {}) {
  const ch = await loadChannel(channelId);
  if (!ch) return { skipped: "channel gone or paused" };
  if (!opts.leadId) await setCursor(ch.id, "run:leads", new Date().toISOString());
  if (env.deliveryMode === "dry-run") return { skipped: "dry-run" };
  const cfg = o(ch.config);
  const blocked = o(cfg.leadsBlocked);
  if (!opts.leadId && blocked.at && Date.now() - Date.parse(s(blocked.at)) < 86400_000) return { skipped: "no Lead Sync access (checked again daily)" };
  const ctx = contextOf(ch);
  const forms = new Map<string, { name: string; questions: Map<string, { field?: string; label: string }> }>();
  let stored = 0;
  try {
    const token = await linkedinToken(ctx);
    if (opts.leadId) {
      const r = await liFetch<LeadResponse>(`${API}/rest/leadFormResponses/${enc(opts.leadId)}`, { token, ctx });
      const lead = { ...r.json, id: r.json.id ?? opts.leadId };
      if (!lead.testLead || process.env.LINKEDIN_ACCEPT_TEST_LEADS === "1") {
        const res = await storeLead(ch, lead, await formQuestions(s(lead.versionedLeadGenFormUrn), token, ctx, forms));
        if ("followUpId" in res && !res.duplicate) stored++;
      }
      return { stored };
    }
    for (const owner of leadOwners(ch)) {
      const since = Number(await getCursor(ch.id, owner.key)) || Date.now() - LOOKBACK_DAYS * 86400_000;
      let newest = since;
      for (let start = 0; start < 500; start += 50) {
        const url = `${API}/rest/leadFormResponses?q=owner&owner=${owner.param}&leadType=(leadType:${owner.leadType})&limitedToTestLeads=false&submittedAtTimeRange=(start:${since + 1},end:${Date.now()})&count=50&start=${start}`;
        const r = await liFetch<{ elements?: LeadResponse[] }>(url, { token, ctx });
        const els = r.json.elements ?? [];
        for (const lead of els) {
          if ((lead.submittedAt ?? 0) <= since && lead.submittedAt) continue;
          const res = await storeLead(ch, lead, await formQuestions(s(lead.versionedLeadGenFormUrn), token, ctx, forms));
          if ("followUpId" in res && !res.duplicate) stored++;
          newest = Math.max(newest, lead.submittedAt ?? 0);
        }
        if (els.length < 50) break;
      }
      if (newest > since) await setCursor(ch.id, owner.key, String(newest));
    }
    if (blocked.at) await db.update(schema.channels).set({ config: { ...cfg, leadsBlocked: null } }).where(eq(schema.channels.id, ch.id));
  } catch (e) {
    if (await noteFailure(ch, e)) return { stored, error: "expired" };
    if (e instanceof ChannelError && e.code === "forbidden") {
      // The app has no Lead Sync API access (or the member isn't allowed): say so once a day, not every 15 minutes.
      await db.update(schema.channels).set({ config: { ...cfg, leadsBlocked: { at: new Date().toISOString(), reason: e.message.slice(0, 200) } } }).where(eq(schema.channels.id, ch.id));
      return { stored, error: "forbidden" };
    }
    if (e instanceof ChannelError && e.code === "rate_limited") return { stored, error: "rate_limited" };
    throw e;
  }
  return { stored };
}

/**
 * A lead webhook from LinkedIn: find the Page (or ad account) it belongs to and fetch that lead now.
 * Returns how many lead jobs were queued.
 */
export async function queueLeadNotifications(body: unknown) {
  const items = Array.isArray(body) ? body : Array.isArray(o(body).events) ? (o(body).events as unknown[]) : [body];
  let queued = 0;
  for (const raw of items.slice(0, 100)) {
    const ev = o(raw);
    const owner = o(ev.owner);
    const org = s(owner.organization || ev.organization).match(/urn:li:organization:(\d+)/)?.[1];
    const ad = s(owner.sponsoredAccount || ev.sponsoredAccount).match(/urn:li:sponsoredAccount:(\d+)/)?.[1];
    const leadUrn = s(ev.leadGenFormResponse || ev.leadFormResponse || ev.lead);
    const leadId = leadUrn.replace(/^urn:li:leadGenFormResponse:/, "") || undefined;
    if (!org && !ad) continue;
    const chans = org
      ? await db.select().from(schema.channels).where(and(eq(schema.channels.kind, "linkedin"), eq(schema.channels.externalId, org)))
      : await db.execute<Channel>(sql`select id, business_id as "businessId" from channels where kind = 'linkedin' and config->'sponsoredAccountIds' ? ${ad!}`).then((r) => r.rows);
    for (const ch of chans) {
      const id = await enqueue("linkedin.leads", { channelId: ch.id, ...(leadId ? { leadId } : {}) }, { businessId: ch.businessId, dedupeKey: leadId ? `linkedin.lead:${leadId}` : `linkedin.leads:${ch.id}`, maxAttempts: 5 });
      if (id) queued++;
    }
  }
  return queued;
}

// ------------------------------------------------------------------ analytics

type ShareStats = { impressionCount?: number; uniqueImpressionsCount?: number; clickCount?: number; likeCount?: number; commentCount?: number; shareCount?: number; engagement?: number };

const statsRow = (t: ShareStats) => ({
  impressions: n(t.impressionCount),
  uniqueImpressions: n(t.uniqueImpressionsCount),
  clicks: n(t.clickCount),
  likes: n(t.likeCount),
  comments: n(t.commentCount),
  shares: n(t.shareCount),
  engagement: String(typeof t.engagement === "number" ? Math.round(t.engagement * 10000) / 10000 : 0),
});

async function putStats(ch: Channel, day: string, postUrn: string, row: ReturnType<typeof statsRow> & { followers?: number | null }) {
  await db
    .insert(schema.linkedinStats)
    .values({ businessId: ch.businessId, channelId: ch.id, day, postUrn, ...row })
    .onConflictDoUpdate({ target: [schema.linkedinStats.channelId, schema.linkedinStats.day, schema.linkedinStats.postUrn], set: row });
}

/** The linkedin.stats job: today's follower count and lifetime impressions/clicks for the Page and its recent posts. */
export async function syncLinkedInStats(channelId: string) {
  const ch = await loadChannel(channelId);
  if (!ch) return { skipped: "channel gone or paused" };
  await setCursor(ch.id, "run:stats", new Date().toISOString());
  if (env.deliveryMode === "dry-run") return { skipped: "dry-run" };
  const ctx = contextOf(ch);
  const day = new Date().toISOString().slice(0, 10);
  const org = orgUrn(ch.externalId);
  try {
    const token = await linkedinToken(ctx);
    // A sign-in that cannot be renewed: warn a week ahead, on the channel card.
    const exp = Number(ctx.secrets.expiresAt ?? 0);
    if (!ctx.secrets.refreshToken && exp && exp - Date.now() < 7 * 86400_000) {
      await db.update(schema.channels).set({ lastError: `LinkedIn sign-in ends on ${new Date(exp).toISOString().slice(0, 10)}. Press Continue with LinkedIn to renew it.` }).where(eq(schema.channels.id, ch.id));
    }
    const followers = await liFetch<{ firstDegreeSize?: number }>(`${API}/rest/networkSizes/${enc(org)}?edgeType=COMPANY_FOLLOWED_BY_COMPANY`, { token, ctx })
      .then((r) => n(r.json.firstDegreeSize))
      .catch((e) => {
        if (e instanceof ChannelError && (e.code === "rate_limited" || e.code === "expired")) throw e;
        return null;
      });
    const page = await liFetch<{ elements?: Array<{ totalShareStatistics?: ShareStats }> }>(`${API}/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${enc(org)}`, { token, ctx });
    await putStats(ch, day, "", { followers, ...statsRow(page.json.elements?.[0]?.totalShareStatistics ?? {}) });
    const urns = await recentPostUrns(ch, ctx, token);
    const shares = urns.filter((u) => u.startsWith("urn:li:share:"));
    const ugc = urns.filter((u) => u.startsWith("urn:li:ugcPost:"));
    let posts = 0;
    if (shares.length || ugc.length) {
      const list = (xs: string[]) => `List(${xs.map(enc).join(",")})`;
      const q = [shares.length ? `shares=${list(shares)}` : "", ugc.length ? `ugcPosts=${list(ugc)}` : ""].filter(Boolean).join("&");
      const r = await liFetch<{ elements?: Array<{ share?: string; ugcPost?: string; totalShareStatistics?: ShareStats }> }>(
        `${API}/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${enc(org)}&${q}`,
        { token, ctx },
      );
      for (const el of r.json.elements ?? []) {
        const urn = el.share ?? el.ugcPost;
        if (!urn) continue;
        await putStats(ch, day, urn, statsRow(el.totalShareStatistics ?? {}));
        posts++;
      }
    }
    return { followers, posts };
  } catch (e) {
    if (await noteFailure(ch, e)) return { error: "expired" };
    if (e instanceof ChannelError && e.code === "rate_limited") return { error: "rate_limited" };
    throw e;
  }
}

/** Latest analytics for the channels and posts of a business (for the Channels and Posts pages). */
export async function latestLinkedInStats(businessId: string) {
  const rows = await db.execute<{ channel_id: string; post_urn: string; day: string; followers: number | null; impressions: number; clicks: number; likes: number; comments: number; shares: number; engagement: string }>(sql`
    select distinct on (channel_id, post_urn) channel_id, post_urn, day::text as day, followers, impressions, clicks, likes, comments, shares, engagement
    from linkedin_stats where business_id = ${businessId} and day > now() - interval '60 days'
    order by channel_id, post_urn, day desc`);
  const pages = new Map<string, (typeof rows.rows)[number]>();
  const posts = new Map<string, (typeof rows.rows)[number]>();
  for (const r of rows.rows) (r.post_urn ? posts : pages).set(r.post_urn ? `${r.channel_id}:${r.post_urn}` : r.channel_id, r);
  return { pages, posts };
}
