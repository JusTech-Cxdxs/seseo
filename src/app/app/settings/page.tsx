import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { formatMoney } from "@/lib/money";
import { monthlyCosts, toNaira, usd } from "@/lib/whatsapp-costs";
import { ActionForm, Submit } from "@/components/forms";
import { PageHeader } from "@/components/ui";
import { addBusiness, logoutEverywhere } from "@/lib/actions/auth";
import { saveAdSpendCap } from "@/lib/actions/ads";
import { saveBrief, saveBusiness, saveKeys, saveWhatsAppBudget } from "@/lib/actions/workspace";
import { INDUSTRY_PACKS } from "@/lib/agent/playbook";
import { requireWorkspace } from "@/lib/auth";
import { env } from "@/lib/env";
import { businessKeys } from "@/lib/sales";
import { Snippet } from "../_kit/client";

export const metadata = { title: "Settings" };
export const dynamic = "force-dynamic";

const TIMEZONES = ["Africa/Lagos", "Africa/Accra", "Africa/Nairobi", "Africa/Johannesburg", "Africa/Cairo", "Europe/London", "America/New_York"];
const CURRENCIES = ["NGN", "GHS", "KES", "ZAR", "USD", "GBP", "EUR"];

const KEYS: Array<{ name: string; label: string; secret: boolean; placeholder: string; help?: string }> = [
  { name: "paystackSecret", label: "Paystack secret key", secret: true, placeholder: "sk_live_…", help: "Paystack → Settings → API Keys & Webhooks." },
  { name: "flutterwaveSecret", label: "Flutterwave secret key", secret: true, placeholder: "FLWSECK-…" },
  { name: "flutterwaveHash", label: "Flutterwave webhook secret hash", secret: true, placeholder: "The secret hash you set in Flutterwave" },
  { name: "metaAdsToken", label: "Meta ads access token", secret: true, placeholder: "System user token with ads_management" },
  { name: "metaAdAccountId", label: "Meta ad account ID", secret: false, placeholder: "act_1234567890" },
  { name: "metaDatasetId", label: "Meta dataset ID (Conversions API)", secret: false, placeholder: "1234567890" },
  { name: "metaPageId", label: "Facebook Page ID for ads", secret: false, placeholder: "Your connected Page is used if empty", help: "The Page the ads run from." },
  { name: "whatsappNumber", label: "WhatsApp number ads open", secret: false, placeholder: "+234 803 123 4567", help: "Must be linked to the Page." },
];

