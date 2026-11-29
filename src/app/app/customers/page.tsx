import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { CHANNEL_META, Empty, Money, PageHeader, Status, timeAgo } from "@/components/ui";
import { addCustomer } from "@/lib/actions/crm";
import { requireWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";

export const metadata = { title: "Customers" };

type Filters = { q?: string; stage?: string; tag?: string; channel?: string; consent?: string; erased?: string };
const STAGES = ["lead", "prospect", "customer", "vip", "lost"];
const PAGE = 100;

export default async function CustomersPage({ searchParams }: { searchParams: Promise<Filters> }) {
  const ws = await requireWorkspace("customers.read");
  const sp = await searchParams;
  const c = schema.contacts;
  const where: SQL[] = [eq(c.businessId, ws.business.id), isNull(c.deletedAt), isNull(c.mergedInto)];
  const q = sp.q?.trim().slice(0, 100);
  if (q) {
    const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    const digits = q.replace(/\D/g, "");
    where.push(sql`(${c.name} ilike ${like} or ${c.email} ilike ${like}${digits.length >= 4 ? sql` or ${c.phone} like ${`%${digits.replace(/^0/, "")}%`}` : sql``})`);
  }
  if (sp.stage && STAGES.includes(sp.stage)) where.push(eq(c.stage, sp.stage));
  if (sp.tag) where.push(sql`${c.tags} ? ${sp.tag.toLowerCase()}`);
  if (sp.channel && CHANNEL_META[sp.channel]) {
    where.push(sql`(exists (select 1 from contact_identities ci where ci.contact_id = ${c.id} and ci.channel_kind = ${sp.channel})
      or exists (select 1 from conversations cv join channels ch on ch.id = cv.channel_id where cv.contact_id = ${c.id} and ch.kind = ${sp.channel}))`);
  }
  if (sp.consent === "yes") where.push(eq(c.marketingConsent, true));
  if (sp.consent === "no") where.push(eq(c.marketingConsent, false));
  if (sp.consent === "unknown") where.push(isNull(c.marketingConsent));

  const [rows, [count], tags] = await Promise.all([
    db
      .select({ id: c.id, name: c.name, phone: c.phone, email: c.email, stage: c.stage, tags: c.tags, lifetimeValue: c.lifetimeValue, lastSeenAt: c.lastSeenAt, marketingConsent: c.marketingConsent })
      .from(c)
      .where(and(...where))
      .orderBy(sql`${c.lastSeenAt} desc nulls last`, desc(c.createdAt))
      .limit(PAGE),
    db.select({ n: sql<number>`count(*)::int` }).from(c).where(and(...where)),
    db.execute<{ tag: string }>(sql`select distinct jsonb_array_elements_text(tags) as tag from contacts where business_id = ${ws.business.id} and deleted_at is null order by 1 limit 100`),
  ]);
  const qs = new URLSearchParams(Object.entries({ q: sp.q, stage: sp.stage, tag: sp.tag, channel: sp.channel, consent: sp.consent }).filter((e): e is [string, string] => !!e[1])).toString();
  const filtered = !!qs;
  const cur = ws.business.currency;

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="Customers"
        subtitle={`${count?.n ?? 0} ${filtered ? "matching" : "people"} · everyone who has chatted, bought or booked`}
        actions={can(ws.role, "customers.export") ? <a className="btn-ghost" href={`/app/customers/export${qs ? `?${qs}` : ""}`} data-testid="export-csv">⬇ Export CSV</a> : null}
      />
      {sp.erased ? <p role="status" className="mb-4 rounded-xl bg-ok-soft px-3 py-2 text-sm text-ok">That person’s details were erased.</p> : null}

      <form className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_1fr_1fr_auto]" role="search" aria-label="Filter customers">
        <div>
          <label htmlFor="q" className="label">Search</label>
          <input id="q" name="q" defaultValue={sp.q} className="input" placeholder="Name, phone or email" />
        </div>
        <div>
          <label htmlFor="stage" className="label">Stage</label>
          <select id="stage" name="stage" defaultValue={sp.stage ?? ""} className="input">
            <option value="">Any</option>
            {STAGES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="tag" className="label">Tag</label>
          <select id="tag" name="tag" defaultValue={sp.tag ?? ""} className="input">
            <option value="">Any</option>
            {tags.rows.map((t) => <option key={t.tag} value={t.tag}>{t.tag}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="channel" className="label">Channel</label>
          <select id="channel" name="channel" defaultValue={sp.channel ?? ""} className="input">
            <option value="">Any</option>
            {Object.entries(CHANNEL_META).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="consent" className="label">Offers & news</label>
          <select id="consent" name="consent" defaultValue={sp.consent ?? ""} className="input">
            <option value="">Any</option>
            <option value="yes">Agreed</option>
            <option value="no">Declined</option>
            <option value="unknown">Not asked</option>
          </select>
        </div>
        <div className="flex items-end gap-2">
          <button className="btn-primary" type="submit">Filter</button>
          {filtered ? <Link href="/app/customers" className="btn-ghost">Clear</Link> : null}
        </div>
      </form>

      <div className="grid gap-6 xl:grid-cols-[1fr_300px]">
        <section aria-label="Customer list">
          {rows.length ? (
            <div className="card overflow-x-auto">
              <table className="table" data-testid="customer-table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Phone</th>
                    <th scope="col">Stage</th>
                    <th scope="col" className="text-right">Spent</th>
                    <th scope="col">Last seen</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} data-testid="customer-row">
                      <td>
                        <Link href={`/app/customers/${r.id}`} className="font-semibold hover:text-brand">{r.name ?? r.email ?? "No name"}</Link>
                        {r.tags.length ? (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {r.tags.slice(0, 4).map((t) => <span key={t} className="chip bg-panel-2 text-ink-2">{t}</span>)}
                          </div>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap tabular-nums">{r.phone ?? "—"}</td>
                      <td><Status s={r.stage} /></td>
                      <td className="text-right"><Money v={r.lifetimeValue} currency={cur} compact /></td>
                      <td className="whitespace-nowrap text-ink-2">{r.lastSeenAt ? timeAgo(r.lastSeenAt) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {(count?.n ?? 0) > PAGE ? <p className="p-3 text-xs text-ink-3">Showing the {PAGE} most recent. Search or filter to find others.</p> : null}
            </div>
          ) : (
            <Empty title={filtered ? "No one matches" : "No customers yet"}>
              {filtered ? "Try a different search or clear the filters." : "Everyone who messages you on any channel shows up here. You can also add someone by hand."}
            </Empty>
          )}
        </section>

        {can(ws.role, "customers.edit") ? (
          <aside className="card h-fit p-4" aria-labelledby="add-h">
            <h2 id="add-h" className="font-display text-lg font-bold">Add customer</h2>
            <ActionForm action={addCustomer} className="mt-3 space-y-3" resetOnOk>
              <div>
                <label htmlFor="add-name" className="label">Name</label>
                <input id="add-name" name="name" className="input" required maxLength={120} />
              </div>
              <div>
                <label htmlFor="add-phone" className="label">Phone</label>
                <input id="add-phone" name="phone" className="input" inputMode="tel" placeholder="0803 123 4567" />
              </div>
              <div>
                <label htmlFor="add-email" className="label">Email</label>
                <input id="add-email" name="email" type="email" className="input" />
              </div>
              <div>
                <label htmlFor="add-tags" className="label">Tags</label>
                <input id="add-tags" name="tags" className="input" placeholder="fleet, lagos" />
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="consent" /> They agreed to get offers and news
              </label>
              <Submit className="btn-primary w-full">Save customer</Submit>
            </ActionForm>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
