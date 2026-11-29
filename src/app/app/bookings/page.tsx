import { and, asc, eq, gte, lt } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Empty, PageHeader, Status } from "@/components/ui";
import { manualBooking, saveBookingType, setBookingStatus } from "@/lib/actions/crm";
import { requireWorkspace } from "@/lib/auth";
import { availability } from "@/lib/bookings";
import { can } from "@/lib/permissions";
import { addDays, localDay, zonedToUtc } from "@/lib/time";

export const metadata = { title: "Bookings" };

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const NEXT: Record<string, Array<{ to: string; label: string }>> = {
  requested: [{ to: "confirmed", label: "Confirm" }, { to: "cancelled", label: "Cancel" }],
  confirmed: [{ to: "completed", label: "Came" }, { to: "no_show", label: "No-show" }, { to: "cancelled", label: "Cancel" }],
  completed: [],
  no_show: [{ to: "completed", label: "Actually came" }],
  cancelled: [{ to: "confirmed", label: "Restore" }],
};

type BookingType = typeof schema.bookingTypes.$inferSelect;
/** Same as lib/bookings.ts: a type with no hours set uses these. */
const DEFAULT_HOURS: Record<string, [string, string]> = { "1": ["09:00", "17:00"], "2": ["09:00", "17:00"], "3": ["09:00", "17:00"], "4": ["09:00", "17:00"], "5": ["09:00", "17:00"], "6": ["10:00", "14:00"] };

function TypeForm({ t }: { t?: BookingType }) {
  const p = t?.id ?? "new";
  const hours = t && Object.keys(t.hours ?? {}).length ? t.hours : DEFAULT_HOURS;
  return (
    <ActionForm action={saveBookingType} className="space-y-3" resetOnOk={!t}>
      {t ? <input type="hidden" name="typeId" value={t.id} /> : null}
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="sm:col-span-3">
          <label htmlFor={`bt-name-${p}`} className="label">Name</label>
          <input id={`bt-name-${p}`} name="name" defaultValue={t?.name} className="input" required placeholder="Test drive" maxLength={80} />
        </div>
        <div>
          <label htmlFor={`bt-dur-${p}`} className="label">Minutes</label>
          <input id={`bt-dur-${p}`} name="durationMin" type="number" min={10} max={600} defaultValue={t?.durationMin ?? 60} className="input" />
        </div>
        <div>
          <label htmlFor={`bt-cap-${p}`} className="label">At the same time</label>
          <input id={`bt-cap-${p}`} name="capacity" type="number" min={1} max={100} defaultValue={t?.capacity ?? 1} className="input" />
        </div>
        <label className="flex items-end gap-2 pb-2 text-sm">
          <input type="checkbox" name="active" defaultChecked={t ? t.active : true} /> Customers can book
        </label>
        <div className="sm:col-span-3">
          <label htmlFor={`bt-loc-${p}`} className="label">Location</label>
          <input id={`bt-loc-${p}`} name="location" defaultValue={t?.location ?? ""} className="input" placeholder="Showroom, 12 Admiralty Way, Lekki" />
        </div>
        <div className="sm:col-span-3">
          <label htmlFor={`bt-req-${p}`} className="label">What to bring</label>
          <input id={`bt-req-${p}`} name="requirements" defaultValue={t?.requirements ?? ""} className="input" placeholder="A valid driver’s licence" />
        </div>
        <div className="sm:col-span-6">
          <label htmlFor={`bt-ntf-${p}`} className="label">Also email every booking to (optional)</label>
          <input id={`bt-ntf-${p}`} name="notifyEmail" type="email" defaultValue={t?.notifyEmail ?? ""} className="input" placeholder="service@yourcompany.com (EJO's service mailbox turns it into a request)" />
          <p className="mt-1 text-xs text-ink-3">Each new, moved or cancelled booking is emailed here with a calendar invite. Point it at EJO&apos;s support mailbox so the workshop sees it.</p>
        </div>
      </div>
      <fieldset>
        <legend className="label">Open hours (leave a day empty when closed)</legend>
        <div className="grid gap-1.5">
          {DAYS.map((d, i) => {
            const h = hours[String(i + 1)];
            return (
              <div key={d} className="grid grid-cols-[3rem_1fr_1fr] items-center gap-2">
                <span className="text-sm font-medium">{d}</span>
                <label className="sr-only" htmlFor={`bt-f${i + 1}-${p}`}>{d} opens</label>
                <input id={`bt-f${i + 1}-${p}`} name={`from${i + 1}`} type="time" defaultValue={h?.[0] ?? ""} className="input py-1.5" />
                <label className="sr-only" htmlFor={`bt-t${i + 1}-${p}`}>{d} closes</label>
                <input id={`bt-t${i + 1}-${p}`} name={`to${i + 1}`} type="time" defaultValue={h?.[1] ?? ""} className="input py-1.5" />
              </div>
            );
          })}
        </div>
      </fieldset>
      <Submit className={t ? "btn-ghost" : "btn-primary"}>{t ? "Save" : "Add booking type"}</Submit>
    </ActionForm>
  );
}

