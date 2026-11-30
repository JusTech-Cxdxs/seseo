import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { runAgent } from "@/lib/agent/engine";
import { contextOf } from "@/lib/channels";
import { commentObject, escapeCommentary, linkedin, linkedinAuthorizeUrl, linkedinToken, verifyLinkedIn, withInvite } from "@/lib/channels/linkedin";
import { connectPendingLinkedIn, finishLinkedInSignIn, pendingLinkedIn } from "@/lib/channels/linkedin-connect";
import { latestLinkedInStats, planLinkedInJobs, syncLinkedInComments, syncLinkedInLeads, syncLinkedInStats } from "@/lib/channels/linkedin-sync";
import { hmacHex } from "@/lib/channels/signature";
import { deliver } from "@/lib/conversations";
import { runJob } from "@/lib/jobs/handlers";
import { createAccount } from "@/lib/onboarding";
import { publishPost } from "@/lib/posts";
import { open, seal } from "@/lib/secret-box";
import { GET as webhookGet, POST as webhookPost } from "@/app/api/webhooks/linkedin/route";

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };

let biz: string;
let userId: string;
let ch: typeof schema.channels.$inferSelect;
const ORG = String(Math.floor(Math.random() * 1e9));
const POST_URN = `urn:li:share:${Date.now()}`;

beforeAll(async () => {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Lekki Office Supplies", industry: "retail" });
  biz = a.business.id;
  userId = a.user.id;
  await db.insert(schema.products).values({ businessId: biz, name: "Ergonomic office chair", price: 85_000_00, stock: 10 });
  await db.insert(schema.channels).values({ businessId: biz, kind: "whatsapp", name: "WhatsApp", externalId: `pn_${randomUUID().slice(0, 8)}`, config: { displayNumber: "+234 803 123 4567" }, secrets: seal(JSON.stringify({ accessToken: "wa" })) });
  [ch] = await db
    .insert(schema.channels)
    .values({ businessId: biz, kind: "linkedin", name: "LinkedIn · Lekki Office", externalId: ORG, config: { vanityName: "lekki-office" }, secrets: seal(JSON.stringify({ accessToken: "li-token", expiresAt: String(Date.now() + 50 * 86400_000), refreshToken: "li-rt" })) })
    .returning();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

/** A fake LinkedIn: each handler gets the call and returns a Response (first match wins). */
function linkedinApi(routes: Array<[RegExp | string, (c: Call) => Response | Promise<Response>]>) {
  const calls: Call[] = [];
  vi.stubEnv("SESEO_DELIVERY", "live");
  vi.stubEnv("LINKEDIN_CLIENT_ID", "li-client");
  vi.stubEnv("LINKEDIN_CLIENT_SECRET", "li-secret");
  vi.stubEnv("LINKEDIN_API_VERSION", "202610");
  vi.stubEnv("LINKEDIN_VIDEO_WAIT_TRIES", "1");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const raw = init.body;
    const body = raw instanceof URLSearchParams ? Object.fromEntries(raw) : typeof raw === "string" ? JSON.parse(raw) : raw instanceof Uint8Array ? `[${raw.byteLength} bytes]` : raw;
    const call = { url: String(url), method: init.method ?? "GET", body, headers: (init.headers ?? {}) as Record<string, string> };
    calls.push(call);
    for (const [m, h] of routes) if (typeof m === "string" ? call.url.includes(m) : m.test(call.url)) return h(call);
    return new Response(JSON.stringify({ message: "not stubbed" }), { status: 404 });
  });
  return calls;
}

const json = (v: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(v), { status: 200, ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });

describe("LinkedIn sign-in", () => {
  it("asks for the organization scopes with a signed state", () => {
    vi.stubEnv("LINKEDIN_CLIENT_ID", "li-client");
    const url = new URL(linkedinAuthorizeUrl("st4te"));
    expect(url.origin + url.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(url.searchParams.get("state")).toBe("st4te");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:3000/api/oauth/linkedin/callback");
    expect(url.searchParams.get("scope")!.split(" ")).toEqual(expect.arrayContaining(["w_organization_social", "r_organization_social", "rw_organization_admin", "r_organization_admin", "openid", "profile", "email"]));
  });

  it("swaps the code for tokens, lists the Pages the member administers and lets the owner pick", async () => {
    const a = String(Math.floor(Math.random() * 1e9));
    const b = String(Math.floor(Math.random() * 1e9));
    const calls = linkedinApi([
      ["/oauth/v2/accessToken", () => json({ access_token: "AT1", expires_in: 5_184_000, refresh_token: "RT1", refresh_token_expires_in: 31_536_000, scope: "w_organization_social,r_organization_social" })],
      ["/v2/userinfo", () => json({ sub: "member1", name: "Ada Obi" })],
      ["/rest/organizationAcls", () => json({ elements: [{ organization: `urn:li:organization:${a}`, role: "ADMINISTRATOR", state: "APPROVED" }, { organization: `urn:li:organization:${b}`, role: "ADMINISTRATOR", state: "APPROVED" }] })],
      [`/rest/organizations/${a}`, () => json({ id: Number(a), localizedName: "Lekki Office Supplies", vanityName: "lekki-office-supplies", logoV2: { original: "urn:li:image:logo1" } })],
      [`/rest/organizations/${b}`, () => json({ id: Number(b), localizedName: "Lekki Furniture", vanityName: "lekki-furniture" })],
      ["/rest/images/urn%3Ali%3Aimage%3Alogo1", () => json({ downloadUrl: "https://media.licdn.com/logo1.png" })],
    ]);
    const r = await finishLinkedInSignIn(biz, userId, "the-code");
    expect(r.pick).toBeTruthy();
    const ex = calls.find((c) => c.url.includes("accessToken"))!;
    expect(ex.body).toMatchObject({ grant_type: "authorization_code", code: "the-code", client_id: "li-client", client_secret: "li-secret", redirect_uri: "http://localhost:3000/api/oauth/linkedin/callback" });
    const acl = calls.find((c) => c.url.includes("organizationAcls"))!;
    expect(acl.url).toContain("q=roleAssignee&role=ADMINISTRATOR");
    expect(acl.headers.authorization).toBe("Bearer AT1");
    expect(acl.headers["LinkedIn-Version"]).toBe("202610");
    expect(acl.headers["X-Restli-Protocol-Version"]).toBe("2.0.0");

    // Only the person who signed in, in that business, sees the waiting list; tokens stay sealed.
    expect(await pendingLinkedIn(r.pick!, biz, "someone-else")).toBeNull();
    const p = await pendingLinkedIn(r.pick!, biz, userId);
    expect(p!.orgs.map((o) => o.name)).toEqual(["Lekki Office Supplies", "Lekki Furniture"]);
    expect(p!.secrets).not.toContain("AT1");

    const done = await connectPendingLinkedIn(r.pick!, biz, userId, [a]);
    expect(done.done).toEqual(["LinkedIn · Lekki Office Supplies"]);
    const [saved] = await db.select().from(schema.channels).where(and(eq(schema.channels.kind, "linkedin"), eq(schema.channels.externalId, a)));
    expect(saved.businessId).toBe(biz);
    expect(saved.config).toMatchObject({ vanityName: "lekki-office-supplies", logo: "https://media.licdn.com/logo1.png" });
    expect(saved.secrets).not.toContain("AT1");
    expect(JSON.parse(open(saved.secrets)!)).toMatchObject({ accessToken: "AT1", refreshToken: "RT1", memberId: "member1" });
    const [other] = await db.select().from(schema.channels).where(and(eq(schema.channels.kind, "linkedin"), eq(schema.channels.externalId, b)));
    expect(other).toBeUndefined();
    expect(await pendingLinkedIn(r.pick!, biz, userId)).toBeNull(); // used once
  });

  it("connects a single Page straight away", async () => {
    const a = String(Math.floor(Math.random() * 1e9));
    linkedinApi([
      ["/oauth/v2/accessToken", () => json({ access_token: "AT2", expires_in: 5_184_000 })],
      ["/v2/userinfo", () => json({ sub: "m2" })],
      ["/rest/organizationAcls", () => json({ elements: [{ organization: `urn:li:organization:${a}`, role: "ADMINISTRATOR", state: "APPROVED" }] })],
      [`/rest/organizations/${a}`, () => json({ localizedName: "Solo Page", vanityName: "solo" })],
    ]);
    const r = await finishLinkedInSignIn(biz, userId, "c2");
    expect(r.pick).toBeNull();
    expect(r.done).toEqual(["LinkedIn · Solo Page"]);
  });

  it("says so when the member administers no Page", async () => {
    linkedinApi([
      ["/oauth/v2/accessToken", () => json({ access_token: "AT3", expires_in: 5_184_000 })],
      ["/v2/userinfo", () => json({})],
      ["/rest/organizationAcls", () => json({ elements: [] })],
    ]);
    await expect(finishLinkedInSignIn(biz, userId, "c3")).rejects.toThrow(/not an administrator/);
  });

  it("renews a token a week before it expires and keeps it sealed", async () => {
    const calls = linkedinApi([["/oauth/v2/accessToken", () => json({ access_token: "AT-new", expires_in: 5_184_000 })]]);
    const [row] = await db
      .insert(schema.channels)
      .values({ businessId: biz, kind: "linkedin", name: "LinkedIn · Renew", externalId: String(Math.floor(Math.random() * 1e9)), secrets: seal(JSON.stringify({ accessToken: "AT-old", refreshToken: "RT-x", expiresAt: String(Date.now() + 3 * 86400_000) })) })
      .returning();
    expect(await linkedinToken(contextOf(row))).toBe("AT-new");
    expect(calls[0].body).toMatchObject({ grant_type: "refresh_token", refresh_token: "RT-x", client_id: "li-client" });
    const [after] = await db.select().from(schema.channels).where(eq(schema.channels.id, row.id));
    expect(JSON.parse(open(after.secrets)!)).toMatchObject({ accessToken: "AT-new", refreshToken: "RT-x" });
  });
});

describe("LinkedIn posting", () => {
  it("uploads a picture first, then creates the post as the Page and links to it", async () => {
    const calls = linkedinApi([
      ["/rest/images?action=initializeUpload", () => json({ value: { uploadUrl: "https://www.linkedin.com/dms-uploads/img1", image: "urn:li:image:C4D1" } })],
      ["https://cdn.example/chair.jpg", () => new Response(new Uint8Array([1, 2, 3, 4]))],
      ["/dms-uploads/img1", () => new Response("", { status: 201 })],
      ["/rest/posts", () => new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:7001" } })],
    ]);
    const [post] = await db.insert(schema.posts).values({ businessId: biz, caption: "New chairs in stock #officelife", media: [{ url: "https://cdn.example/chair.jpg", type: "image" }], channelIds: [ch.id], status: "scheduled", scheduledAt: new Date() }).returning();
    await publishPost(post.id);
    const order = calls.map((c) => `${c.method} ${c.url.replace(/\?.*$/, "")}`);
    expect(order).toEqual([
      "POST https://api.linkedin.com/rest/images",
      "GET https://cdn.example/chair.jpg",
      "PUT https://www.linkedin.com/dms-uploads/img1",
      "POST https://api.linkedin.com/rest/posts",
    ]);
    expect(calls[0].body).toEqual({ initializeUploadRequest: { owner: `urn:li:organization:${ORG}` } });
    expect(calls[2].headers.authorization).toBe("Bearer li-token");
    const create = calls[3];
    expect(create.headers["LinkedIn-Version"]).toBe("202610");
    expect(create.headers["X-Restli-Protocol-Version"]).toBe("2.0.0");
    expect(create.body).toMatchObject({ author: `urn:li:organization:${ORG}`, visibility: "PUBLIC", lifecycleState: "PUBLISHED", content: { media: { id: "urn:li:image:C4D1" } } });
    expect((create.body as { commentary: string }).commentary).toBe("New chairs in stock {hashtag|\\#|officelife}");
    const [p] = await db.select().from(schema.posts).where(eq(schema.posts.id, post.id));
    expect(p.status).toBe("published");
    expect(p.results[ch.id]).toMatchObject({ ok: true, externalId: "urn:li:share:7001", url: "https://www.linkedin.com/feed/update/urn:li:share:7001/" });
  });

  it("sends several pictures as a multi-image post, and a link as an article", async () => {
    let n = 0;
    const calls = linkedinApi([
      ["/rest/images?action=initializeUpload", () => json({ value: { uploadUrl: `https://www.linkedin.com/dms-uploads/i${++n}`, image: `urn:li:image:I${n}` } })],
      ["https://cdn.example/", () => new Response(new Uint8Array([9]))],
      ["/dms-uploads/", () => new Response("", { status: 201 })],
      ["/rest/posts", () => new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:7002" } })],
    ]);
    const ctx = contextOf(ch);
    await linkedin.publish!(ctx, { caption: "Lookbook", media: [{ url: "https://cdn.example/1.jpg", type: "image" }, { url: "https://cdn.example/2.jpg", type: "image" }] });
    const multi = calls.filter((c) => c.url.endsWith("/rest/posts")).at(-1)!;
    expect((multi.body as { content: unknown }).content).toEqual({ multiImage: { images: [{ id: "urn:li:image:I1" }, { id: "urn:li:image:I2" }] } });
    await linkedin.publish!(ctx, { caption: "Our guide to a healthy desk setup https://lekki.example/guide", media: [] });
    const article = calls.filter((c) => c.url.endsWith("/rest/posts")).at(-1)!;
    expect((article.body as { content: unknown }).content).toEqual({ article: { source: "https://lekki.example/guide", title: "Our guide to a healthy desk setup" } });
  });

  it("uploads a video in parts and finalizes it with the ETags", async () => {
    const calls = linkedinApi([
      ["/rest/videos?action=initializeUpload", () => json({ value: { video: "urn:li:video:V1", uploadToken: "tok", uploadInstructions: [{ uploadUrl: "https://www.linkedin.com/up/p1", firstByte: 0, lastByte: 4 }, { uploadUrl: "https://www.linkedin.com/up/p2", firstByte: 5, lastByte: 7 }] } })],
      ["https://cdn.example/v.mp4", () => new Response(new Uint8Array(8))],
      ["/up/p1", () => new Response("", { headers: { etag: '"e1"' } })],
      ["/up/p2", () => new Response("", { headers: { etag: '"e2"' } })],
      ["/rest/videos?action=finalizeUpload", () => json({})],
      ["/rest/videos/", () => json({ status: "AVAILABLE" })],
      ["/rest/posts", () => new Response("", { status: 201, headers: { "x-restli-id": "urn:li:ugcPost:9" } })],
    ]);
    const r = await linkedin.publish!(contextOf(ch), { caption: "Factory tour", media: [{ url: "https://cdn.example/v.mp4", type: "video" }] });
    expect(r.externalId).toBe("urn:li:ugcPost:9");
    const init = calls.find((c) => c.url.includes("initializeUpload"))!;
    expect(init.body).toMatchObject({ initializeUploadRequest: { owner: `urn:li:organization:${ORG}`, fileSizeBytes: 8 } });
    expect(calls.filter((c) => c.url.includes("/up/p")).map((c) => c.body)).toEqual(["[5 bytes]", "[3 bytes]"]);
    expect(calls.find((c) => c.url.includes("finalizeUpload"))!.body).toEqual({ finalizeUploadRequest: { video: "urn:li:video:V1", uploadToken: "tok", uploadedPartIds: ["e1", "e2"] } });
    expect((calls.find((c) => c.url.endsWith("/rest/posts"))!.body as { content: unknown }).content).toEqual({ media: { id: "urn:li:video:V1", title: "Factory tour" } });
  });

  it("lets the queue retry when LinkedIn is busy", async () => {
    linkedinApi([["/rest/posts", () => json({ message: "Too many requests" }, { status: 429 })]]);
    const [post] = await db.insert(schema.posts).values({ businessId: biz, caption: "Busy", channelIds: [ch.id], status: "scheduled", scheduledAt: new Date() }).returning();
    await expect(publishPost(post.id)).rejects.toThrow(/Too many requests/);
    const [p] = await db.select().from(schema.posts).where(eq(schema.posts.id, post.id));
    expect(p.results[ch.id]).toMatchObject({ ok: false });
  });

  it("escapes LinkedIn's reserved characters", () => {
    expect(escapeCommentary("Price (today): ₦85,000 @ Lekki")).toBe("Price \\(today\\): ₦85,000 \\@ Lekki");
  });
});

describe("LinkedIn comments", () => {
  const commentUrn = `urn:li:comment:(${POST_URN},6001)`;
  const comments = () => [
    { id: "6002", commentUrn: `urn:li:comment:(${POST_URN},6002)`, actor: `urn:li:organization:${ORG}`, created: { time: Date.now() - 60_000 }, message: { text: "Thanks!" }, object: POST_URN },
    { id: "6001", commentUrn, actor: "urn:li:person:abc123", created: { time: Date.now() - 120_000 }, message: { text: "How much is the ergonomic office chair?" }, object: POST_URN },
  ];

  it("brings new comments into the inbox once, and the agent answers in public with an invitation", async () => {
    await db.insert(schema.posts).values({ businessId: biz, caption: "Chairs", channelIds: [ch.id], status: "published", scheduledAt: new Date(), results: { [ch.id]: { ok: true, externalId: POST_URN } } });
    const calls = linkedinApi([
      ["/rest/posts?q=author", () => json({ elements: [] })],
      ["/rest/socialActions/", (c) => (c.method === "POST" ? json({ commentUrn: `urn:li:comment:(${POST_URN},6100)` }, { status: 201 }) : json({ elements: comments(), paging: { total: 2 } }))],
      ["/rest/people/", () => json({ localizedFirstName: "Chidi", localizedLastName: "Okafor" })],
    ]);
    expect(await syncLinkedInComments(ch.id)).toEqual({ stored: 1 });
    expect(calls.find((c) => c.url.includes("socialActions"))!.url).toBe(`https://api.linkedin.com/rest/socialActions/${encodeURIComponent(POST_URN)}/comments?count=50&start=0`);
    const [conv] = await db.select().from(schema.conversations).where(and(eq(schema.conversations.channelId, ch.id), eq(schema.conversations.kind, "comment")));
    expect(conv.threadRef).toBe(POST_URN);
    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, conv.contactId));
    expect(contact.name).toBe("Chidi Okafor");
    const msgs = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id));
    expect(msgs).toHaveLength(1);
    expect(msgs[0].meta).toMatchObject({ commentId: commentUrn, postId: POST_URN });

    // The cursor means the next run stores nothing new.
    expect(await syncLinkedInComments(ch.id)).toEqual({ stored: 0 });

    await runAgent(conv.id, { commentId: commentUrn });
    const out = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.direction, "out")));
    expect(out).toHaveLength(1); // public only: LinkedIn has no private replies
    expect(out[0].meta).toMatchObject({ commentId: commentUrn, privateReply: false, publicOnly: true });
    expect(out[0].body).toContain("WhatsApp us on https://wa.me/2348031234567");
    expect(out[0].body.length).toBeLessThanOrEqual(1250);

    await deliver(out[0].id);
    const reply = calls.find((c) => c.method === "POST" && c.url.includes("socialActions"))!;
    expect(reply.url).toBe(`https://api.linkedin.com/rest/socialActions/${encodeURIComponent(commentUrn)}/comments`);
    expect(reply.body).toMatchObject({ actor: `urn:li:organization:${ORG}`, object: POST_URN, parentComment: commentUrn, message: { text: out[0].body } });
    const [sent] = await db.select().from(schema.messages).where(eq(schema.messages.id, out[0].id));
    expect(sent.status).toBe("sent");
  });

  it("knows which post a comment belongs to and keeps replies inside LinkedIn's limit", () => {
    expect(commentObject("urn:li:comment:(urn:li:activity:123,456)")).toBe("urn:li:activity:123");
    expect(commentObject("urn:li:comment:(urn:li:ugcPost:9,1)")).toBe("urn:li:ugcPost:9");
    expect(commentObject("6001")).toBeNull();
    const r = withInvite("word ".repeat(400), "For details, WhatsApp us on https://wa.me/234803.");
    expect(r.length).toBeLessThanOrEqual(1250);
    expect(r.endsWith("https://wa.me/234803.")).toBe(true);
  });

  it("stops quietly on a rate limit and marks an expired sign-in", async () => {
    linkedinApi([
      ["/rest/posts?q=author", () => json({ elements: [] })],
      ["/rest/socialActions/", () => json({ message: "Resource level throttle limit" }, { status: 429 })],
    ]);
    expect(await syncLinkedInComments(ch.id)).toMatchObject({ error: "rate_limited" });
    const [row] = await db
      .insert(schema.channels)
      .values({ businessId: biz, kind: "linkedin", name: "LinkedIn · Gone", externalId: String(Math.floor(Math.random() * 1e9)), secrets: seal(JSON.stringify({ accessToken: "x", expiresAt: String(Date.now() - 1000) })) })
      .returning();
    expect(await syncLinkedInComments(row.id)).toMatchObject({ error: "expired" });
    const [after] = await db.select().from(schema.channels).where(eq(schema.channels.id, row.id));
    expect(after.status).toBe("error");
    expect(after.lastError).toMatch(/Continue with LinkedIn/);
  });
});

