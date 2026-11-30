import { BarList, ColumnChart, LineChart, PairBars, SplitBar } from "@/components/charts";
import { PageHeader } from "@/components/ui";
import { hoursText, minutesText, performance, resolvePeriod, resolveScope } from "@/lib/analytics";
import { requireWorkspace } from "@/lib/auth";
import { formatMoney } from "@/lib/money";
import { usd } from "@/lib/whatsapp-costs";
import { DataTable, Filters, href, Kpi, Panel, SectionHeader, shortDay, type Query } from "./parts";

export const metadata = { title: "Performance" };

const NAV: Array<[string, string]> = [
  ["money", "Money"],
  ["funnel", "Sales funnel"],
  ["agent", "Agent"],
  ["customers", "Customers"],
  ["channels", "Channels"],
  ["products", "Products"],
  ["bookings", "Bookings"],
  ["content", "Content & ads"],
];

export default async function PerformancePage({ searchParams }: { searchParams: Promise<Query> }) {
  const ws = await requireWorkspace("brief.read");
  const q = await searchParams;
  const period = resolvePeriod(q, ws.business.timezone);
  const compare = q.compare !== "0";
  const { scope, all, businesses, excluded } = await resolveScope(ws, q.scope === "all");
  const d = await performance(scope, period, compare);
  const cur = scope.currency;
  const m = (v: number) => formatMoney(v, cur, { compact: true });
  const mFull = (v: number) => formatMoney(v, cur);
  const exp = (section: string) => href("/app/performance/export", { ...q, compare: undefined }, { section } as Partial<Query>);
  const who = all ? `your ${scope.businessIds.length} businesses (${Object.values(scope.names).join(", ")})` : ws.business.name;
  const { money, funnel, agent, customers, channels, products, bookings, content } = d;
  const prev = compare ? money.prev : null;
  // Over five weeks, daily bars get too thin to read: group them into weeks starting on the period's first day.
  const weekly = period.days > 35;
  const bucket = <T extends { day: string }>(rows: T[], keys: Array<keyof T>) => {
    if (!weekly) return rows.map((r) => ({ label: shortDay(r.day), v: keys.map((k) => Number(r[k])) }));
    const out: Array<{ label: string; v: number[] }> = [];
    rows.forEach((r, i) => {
      if (i % 7 === 0) out.push({ label: `w/c ${shortDay(r.day)}`, v: keys.map(() => 0) });
      keys.forEach((k, j) => (out.at(-1)!.v[j] += Number(r[k])));
    });
    return out;
  };
  const moneyRows = bucket(money.days, ["collected", "ordersCreated", "ordersPaid"]);
  const prevRows = money.prevDays ? bucket(money.prevDays, ["collected"]) : null;
  const per = weekly ? "week" : "day";

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Performance" subtitle={`How ${who} did: ${period.label.toLowerCase()} (${shortDay(period.from)} – ${shortDay(period.to)})${compare ? `, compared with the ${period.days} days before` : ""}.`} />
      <Filters q={q} period={period} multi={businesses.length > 1} allActive={all} compare={compare} />
      {excluded.length ? <p className="mb-4 text-sm text-warn">Not included because they use another currency: {excluded.join(", ")}.</p> : null}

      <nav aria-label="Sections" className="mb-6 flex gap-2 overflow-x-auto pb-1">
        {NAV.map(([id, label]) => (
          <a key={id} href={`#${id}`} className="chip shrink-0 bg-panel-2 px-3 py-1 text-ink-2 hover:text-ink">{label}</a>
        ))}
      </nav>

      <div className="space-y-10">
        {/* ------------------------------------------------ money */}
        <section id="money" aria-labelledby="money-h" className="scroll-mt-20">
          <SectionHeader id="money" title="Money" exportHref={exp("money")} />
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3" data-testid="money-kpis">
            <Kpi label="Collected" value={m(money.cur.collected)} cur={money.cur.collected} prev={prev?.collected} insight={money.insights.collected} testId="kpi-collected" />
            <Kpi label="Orders created · paid" value={`${money.cur.ordersCreated} · ${money.cur.ordersPaid}`} cur={money.cur.ordersCreated} prev={prev?.ordersCreated} insight={money.insights.orders} />
            <Kpi label="Average order value" value={m(money.cur.aov)} cur={money.cur.aov} prev={prev?.aov} insight={money.insights.aov} />
            <Kpi label="Collection rate" value={`${Math.round(money.cur.collectionRate)}%`} cur={money.cur.collectionRate} prev={prev?.collectionRate} insight={money.insights.collectionRate} />
            <Kpi label="Still owed" value={m(money.owed.balance)} insight={money.insights.owed} />
            <Kpi label="Refunds" value={m(money.cur.refunds)} cur={money.cur.refunds} prev={prev?.refunds} upIsGood={false} insight={money.insights.refunds} />
          </div>
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <Panel title={`Money collected per ${per}`} insight={money.insights.daily ?? money.insights.collected} table={money.tables[0]} currency={cur}>
              <ColumnChart
                id="chart-collected"
                title={`Money collected per ${per}`}
                desc={`${weekly ? "Weekly" : "Daily"} payments received from ${period.from} to ${period.to}${compare ? ", with the previous period as a line" : ""}. Total ${mFull(money.cur.collected)}.`}
                data={moneyRows.map((x) => ({ label: x.label, value: x.v[0] }))}
                prev={compare ? prevRows?.map((x) => x.v[0]) : null}
                fmt={mFull}
                axisFmt={m}
              />
            </Panel>
            <Panel title={`Orders created vs paid per ${per}`} insight={money.insights.orders} currency={cur}>
              <LineChart
                id="chart-orders"
                title={`Orders created and orders fully paid per ${per}`}
                desc={`${money.cur.ordersCreated} orders created and ${money.cur.ordersPaid} fully paid in the period.`}
                labels={moneyRows.map((x) => x.label)}
                series={[
                  { name: "Created", values: moneyRows.map((x) => x.v[1]) },
                  { name: "Paid", values: moneyRows.map((x) => x.v[2]) },
                ]}
              />
            </Panel>
            <Panel title="How customers paid" insight={money.insights.methods ?? "No payments in this period."} table={money.tables[1]} currency={cur}>
              <BarList id="chart-methods" title="Payment methods" desc="Money collected by payment method." items={money.methods.map((x) => ({ label: x.method, value: x.amount, display: m(x.amount), note: `${Math.round(x.share)}%` }))} />
            </Panel>
            <Panel title="Overdue instalments" insight={money.insights.owed} currency={cur}>
              <DataTable table={money.tables[2]} currency={cur} limit={8} />
            </Panel>
          </div>
        </section>

        {/* ------------------------------------------------ funnel */}
        <section id="funnel" aria-labelledby="funnel-h" className="scroll-mt-20">
          <SectionHeader id="funnel" title="Sales funnel" exportHref={exp("funnel")} />
          <div className="grid gap-3 lg:grid-cols-2">
            <Panel title="From first message to payment" insight={funnel.insights.funnel} table={funnel.tables[0]} currency={cur}>
              <BarList
                id="chart-funnel"
                title="Sales funnel"
                desc="New chats, chats where the customer wrote at least twice, chats with an order, and chats with a payment."
                ordinal
                items={[
                  { label: "Chats started", value: funnel.total.started },
                  { label: "Engaged (wrote 2+ times)", value: funnel.total.engaged, note: pctOf(funnel.total.engaged, funnel.total.started) },
                  { label: "Order created", value: funnel.total.ordered, note: pctOf(funnel.total.ordered, funnel.total.started) },
                  { label: "Paid", value: funnel.total.paid, note: pctOf(funnel.total.paid, funnel.total.started) },
                ]}
              />
            </Panel>
            <div className="grid gap-3">
              <Panel title="Conversion by channel" insight={funnel.insights.channels ?? "Too few chats per channel to compare yet."} currency={cur}>
                <BarList
                  id="chart-conversion"
                  title="Conversion rate per channel"
                  desc="Share of chats started on each channel that led to a payment."
                  max={100}
                  items={funnel.channels.map((c) => ({ label: c.channel, value: c.conversion, display: `${Math.round(c.conversion)}%`, note: `(${c.paid}/${c.started})` }))}
                />
              </Panel>
              <Kpi label="Time to first payment" value={funnel.hoursToPay.median === null ? "—" : hoursText(funnel.hoursToPay.median)} insight={funnel.insights.timeToPay} />
            </div>
          </div>
        </section>

        {/* ------------------------------------------------ agent */}
        <section id="agent" aria-labelledby="agent-h" className="scroll-mt-20">
          <SectionHeader id="agent" title="Agent performance" exportHref={exp("agent")} />
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label="Replies by the agent" value={`${Math.round(agent.aiShare)}%`} cur={agent.replies.ai} prev={compare ? agent.prevReplies?.ai : undefined} insight={agent.insights.share} />
            <Kpi label="Agent first response" value={agent.response.ai?.median != null ? minutesText(agent.response.ai.median) : "—"} insight={agent.response.ai?.p90 != null ? `Median; 9 in 10 within ${minutesText(agent.response.ai.p90)}.` : undefined} />
            <Kpi label="People first response" value={agent.response.human?.median != null ? minutesText(agent.response.human.median) : "—"} insight={agent.response.human?.p90 != null ? `Median; 9 in 10 within ${minutesText(agent.response.human.p90)}.` : undefined} />
            <Kpi label="Handed to a person" value={`${Math.round(agent.handoverRate)}%`} insight={agent.insights.handover} />
          </div>
          <p className="mt-2 text-sm text-ink-2" data-testid="insight">{agent.insights.response}</p>
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <Panel title="Who replied" insight={agent.insights.share} table={agent.tables[0]} currency={cur}>
              <SplitBar id="chart-authors" title="Replies by the agent and by people" desc={`${agent.replies.ai} replies by the agent, ${agent.replies.human} by people.`} parts={[{ label: "Agent", value: agent.replies.ai }, { label: "People", value: agent.replies.human }]} />
              <div className="mt-4">
                <DataTable table={agent.tables[1]} currency={cur} />
              </div>
            </Panel>
            <Panel title="Why chats went to a person" insight={agent.insights.handover} table={agent.tables[2]} currency={cur}>
              <BarList id="chart-reasons" title="Top hand-over reasons" desc="Chats handed to a person in the period, by reason." items={agent.reasons.map((r) => ({ label: r.reason, value: r.chats }))} />
            </Panel>
            <Panel title="Approval mode and guardrails" insight={agent.insights.approval} table={agent.tables[3]} currency={cur}>
              <SplitBar
                id="chart-approval"
                title="What happened to the agent's drafts"
                desc="Drafts a person approved as written, edited, discarded, or that still wait."
                parts={[
                  { label: "Approved", value: agent.approval.approved },
                  { label: "Edited", value: agent.approval.edited },
                  { label: "Discarded", value: agent.approval.discarded },
                  { label: "Waiting", value: agent.approval.pending },
                ]}
              />
              <p className="mt-4 text-sm text-ink-2">{agent.insights.guards}</p>
            </Panel>
            <Panel title="Customer mood and languages" insight={agent.insights.sentiment} table={agent.tables[4]} currency={cur}>
              {agent.sentiment.measured ? (
                <SplitBar
                  id="chart-sentiment"
                  title="Customer mood"
                  desc="Chats whose latest mood estimate is positive, neutral or negative."
                  parts={[
                    { label: "Positive", value: agent.sentiment.positive },
                    { label: "Neutral", value: agent.sentiment.measured - agent.sentiment.positive - agent.sentiment.negative },
                    { label: "Negative", value: agent.sentiment.negative },
                  ]}
                />
              ) : null}
              <div className={agent.sentiment.measured ? "mt-4" : ""}>
                <p className="mb-2 text-sm text-ink-2">{agent.insights.languages ?? "No customer messages in this period."}</p>
                <BarList id="chart-languages" title="Languages customers used" desc="Customers who wrote in the period, by language." color="var(--viz-3)" items={agent.languages.map((l) => ({ label: l.language, value: l.customers }))} />
              </div>
            </Panel>
          </div>
        </section>

        {/* ------------------------------------------------ customers */}
        <section id="customers" aria-labelledby="customers-h" className="scroll-mt-20">
          <SectionHeader id="customers" title="Customers" exportHref={exp("customers")} />
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label="New customers" value={customers.cur.new} cur={customers.cur.new} prev={compare ? customers.prev?.new : undefined} insight={customers.insights.newReturning} />
            <Kpi label="Agreed to marketing" value={`${Math.round(customers.consentRate)}%`} insight={customers.insights.consent} />
            <Kpi label="Birthdays this month" value={customers.birthdays} insight={customers.insights.birthdays} />
            <Kpi label="Waiting for stock" value={customers.waiting} insight={customers.insights.waiting} />
          </div>
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <Panel title="New and returning" insight={customers.insights.newReturning} currency={cur}>
              <SplitBar id="chart-newret" title="New and returning customers" desc={`${customers.cur.new} new and ${customers.cur.returning} returning customers wrote in the period.`} parts={[{ label: "New", value: customers.cur.new }, { label: "Returning", value: customers.cur.returning }]} />
              <div className="mt-5">
                <p className="mb-2 text-sm text-ink-2">{customers.insights.stages}</p>
                <BarList id="chart-stages" title="Customers by stage" desc="All customers by sales stage today." ordinal items={customers.stages.map((s) => ({ label: s.stage, value: s.customers }))} />
              </div>
            </Panel>
            <Panel title="Top customers by money paid" insight={customers.insights.top} currency={cur}>
              <DataTable table={customers.tables[0]} currency={cur} />
            </Panel>
            <Panel title="Birthdays this month" insight={customers.insights.birthdays} currency={cur}>
              <DataTable table={customers.tables[2]} currency={cur} limit={10} />
            </Panel>
            <Panel title="Customers waiting for stock" insight={customers.insights.waiting} currency={cur}>
              <DataTable table={customers.tables[3]} currency={cur} />
            </Panel>
          </div>
        </section>

        {/* ------------------------------------------------ channels */}
        <section id="channels" aria-labelledby="channels-h" className="scroll-mt-20">
          <SectionHeader id="channels" title="Channels" exportHref={exp("channels")} />
          <div className="grid gap-3 lg:grid-cols-2">
            <Panel title="Chats and money by channel" insight={channels.insights.mix} table={channels.tables[0]} currency={cur}>
              <PairBars id="chart-channels" title="Share of chats and share of money by channel" desc="For each channel, its share of the period's chats and of the money collected." names={["Share of chats", "Share of money"]} items={channels.list.map((c) => ({ label: c.channel, a: c.chatShare, b: c.revenueShare }))} />
            </Panel>
            <div className="grid content-start gap-3">
              <div className="grid grid-cols-2 gap-3">
                <Kpi label="WhatsApp charges" value={mFull(channels.whatsapp.costMinor)} insight={`${usd(channels.whatsapp.costMicros)} at Meta's rates, for the days in this period.`} />
                <Kpi label="Cost per WhatsApp sale" value={channels.whatsapp.costPerSaleMinor === null ? "—" : mFull(channels.whatsapp.costPerSaleMinor)} insight={`${channels.whatsapp.sales} sale${channels.whatsapp.sales === 1 ? "" : "s"} worth ${m(channels.whatsapp.revenue)} on WhatsApp.`} />
              </div>
              <Panel title="WhatsApp charges by month" insight={channels.insights.whatsapp} currency={cur}>
                <DataTable table={channels.tables[1]} currency={cur} />
              </Panel>
            </div>
          </div>
        </section>

        {/* ------------------------------------------------ products */}
        <section id="products" aria-labelledby="products-h" className="scroll-mt-20">
          <SectionHeader id="products" title="Products" exportHref={exp("products")} />
          <div className="grid gap-3 lg:grid-cols-3">
            <Panel title="Best sellers" insight={products.insights.sellers} table={products.tables[0]} currency={cur}>
              <BarList id="chart-sellers" title="Best sellers by revenue" desc="Products in fully paid orders, by revenue." items={products.sellers.map((p) => ({ label: p.name, value: p.revenue, display: m(p.revenue), note: `${p.units} unit${p.units === 1 ? "" : "s"}` }))} />
            </Panel>
            <Panel title="Most asked about" insight={products.insights.asked} table={products.tables[1]} currency={cur}>
              <BarList id="chart-asked" title="Most asked-about products" desc="Products customers showed interest in during the period." color="var(--viz-3)" items={products.asked.map((p) => ({ label: p.name, value: p.customers, note: p.stock === "out of stock" ? "out of stock" : undefined }))} />
            </Panel>
            <Panel title="Out-of-stock demand" insight={products.insights.outOfStock} currency={cur}>
              <DataTable table={products.tables[2]} currency={cur} />
            </Panel>
          </div>
        </section>

        {/* ------------------------------------------------ bookings */}
        <section id="bookings" aria-labelledby="bookings-h" className="scroll-mt-20">
          <SectionHeader id="bookings" title="Bookings and follow-ups" exportHref={exp("bookings")} />
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label="Booked" value={bookings.totals.booked} insight={bookings.insights.bookings} />
            <Kpi label="Show rate" value={bookings.totals.completed + bookings.totals.noShow ? `${Math.round(bookings.showRate)}%` : "—"} insight={bookings.insights.types ?? `${bookings.totals.completed} showed up, ${bookings.totals.noShow} did not.`} />
            <Kpi label="No-shows" value={bookings.totals.noShow} insight={bookings.totals.noShow ? "The agent offers each of them a new time." : "Everyone due turned up or is not marked yet."} />
            <Kpi label="Follow-ups sent" value={bookings.followUpTotals.sent} insight={bookings.insights.followUps} />
          </div>
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <Panel title="Bookings by type" insight={bookings.insights.bookings} currency={cur}>
              <DataTable table={bookings.tables[0]} currency={cur} />
            </Panel>
            <Panel title="Follow-ups: replied within 72 hours" insight={bookings.insights.followUps} table={bookings.tables[1]} currency={cur}>
              <BarList id="chart-followups" title="Follow-up reply rate by kind" desc="Share of follow-ups sent in the period that got a reply within 72 hours." max={100} items={bookings.followUps.map((f) => ({ label: f.kind, value: f.replyRate, display: `${Math.round(f.replyRate)}%`, note: `(${f.replied}/${f.sent}; ${f.paid} paid, ${f.booked} booked)` }))} />
            </Panel>
          </div>
        </section>

        {/* ------------------------------------------------ content & ads */}
        <section id="content" aria-labelledby="content-h" className="scroll-mt-20">
          <SectionHeader id="content" title="Content and ads" exportHref={exp("content")} />
          {content.totalPosts || content.ads.length ? (
            <div className="grid gap-3 lg:grid-cols-2">
              <Panel title="Posts published" insight={content.insights.posts} table={content.tables[0]} currency={cur}>
                <BarList id="chart-posts" title="Posts published per channel" desc="Posts that went out in the period, per channel." items={content.posts.map((p) => ({ label: p.channel, value: p.posts }))} />
              </Panel>
              <Panel title="Ads" insight={content.insights.ads} currency={cur}>
                <div className="mb-4 grid grid-cols-3 gap-3 text-center">
                  <div><p className="text-xs text-ink-3 uppercase">Spent</p><p className="font-display text-lg font-bold">{m(content.spend)}</p></div>
                  <div><p className="text-xs text-ink-3 uppercase">Sales</p><p className="font-display text-lg font-bold">{m(content.revenue)}</p></div>
                  <div><p className="text-xs text-ink-3 uppercase">ROAS</p><p className="font-display text-lg font-bold">{content.roas === null ? "—" : `${content.roas}×`}</p></div>
                </div>
                <DataTable table={content.tables[1]} currency={cur} />
              </Panel>
            </div>
          ) : (
            <p className="card p-5 text-sm text-ink-2">No posts or ads yet. Schedule posts under Posts & schedule, or draft an ad under Ads.</p>
          )}
        </section>
      </div>
    </div>
  );
}

function pctOf(a: number, b: number) {
  return b ? `${Math.round((a / b) * 100)}%` : undefined;
}