export default async function BookingsPage({ searchParams }: { searchParams: Promise<{ type?: string; day?: string; past?: string }> }) {
  const ws = await requireWorkspace("customers.read");
  const sp = await searchParams;
  const biz = ws.business.id;
  const tz = ws.business.timezone;
  const edit = can(ws.role, "bookings.edit");
  const today = localDay(new Date(), tz);
  const from = zonedToUtc(sp.past ? addDays(today, -7) : today, "00:00", tz);
  const to = zonedToUtc(addDays(today, 15), "00:00", tz);

  const [types, rows] = await Promise.all([
    db.select().from(schema.bookingTypes).where(eq(schema.bookingTypes.businessId, biz)).orderBy(asc(schema.bookingTypes.name)),
    db
      .select({ b: schema.bookings, typeName: schema.bookingTypes.name, name: schema.contacts.name, phone: schema.contacts.phone })
      .from(schema.bookings)
      .innerJoin(schema.bookingTypes, eq(schema.bookingTypes.id, schema.bookings.typeId))
      .innerJoin(schema.contacts, eq(schema.contacts.id, schema.bookings.contactId))
      .where(and(eq(schema.bookings.businessId, biz), gte(schema.bookings.startsAt, from), lt(schema.bookings.startsAt, to)))
      .orderBy(asc(schema.bookings.startsAt))
      .limit(500),
  ]);

  const byDay = new Map<string, typeof rows>();
  for (const r of rows) {
    const d = localDay(r.b.startsAt, tz);
    byDay.set(d, [...(byDay.get(d) ?? []), r]);
  }
  const dayLabel = (d: string) =>
    d === today ? "Today" : d === addDays(today, 1) ? "Tomorrow" : new Intl.DateTimeFormat("en-NG", { timeZone: "UTC", weekday: "long", day: "numeric", month: "short" }).format(new Date(`${d}T12:00:00Z`));
  const timeOf = (at: Date) => new Intl.DateTimeFormat("en-NG", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(at);

  const activeTypes = types.filter((t) => t.active);
  const pickedType = activeTypes.find((t) => t.key === sp.type) ?? activeTypes[0];
  const pickedDay = sp.day && /^\d{4}-\d{2}-\d{2}$/.test(sp.day) && sp.day >= today ? sp.day : today;
  let slots: Awaited<ReturnType<typeof availability>>["days"] = [];
  let slotError: string | null = null;
  if (edit && pickedType) {
    try {
      slots = (await availability(biz, pickedType.key, pickedDay, 3)).days;
    } catch (e) {
      slotError = e instanceof Error ? e.message : "Could not load times.";
    }
  }

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="Bookings"
        subtitle={`Test drives, visits and appointments for the next two weeks · times in ${tz.replace("_", " ")}`}
        actions={<Link href={sp.past ? "/app/bookings" : "/app/bookings?past=1"} className="btn-ghost">{sp.past ? "Hide last week" : "Show last week"}</Link>}
      />

      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        <section aria-label="Upcoming bookings" className="space-y-5">
          {byDay.size ? (
            [...byDay.entries()].map(([d, list]) => (
              <div key={d}>
                <h2 className="mb-2 font-display text-base font-bold">
                  {dayLabel(d)} <span className="text-sm font-normal text-ink-3">· {list.length}</span>
                </h2>
                <ul className="space-y-2">
                  {list.map(({ b, typeName, name, phone }) => (
                    <li key={b.id} className="card flex flex-wrap items-center gap-3 p-3" data-testid="booking-row">
                      <div className="w-20 shrink-0 font-display text-lg font-extrabold tabular-nums">{timeOf(b.startsAt)}</div>
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold">
                          <Link href={`/app/customers/${b.contactId}`} className="hover:text-brand">{name ?? phone ?? "Customer"}</Link>{" "}
                          <Status s={b.status} />
                        </p>
                        <p className="text-xs text-ink-3">
                          {typeName} · {b.reference}
                          {phone ? ` · ${phone}` : ""}
                          {b.createdBy === "ai" ? " · booked by the agent" : ""}
                        </p>
                        {b.notes ? <p className="mt-1 text-sm text-ink-2">{b.notes}</p> : null}
                      </div>
                      {edit && NEXT[b.status]?.length ? (
                        <form action={setBookingStatus} className="flex flex-wrap gap-1.5">
                          <input type="hidden" name="bookingId" value={b.id} />
                          {NEXT[b.status].map((n) => (
                            <button key={n.to} name="status" value={n.to} className={`btn-ghost px-3 py-1.5 text-xs ${n.to === "no_show" || n.to === "cancelled" ? "text-bad" : ""}`} data-testid={`booking-${n.to}`}>
                              {n.label}
                            </button>
                          ))}
                        </form>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ))
          ) : (
            <Empty title="No bookings coming up">When customers book through the agent, or you add one here, they show up by day.</Empty>
          )}
          <p className="text-xs text-ink-3">Marking a no-show asks the agent to offer them a new time.</p>
        </section>

        {edit ? (
          <aside className="space-y-4">
            <section className="card p-4" aria-labelledby="book-h">
              <h2 id="book-h" className="font-display text-lg font-bold">Book someone in</h2>
              {activeTypes.length ? (
                <>
                  <form className="mt-3 grid grid-cols-[1fr_1fr_auto] items-end gap-2" aria-label="Find free times">
                    <div>
                      <label htmlFor="mb-type" className="label">Type</label>
                      <select id="mb-type" name="type" defaultValue={pickedType?.key} className="input">
                        {activeTypes.map((t) => <option key={t.id} value={t.key}>{t.name}</option>)}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="mb-day" className="label">From</label>
                      <input id="mb-day" name="day" type="date" min={today} defaultValue={pickedDay} className="input" />
                    </div>
                    <button className="btn-ghost" type="submit">Times</button>
                  </form>
                  {slotError ? <p className="mt-3 text-sm text-bad">{slotError}</p> : null}
                  {slots.length && pickedType ? (
                    <ActionForm action={manualBooking} className="mt-3 space-y-3" resetOnOk>
                      <input type="hidden" name="typeKey" value={pickedType.key} />
                      <div>
                        <label htmlFor="mb-slot" className="label">Time</label>
                        <select id="mb-slot" name="slot" className="input" required>
                          {slots.map((d) => (
                            <optgroup key={d.day} label={dayLabel(d.day)}>
                              {d.slots.map((s) => <option key={s.startsAt} value={s.startsAt}>{s.label}</option>)}
                            </optgroup>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor="mb-phone" className="label">Customer’s phone</label>
                        <input id="mb-phone" name="phone" className="input" inputMode="tel" required placeholder="0803 123 4567" />
                      </div>
                      <div>
                        <label htmlFor="mb-name" className="label">Name (only if new)</label>
                        <input id="mb-name" name="name" className="input" />
                      </div>
                      <div>
                        <label htmlFor="mb-notes" className="label">Notes</label>
                        <input id="mb-notes" name="notes" className="input" placeholder="Wants to try the white one" />
                      </div>
                      <Submit className="btn-primary w-full">Book</Submit>
                    </ActionForm>
                  ) : !slotError ? (
                    <p className="mt-3 text-sm text-ink-2">No free times in those three days. Try a later day.</p>
                  ) : null}
                </>
              ) : (
                <p className="mt-2 text-sm text-ink-2">Add a booking type below first.</p>
              )}
            </section>

            <section className="card p-4" aria-labelledby="types-h">
              <h2 id="types-h" className="font-display text-lg font-bold">Booking types</h2>
              <ul className="mt-3 space-y-2" data-testid="booking-types">
                {types.map((t) => (
                  <li key={t.id}>
                    <details className="rounded-xl border border-line p-3">
                      <summary className="flex cursor-pointer items-center justify-between gap-2 text-sm font-semibold">
                        <span>{t.name} <span className="font-normal text-ink-3">· {t.durationMin} min</span></span>
                        <Status s={t.active ? "active" : "draft"} />
                      </summary>
                      <div className="mt-3"><TypeForm t={t} /></div>
                    </details>
                  </li>
                ))}
              </ul>
              <details className="mt-3 rounded-xl border border-dashed border-line p-3" open={!types.length}>
                <summary className="cursor-pointer text-sm font-semibold text-brand">+ New booking type</summary>
                <div className="mt-3"><TypeForm /></div>
              </details>
            </section>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