describe("LinkedIn Lead Gen Forms", () => {
  const lead = (id: string, email: string) => ({
    id,
    owner: { organization: `urn:li:organization:${ORG}` },
    leadType: "ORGANIZATION_PRODUCT",
    submittedAt: Date.now() - 5_000,
    versionedLeadGenFormUrn: "urn:li:versionedLeadGenForm:(urn:li:leadGenForm:555,1)",
    formResponse: {
      answers: [
        { questionId: 1, answerDetails: { textQuestionAnswer: { answer: "Ngozi" } } },
        { questionId: 2, answerDetails: { textQuestionAnswer: { answer: "Eze" } } },
        { questionId: 3, answerDetails: { textQuestionAnswer: { answer: email } } },
        { questionId: 4, answerDetails: { textQuestionAnswer: { answer: "+234 802 555 0101" } } },
        { questionId: 5, answerDetails: { textQuestionAnswer: { answer: "Konga Logistics" } } },
        { questionId: 6, answerDetails: { textQuestionAnswer: { answer: "Office Manager" } } },
        { questionId: 7, answerDetails: { textQuestionAnswer: { answer: "40 chairs" } } },
      ],
    },
  });
  const form = json({
    name: "Office fit-out quote",
    content: {
      questions: [
        { questionId: 1, predefinedField: "FIRST_NAME" },
        { questionId: 2, predefinedField: "LAST_NAME" },
        { questionId: 3, predefinedField: "EMAIL" },
        { questionId: 4, predefinedField: "PHONE_NUMBER" },
        { questionId: 5, predefinedField: "COMPANY_NAME" },
        { questionId: 6, predefinedField: "JOB_TITLE" },
        { questionId: 7, name: "seats", question: { localized: { en_US: "How many seats?" } } },
      ],
    },
  });

  it("turns each lead into a tagged customer with facts and one WhatsApp follow-up", async () => {
    const email = `ngozi.${randomUUID().slice(0, 6)}@konga.example`;
    const calls = linkedinApi([
      ["/rest/leadFormResponses?", () => json({ elements: [lead("lead-1", email)] })],
      ["/rest/leadForms/555", () => form.clone()],
    ]);
    expect(await syncLinkedInLeads(ch.id)).toEqual({ stored: 1 });
    const q = calls.find((c) => c.url.includes("leadFormResponses"))!.url;
    expect(q).toContain(`owner=(organization:${encodeURIComponent(`urn:li:organization:${ORG}`)})`);
    expect(q).toContain("leadType=(leadType:ORGANIZATION_PRODUCT)");
    const [c] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, biz), eq(schema.contacts.email, email)));
    expect(c).toMatchObject({ name: "Ngozi Eze", phone: "+2348025550101" });
    expect(c.tags).toContain("linkedin-lead");
    const facts = await db.select().from(schema.contactFacts).where(eq(schema.contactFacts.contactId, c.id));
    expect(Object.fromEntries(facts.map((f) => [f.label, f.value]))).toMatchObject({ company: "Konga Logistics", "job title": "Office Manager", "How many seats?": "40 chairs" });
    const fus = await db.select().from(schema.followUps).where(eq(schema.followUps.contactId, c.id));
    expect(fus).toHaveLength(1);
    expect(fus[0]).toMatchObject({ kind: "custom", relatedId: "linkedin-lead:lead-1", status: "pending", createdBy: "linkedin" });
    expect(fus[0].brief).toContain("Office fit-out quote");
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, fus[0].conversationId!));
    const [wa] = await db.select().from(schema.channels).where(eq(schema.channels.id, conv.channelId));
    expect(wa.kind).toBe("whatsapp");

    // LinkedIn tells us again (webhook + poll): still one customer, one follow-up.
    linkedinApi([
      ["/rest/leadFormResponses/lead-1", () => json(lead("lead-1", email))],
      ["/rest/leadForms/555", () => form.clone()],
    ]);
    expect(await syncLinkedInLeads(ch.id, { leadId: "lead-1" })).toEqual({ stored: 0 });
    expect(await db.select().from(schema.followUps).where(eq(schema.followUps.contactId, c.id))).toHaveLength(1);
  });

  it("backs off for a day when the app has no Lead Sync access", async () => {
    linkedinApi([["/rest/leadFormResponses?", () => json({ message: "Not enough permissions" }, { status: 403 })]]);
    await db.delete(schema.linkedinCursors).where(eq(schema.linkedinCursors.channelId, ch.id));
    expect(await syncLinkedInLeads(ch.id)).toMatchObject({ error: "forbidden" });
    expect(await syncLinkedInLeads(ch.id)).toMatchObject({ skipped: expect.stringContaining("Lead Sync") });
    await db.update(schema.channels).set({ config: { vanityName: "lekki-office" } }).where(eq(schema.channels.id, ch.id));
  });

  it("checks the webhook signature, answers the challenge and queues the lead", async () => {
    vi.stubEnv("LINKEDIN_CLIENT_SECRET", "li-secret");
    const body = JSON.stringify({ type: "LEAD_ACTION", leadAction: "CREATED", owner: { organization: `urn:li:organization:${ORG}` }, leadGenFormResponse: "urn:li:leadGenFormResponse:lead-77" });
    const sig = hmacHex("sha256", "li-secret", body);
    expect(verifyLinkedIn(body, sig, "li-secret")).toBe(true);
    expect(verifyLinkedIn(body, `hmacsha256=${sig}`, "li-secret")).toBe(true);
    expect(verifyLinkedIn(body, sig, "other")).toBe(false);
    expect(verifyLinkedIn(`${body} `, sig, "li-secret")).toBe(false);

    const bad = await webhookPost(new Request("http://x/api/webhooks/linkedin", { method: "POST", body, headers: { "x-li-signature": "00" } }));
    expect(bad.status).toBe(401);
    const ok = await webhookPost(new Request("http://x/api/webhooks/linkedin", { method: "POST", body, headers: { "x-li-signature": sig } }));
    expect(await ok.json()).toEqual({ ok: true, queued: 1 });
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.dedupeKey, "linkedin.lead:lead-77"));
    expect(job).toMatchObject({ kind: "linkedin.leads", payload: { channelId: ch.id, leadId: "lead-77" } });
    await db.delete(schema.jobs).where(eq(schema.jobs.id, job.id));

    const ch2 = await webhookGet(new Request("http://x/api/webhooks/linkedin?challengeCode=abc-123"));
    expect(await ch2.json()).toEqual({ challengeCode: "abc-123", challengeResponse: hmacHex("sha256", "li-secret", "abc-123") });
  });
});