export default async function SettingsPage() {
  const ws = await requireWorkspace("business.manage");
  const biz = ws.business;
  const month = new Date().toISOString().slice(0, 7);
  const [usage] = await db.select().from(schema.usage).where(and(eq(schema.usage.businessId, biz.id), eq(schema.usage.month, month)));
  const waCosts = await monthlyCosts(biz.id, month);
  const keys = businessKeys(biz);
  const brief = biz.briefTo as { whatsapp?: string; email?: string; template?: string };
  const canAddBusiness = ["owner", "admin"].includes(ws.role);

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader title="Settings" subtitle={`${biz.name} · ${ws.account.name} (${ws.account.plan} plan)`} />

      <section className="card p-5" aria-labelledby="biz-h">
        <h2 id="biz-h" className="text-lg font-bold">Business details</h2>
        <ActionForm action={saveBusiness} className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2" data-testid="business-form">
            <div>
              <label className="label" htmlFor="b-name">Name</label>
              <input id="b-name" name="name" className="input" defaultValue={biz.name} required />
            </div>
            <div>
              <label className="label" htmlFor="b-ind">Industry</label>
              <select id="b-ind" name="industry" className="input" defaultValue={biz.industry}>
                {Object.entries(INDUSTRY_PACKS).map(([k, v]) => (
                  <option key={k} value={k}>{v.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="b-cur">Currency</label>
              <select id="b-cur" name="currency" className="input" defaultValue={biz.currency}>
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="b-tz">Time zone</label>
              <select id="b-tz" name="timezone" className="input" defaultValue={biz.timezone}>
                {(TIMEZONES.includes(biz.timezone) ? TIMEZONES : [biz.timezone, ...TIMEZONES]).map((t) => (
                  <option key={t} value={t}>{t.replace("_", " ")}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="b-col">Brand colour</label>
              <input id="b-col" name="brandColor" type="color" className="input h-10 p-1" defaultValue={biz.brandColor ?? "#1D4ED8"} />
            </div>
            <div>
              <label className="label" htmlFor="b-logo">Logo link</label>
              <input id="b-logo" name="logoUrl" type="url" className="input" defaultValue={biz.logoUrl ?? ""} placeholder="https://…/logo.png" />
            </div>
          </div>
          <Submit>Save details</Submit>
        </ActionForm>
      </section>

      <section className="card p-5" aria-labelledby="brief-h">
        <h2 id="brief-h" className="text-lg font-bold">Morning money brief</h2>
        <p className="mt-1 text-sm text-ink-2">Every morning: yesterday&apos;s sales, money expected today, and the chats that need you. Urgent hand-overs go to the same place.</p>
        <ActionForm action={saveBrief} className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="br-wa">WhatsApp number</label>
              <input id="br-wa" name="whatsapp" type="tel" className="input" defaultValue={brief.whatsapp ?? ""} placeholder="0803 123 4567" />
            </div>
            <div>
              <label className="label" htmlFor="br-em">Email</label>
              <input id="br-em" name="email" type="email" className="input" defaultValue={brief.email ?? ""} />
            </div>
            <div>
              <label className="label" htmlFor="br-hr">Send at (hour, 0 to 23)</label>
              <input id="br-hr" name="hour" type="number" min={0} max={23} className="input" defaultValue={biz.briefHour} />
            </div>
            <div>
              <label className="label" htmlFor="br-tpl">WhatsApp template name</label>
              <input id="br-tpl" name="template" className="input" defaultValue={brief.template ?? ""} placeholder="money_brief" />
              <p className="mt-1 text-xs text-ink-3">An approved utility template with one body parameter.</p>
            </div>
          </div>
          <Submit>Save brief</Submit>
        </ActionForm>
      </section>

      <section className="card p-5" aria-labelledby="keys-h">
        <h2 id="keys-h" className="text-lg font-bold">Payment and ads keys</h2>
        <p className="mt-1 text-sm text-ink-2">
          Customers pay straight into your own Paystack or Flutterwave account. Keys are locked away as soon as you save them and are never shown again. Leave a field empty to keep what is saved.
        </p>
        <ActionForm action={saveKeys} className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2" data-testid="keys-form">
            {KEYS.map((k) => {
              const saved = !!keys[k.name];
              return (
                <div key={k.name}>
                  <label className="label" htmlFor={`k-${k.name}`}>{k.label}</label>
                  <input id={`k-${k.name}`} name={k.name} type={k.secret ? "password" : "text"} autoComplete="off" className="input" placeholder={saved ? (k.secret ? "saved ••••" : `saved: ${keys[k.name]}`) : k.placeholder} />
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className={saved ? "text-ok" : "text-ink-3"}>{saved ? "saved ••••" : (k.help ?? "not set")}</span>
                    {saved ? (
                      <label className="flex items-center gap-1 text-ink-3">
                        <input type="checkbox" name={`clear_${k.name}`} /> remove
                      </label>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          <Submit>Save keys</Submit>
        </ActionForm>
        <div className="mt-5 grid gap-4 md:grid-cols-2">
          <div>
            <p className="label">Paystack webhook URL</p>
            <Snippet code={`${env.appUrl}/api/webhooks/paystack/${biz.id}`} testId="paystack-webhook-url" />
            <p className="mt-1 text-xs text-ink-3">Paste into Paystack → Settings → API Keys &amp; Webhooks → Webhook URL.</p>
          </div>
          <div>
            <p className="label">Flutterwave webhook URL</p>
            <Snippet code={`${env.appUrl}/api/webhooks/flutterwave/${biz.id}`} />
            <p className="mt-1 text-xs text-ink-3">Paste into Flutterwave → Settings → Webhooks, with the same secret hash as above.</p>
          </div>
        </div>
      </section>

      <section className="card p-5" aria-labelledby="adcap-h">
        <h2 id="adcap-h" className="text-lg font-bold">Ad spend cap</h2>
        <p className="mt-1 text-sm text-ink-2">
          The most your ads may spend in a calendar month. Seseo refuses any launch or budget increase that would go over it, and pauses running ads when it is reached. Leave empty for no cap.
        </p>
        <ActionForm action={saveAdSpendCap} className="mt-4 flex flex-wrap items-end gap-3">
          <div>
            <label className="label" htmlFor="ad-cap">Monthly cap (₦)</label>
            <input id="ad-cap" name="cap" inputMode="decimal" className="input" placeholder="300000" defaultValue={biz.adSpendCap ? String(biz.adSpendCap / 100) : ""} />
          </div>
          <Submit className="btn-ghost">Save cap</Submit>
        </ActionForm>
        {biz.adSpendCap ? <p className="mt-2 text-xs text-ink-3">Now: {formatMoney(biz.adSpendCap, biz.currency)} a month.</p> : null}
      </section>

      <section className="card p-5" aria-labelledby="use-h">
        <h2 id="use-h" className="text-lg font-bold">This month so far</h2>
        <dl className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4" data-testid="usage">
          <div><dt className="text-xs text-ink-3 uppercase">Agent replies</dt><dd className="font-display text-2xl font-extrabold">{(usage?.aiReplies ?? 0).toLocaleString("en-NG")}</dd></div>
          <div><dt className="text-xs text-ink-3 uppercase">Messages in</dt><dd className="font-display text-2xl font-extrabold">{(usage?.inbound ?? 0).toLocaleString("en-NG")}</dd></div>
          <div><dt className="text-xs text-ink-3 uppercase">Messages out</dt><dd className="font-display text-2xl font-extrabold">{(usage?.outbound ?? 0).toLocaleString("en-NG")}</dd></div>
          <div><dt className="text-xs text-ink-3 uppercase">AI tokens</dt><dd className="font-display text-2xl font-extrabold">{((usage?.tokensIn ?? 0) + (usage?.tokensOut ?? 0)).toLocaleString("en-NG")}</dd></div>
        </dl>
        <div className="mt-6" data-testid="whatsapp-costs">
          <h3 className="font-bold">WhatsApp charges this month</h3>
          {biz.waBudgetMicros ? (
            <div className="mt-2" data-testid="wa-budget-bar">
              <div className="h-2 overflow-hidden rounded-full bg-panel-2">
                <div className={`h-full ${waCosts.totalMicros >= biz.waBudgetMicros ? "bg-bad" : waCosts.totalMicros >= biz.waBudgetMicros * 0.8 ? "bg-warn" : "bg-ok"}`} style={{ width: `${Math.min(100, Math.round((waCosts.totalMicros / biz.waBudgetMicros) * 100))}%` }} />
              </div>
              <p className="mt-1 text-xs text-ink-3">{usd(waCosts.totalMicros)} of {usd(biz.waBudgetMicros)} budget</p>
            </div>
          ) : null}
          <ActionForm action={saveWhatsAppBudget} className="mt-3 flex flex-wrap items-end gap-2">
            <div>
              <label className="label" htmlFor="wa-budget">Monthly budget (US$)</label>
              <input id="wa-budget" name="budget" inputMode="decimal" className="input w-32" defaultValue={biz.waBudgetMicros ? String(biz.waBudgetMicros / 1_000_000) : ""} placeholder="No limit" />
            </div>
            <Submit className="btn-ghost">Save budget</Submit>
          </ActionForm>
          <p className="mt-1 text-xs text-ink-3">At 80% you get an alert. When it&apos;s reached, paid templates pause; replies to customers who wrote in the last 24 hours always go out.</p>
          <p className="mt-1 text-sm text-ink-2">
            What Meta charges for this business&apos;s WhatsApp messages, from the pricing Meta reports on each delivered message.
            Replies inside the 24-hour window are usually free; templates are charged by category.
          </p>
          <table className="table mt-3">
            <thead><tr><th>Category</th><th>Messages</th><th>Charged</th><th>Cost (USD)</th><th>About (NGN)</th></tr></thead>
            <tbody>
              {waCosts.rows.map((r) => (
                <tr key={r.category}><td>{r.category}</td><td>{r.messages}</td><td>{r.billable}</td><td>{usd(r.costMicros)}</td><td>{formatMoney(toNaira(r.costMicros / 1_000_000))}</td></tr>
              ))}
              {!waCosts.rows.length ? <tr><td colSpan={5} className="text-ink-3">No WhatsApp charges yet this month.</td></tr> : null}
            </tbody>
            {waCosts.rows.length ? <tfoot><tr><td className="font-semibold">Total</td><td>{waCosts.messages}</td><td /><td className="font-semibold">{usd(waCosts.totalMicros)}</td><td className="font-semibold">{formatMoney(toNaira(waCosts.totalUsd))}</td></tr></tfoot> : null}
          </table>
        </div>
      </section>

      <div className="grid gap-6 md:grid-cols-2">
        <section className="card p-5" aria-labelledby="add-h">
          <h2 id="add-h" className="text-lg font-bold">Add another business</h2>
          <p className="mt-1 text-sm text-ink-2">Each business gets its own channels, customers, catalogue and agent. Switch between them at the top of the menu.</p>
          {canAddBusiness ? (
            <ActionForm action={addBusiness} className="mt-4 space-y-3">
              <div>
                <label className="label" htmlFor="nb-name">Business name</label>
                <input id="nb-name" name="name" className="input" required minLength={2} />
              </div>
              <div>
                <label className="label" htmlFor="nb-ind">Industry</label>
                <select id="nb-ind" name="industry" className="input" defaultValue="retail">
                  {Object.entries(INDUSTRY_PACKS).map(([k, v]) => (
                    <option key={k} value={k}>{v.label}</option>
                  ))}
                </select>
              </div>
              <Submit className="btn-ghost">Add business</Submit>
            </ActionForm>
          ) : (
            <p className="mt-3 text-sm text-ink-3">Only owners and administrators can add a business.</p>
          )}
        </section>

        <section className="card p-5" aria-labelledby="sec-h">
          <h2 id="sec-h" className="text-lg font-bold">Security</h2>
          <p className="mt-1 text-sm text-ink-2">Lost a phone or shared a laptop? Sign out on every device at once. You&apos;ll need to sign in again here too.</p>
          <form action={logoutEverywhere} className="mt-4">
            <button className="btn-danger" data-testid="logout-everywhere">Sign out everywhere</button>
          </form>
        </section>
      </div>
    </div>
  );
}