describe("LinkedIn analytics and scheduling", () => {
  it("stores follower count and impressions for the Page and its posts", async () => {
    const calls = linkedinApi([
      ["/rest/networkSizes/", () => json({ firstDegreeSize: 1520 })],
      ["/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=urn%3Ali%3Aorganization%3A" + ORG + "&shares", () => json({ elements: [{ share: POST_URN, totalShareStatistics: { impressionCount: 900, clickCount: 40, likeCount: 12, commentCount: 3, shareCount: 1, engagement: 0.0622 } }] })],
      ["/rest/organizationalEntityShareStatistics", () => json({ elements: [{ totalShareStatistics: { impressionCount: 12000, uniqueImpressionsCount: 8000, clickCount: 310, likeCount: 120, commentCount: 20, shareCount: 9, engagement: 0.04 } }] })],
      ["/rest/posts?q=author", () => json({ elements: [] })],
    ]);
    expect(await syncLinkedInStats(ch.id)).toEqual({ followers: 1520, posts: 1 });
    expect(calls.find((c) => c.url.includes("networkSizes"))!.url).toContain(`networkSizes/${encodeURIComponent(`urn:li:organization:${ORG}`)}?edgeType=COMPANY_FOLLOWED_BY_COMPANY`);
    const { pages, posts } = await latestLinkedInStats(biz);
    expect(pages.get(ch.id)).toMatchObject({ followers: 1520, impressions: 12000, clicks: 310 });
    expect(posts.get(`${ch.id}:${POST_URN}`)).toMatchObject({ impressions: 900, clicks: 40, likes: 12 });
  });

  it("queues each sync only when it is due", async () => {
    await db.delete(schema.jobs).where(eq(schema.jobs.businessId, biz));
    await db.delete(schema.linkedinCursors).where(eq(schema.linkedinCursors.channelId, ch.id));
    await planLinkedInJobs();
    const kinds = async () => (await db.select({ kind: schema.jobs.kind, payload: schema.jobs.payload }).from(schema.jobs).where(eq(schema.jobs.businessId, biz))).filter((j) => (j.payload as { channelId?: string }).channelId === ch.id).map((j) => j.kind).sort();
    expect(await kinds()).toEqual(["linkedin.leads", "linkedin.stats", "linkedin.sync"]);
    await planLinkedInJobs();
    expect(await kinds()).toHaveLength(3); // not twice while waiting

    // Running them records the run; afterwards nothing is due until the interval has passed.
    await db.delete(schema.jobs).where(eq(schema.jobs.businessId, biz));
    for (const kind of ["linkedin.sync", "linkedin.leads", "linkedin.stats"]) await runJob({ kind, payload: { channelId: ch.id }, businessId: biz } as never); // dry-run: no calls
    await planLinkedInJobs();
    expect(await kinds()).toEqual([]);
  });
});
