"use client";

import { useActionState, useRef, useState, useTransition } from "react";
import { createCampaign, previewVariants } from "@/lib/actions/ads";
import { Submit } from "@/components/forms";

type Variant = { label: string; headline: string; primaryText: string; description: string; cta: string; language: string; mediaUrl: string | null; mediaType: string; origin: string; use?: boolean };

type Props = {
  products: Array<{ id: string; name: string; price: string; image: string | null }>;
  segments: Array<{ id: string; name: string; consented: number }>;
  states: string[];
  buyers: number;
  lookalikeMin: number;
  housing: boolean;
  cap: number | null;
  committed: number; // spent this month + what running campaigns will still spend (minor units)
  daysLeft: number;
};

const STEPS = ["Goal", "Product", "Audience", "Budget & dates", "Ad copy", "Review"];
const CTA_LABEL: Record<string, string> = { WHATSAPP_MESSAGE: "Send WhatsApp message", MESSAGE_PAGE: "Send message", INSTAGRAM_MESSAGE: "Send Instagram message", SHOP_NOW: "Shop now", LEARN_MORE: "Learn more", ORDER_NOW: "Order now", BOOK_TRAVEL: "Book now" };
const CTA_FOR: Record<string, string[]> = { whatsapp: ["WHATSAPP_MESSAGE"], messenger: ["MESSAGE_PAGE"], instagram: ["INSTAGRAM_MESSAGE"], website: ["SHOP_NOW", "LEARN_MORE", "ORDER_NOW", "BOOK_TRAVEL"] };
const naira = (minor: number) => `₦${Math.round(minor / 100).toLocaleString("en-NG")}`;
const parseNaira = (s: string) => {
  const t = s.toLowerCase().replace(/[₦,\s]|naira/g, "");
  const m = t.match(/^(\d+(?:\.\d+)?)(k|m)?$/);
  if (!m) return 0;
  return Math.round(Number(m[1]) * (m[2] === "k" ? 1000 : m[2] === "m" ? 1_000_000 : 1) * 100);
};

export function CampaignWizard(p: Props) {
  const [step, setStep] = useState(0);
  const [snap, setSnap] = useState<Record<string, string | string[]>>({ objective: "messages", destination: "whatsapp", audience: "everyone", language: "en", gender: "all" });
  const [variants, setVariants] = useState<Variant[]>([]);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [drafting, startDraft] = useTransition();
  const [state, action] = useActionState(createCampaign, undefined);
  const form = useRef<HTMLFormElement>(null);

  const read = () => {
    if (!form.current) return;
    const fd = new FormData(form.current);
    const o: Record<string, string | string[]> = {};
    for (const k of new Set(fd.keys())) {
      const all = fd.getAll(k).map(String);
      o[k] = k === "states" ? all : all[0];
    }
    setSnap(o);
  };
  const v = (k: string) => (typeof snap[k] === "string" ? (snap[k] as string) : "");
  const objective = v("objective") || "messages";
  const destination = objective === "traffic" ? "website" : v("destination") === "website" ? "whatsapp" : v("destination") || "whatsapp";
  const budget = parseNaira(v("dailyBudget"));
  const states = (snap.states as string[] | undefined) ?? [];
  const special = p.housing || v("aboutCredit") === "on";

  const draft = () => {
    if (!form.current) return;
    const fd = new FormData(form.current);
    fd.set("destination", destination);
    setDraftError(null);
    startDraft(async () => {
      const r = await previewVariants(fd);
      if (r.error) setDraftError(r.error);
      else setVariants((r.variants ?? []).map((x, i) => ({ ...x, use: i < 2 })));
    });
  };
  const edit = (i: number, patch: Partial<Variant>) => setVariants((vs) => vs.map((x, j) => (j === i ? { ...x, ...patch, origin: patch.use === undefined ? "human" : x.origin } : x)));
  const chosen = variants.filter((x) => x.use);

  const product = p.products.find((x) => x.id === v("productId"));
  const segment = p.segments.find((s) => s.id === v("segmentId"));
  const audienceText =
    v("audience") === "segment"
      ? `the ${segment?.consented ?? 0} people in "${segment?.name ?? "your group"}" who agreed to marketing`
      : v("audience") === "buyers"
        ? `your ${p.buyers} past buyers who agreed to marketing`
        : v("audience") === "lookalike"
          ? `the ${v("lookalikePercent") || "1"}% of Nigerians on Facebook and Instagram most like your buyers`
          : "people across Nigeria";
  const where = states.length || v("cities") ? ` in ${[...states, ...(v("cities") ? v("cities").split(",").map((s) => s.trim()) : [])].filter(Boolean).join(", ")}` : "";
  const who = special ? "aged 18–65 (Meta's rule for housing and credit ads)" : `aged ${v("ageMin") || 18}–${v("ageMax") || 65}${v("gender") === "men" ? ", men" : v("gender") === "women" ? ", women" : ""}`;
  const days = v("endAt") ? Math.max(1, Math.round((new Date(v("endAt")).getTime() - (v("startAt") ? new Date(v("startAt")).getTime() : Date.now())) / 86400_000)) : null;
  const monthAdd = budget * Math.min(p.daysLeft, days ?? p.daysLeft);
  const overCap = p.cap !== null && p.committed + monthAdd > p.cap;
  const dest = { whatsapp: "a WhatsApp chat with your agent", messenger: "a Messenger chat with your agent", instagram: "an Instagram chat with your agent", website: v("websiteUrl") || "your website" }[destination];

  return (
    <form ref={form} action={action} onChange={read} className="space-y-4" data-testid="campaign-wizard">
      <ol className="flex flex-wrap gap-1.5 text-xs" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li key={s}>
            <button type="button" onClick={() => (i <= 4 || chosen.length ? setStep(i) : null)} className={`chip ${i === step ? "bg-brand text-white" : i < step ? "bg-brand-soft text-brand" : "bg-panel-2 text-ink-3"}`} aria-current={i === step ? "step" : undefined}>
              {i + 1}. {s}
            </button>
          </li>
        ))}
      </ol>

      <fieldset hidden={step !== 0} className="space-y-3">
        <legend className="font-semibold">What should the ad do?</legend>
        <div>
          <label className="label" htmlFor="w-name">Campaign name</label>
          <input id="w-name" name="name" className="input" placeholder="December GS3 test drives" />
        </div>
        <div className="grid gap-2">
          {[
            ["messages", "Start chats", "People tap the ad and chat with your agent, who answers, sells and takes payment."],
            ["sales", "Get sales", "Like chats, but Meta looks for people likely to pay, from the sales Seseo reports back."],
            ["traffic", "Website visits", "Send people to your website."],
          ].map(([val, l, h]) => (
            <label key={val} className="flex items-start gap-2 rounded-xl border border-line p-3 text-sm">
              <input type="radio" name="objective" value={val} defaultChecked={val === "messages"} className="mt-1" />
              <span><span className="block font-semibold">{l}</span><span className="text-ink-3">{h}</span></span>
            </label>
          ))}
        </div>
        {objective !== "traffic" ? (
          <div>
            <label className="label" htmlFor="w-dest">Where the chat opens</label>
            <select id="w-dest" name="destination" className="input" defaultValue="whatsapp">
              <option value="whatsapp">WhatsApp (Click-to-WhatsApp)</option>
              <option value="messenger">Messenger</option>
              <option value="instagram">Instagram Direct</option>
            </select>
          </div>
        ) : (
          <div>
            <input type="hidden" name="destination" value="website" />
            <label className="label" htmlFor="w-url">Your website</label>
            <input id="w-url" name="websiteUrl" className="input" placeholder="https://yourshop.ng/product" />
          </div>
        )}
      </fieldset>

      <fieldset hidden={step !== 1} className="space-y-3">
        <legend className="font-semibold">What are you advertising?</legend>
        <div>
          <label className="label" htmlFor="w-prod">Product</label>
          <select id="w-prod" name="productId" className="input" defaultValue="">
            <option value="">The whole business</option>
            {p.products.map((x) => (
              <option key={x.id} value={x.id}>{x.name} · {x.price}</option>
            ))}
          </select>
          {product && !product.image ? <p className="mt-1 text-xs text-warn">This product has no picture; you will add a picture or video link in the ad copy step.</p> : null}
        </div>
        <div>
          <label className="label" htmlFor="w-lang">Language of the ad</label>
          <select id="w-lang" name="language" className="input" defaultValue="en">
            <option value="en">English</option>
            <option value="pcm">Pidgin</option>
          </select>
        </div>
      </fieldset>

      <fieldset hidden={step !== 2} className="space-y-3">
        <legend className="font-semibold">Who should see it?</legend>
        <div>
          <label className="label" htmlFor="w-aud">Audience</label>
          <select id="w-aud" name="audience" className="input" defaultValue="everyone">
            <option value="everyone">Everyone in Nigeria (you can narrow below)</option>
            <option value="buyers">Past buyers ({p.buyers} agreed to marketing)</option>
            {p.segments.length ? <option value="segment">A customer group</option> : null}
            {!special ? <option value="lookalike" disabled={p.buyers < p.lookalikeMin}>People like your buyers{p.buyers < p.lookalikeMin ? ` (needs ${p.lookalikeMin} buyers)` : ""}</option> : null}
          </select>
        </div>
        {v("audience") === "segment" ? (
          <div>
            <label className="label" htmlFor="w-seg">Customer group</label>
            <select id="w-seg" name="segmentId" className="input">
              {p.segments.map((s) => (
                <option key={s.id} value={s.id}>{s.name} ({s.consented} agreed to marketing)</option>
              ))}
            </select>
          </div>
        ) : null}
        {v("audience") === "lookalike" ? (
          <div>
            <label className="label" htmlFor="w-lal">How close (1% = most alike, 5% = more people)</label>
            <select id="w-lal" name="lookalikePercent" className="input" defaultValue="1">
              {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}%</option>)}
            </select>
          </div>
        ) : null}
        {(v("audience") === "everyone" || v("audience") === "lookalike" || !v("audience")) && !special ? (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="excludeBuyers" defaultChecked /> Do not show it to people who already bought
          </label>
        ) : null}
        <details className="rounded-xl border border-line p-3 text-sm">
          <summary className="cursor-pointer font-semibold">States ({states.length || "all Nigeria"})</summary>
          <div className="mt-2 grid grid-cols-2 gap-1 sm:grid-cols-3">
            {p.states.map((s) => (
              <label key={s} className="flex items-center gap-1.5"><input type="checkbox" name="states" value={s} /> {s}</label>
            ))}
          </div>
        </details>
        <div>
          <label className="label" htmlFor="w-city">Cities (comma separated, optional)</label>
          <input id="w-city" name="cities" className="input" placeholder="Ikeja, Lekki, Port Harcourt" />
        </div>
        {special ? (
          <p className="rounded-xl bg-warn-soft p-3 text-xs text-warn">
            {p.housing ? "Real estate ads" : "Credit and financing ads"} are a Meta special ad category: age, gender, interests, lookalikes and exclusions cannot be used.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="label" htmlFor="w-amin">Age from</label>
                <input id="w-amin" name="ageMin" type="number" min={18} max={65} defaultValue={18} className="input" />
              </div>
              <div>
                <label className="label" htmlFor="w-amax">to</label>
                <input id="w-amax" name="ageMax" type="number" min={18} max={65} defaultValue={65} className="input" />
              </div>
              <div>
                <label className="label" htmlFor="w-gen">Gender</label>
                <select id="w-gen" name="gender" className="input" defaultValue="all">
                  <option value="all">All</option>
                  <option value="women">Women</option>
                  <option value="men">Men</option>
                </select>
              </div>
            </div>
            <div>
              <label className="label" htmlFor="w-int">Interests (optional, comma separated)</label>
              <input id="w-int" name="interests" className="input" placeholder="Cars, Toyota, Logistics" />
            </div>
          </>
        )}
        {!p.housing ? (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="aboutCredit" /> This ad offers loans, credit or financing
          </label>
        ) : null}
      </fieldset>

      <fieldset hidden={step !== 3} className="space-y-3">
        <legend className="font-semibold">Budget and dates</legend>
        <div>
          <label className="label" htmlFor="w-budget">Daily budget (₦)</label>
          <input id="w-budget" name="dailyBudget" inputMode="decimal" className="input" placeholder="5000" />
          {budget ? <p className="mt-1 text-xs text-ink-3">About {naira(budget)} a day; Meta may spend up to {naira(budget * 1.75)} on a busy day but never more than {naira(budget * 7)} in a week.</p> : null}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label" htmlFor="w-start">Start (optional)</label>
            <input id="w-start" name="startAt" type="datetime-local" className="input" />
          </div>
          <div>
            <label className="label" htmlFor="w-end">End (optional)</label>
            <input id="w-end" name="endAt" type="datetime-local" className="input" />
          </div>
        </div>
        {p.cap !== null ? (
          <p className={`text-xs ${overCap ? "text-bad" : "text-ink-3"}`} data-testid="cap-note">
            Monthly cap {naira(p.cap)}: {naira(p.committed)} already spent or committed this month{budget ? `; this campaign adds about ${naira(monthAdd)}` : ""}.{overCap ? " That is over the cap, so it cannot be launched as it is." : ""}
          </p>
        ) : null}
      </fieldset>

      <fieldset hidden={step !== 4} className="space-y-3">
        <legend className="font-semibold">Ad copy</legend>
        <p className="text-xs text-ink-3">The agent writes three versions from your catalogue and what has been selling. Tick the ones to test: each becomes its own ad in the same ad set, and Meta spends more on the one that starts more chats. Prices must match your catalogue.</p>
        <button type="button" className="btn-ghost" onClick={draft} disabled={drafting}>{drafting ? "Writing…" : variants.length ? "Write again" : "Write 3 versions"}</button>
        {draftError ? <p role="alert" className="rounded-xl bg-bad-soft px-3 py-2 text-sm text-bad">{draftError}</p> : null}
        <ul className="space-y-3" data-testid="variants">
          {variants.map((x, i) => (
            <li key={i} className={`rounded-xl border p-3 ${x.use ? "border-brand" : "border-line"}`}>
              <label className="flex items-center gap-2 text-sm font-semibold">
                <input type="checkbox" checked={!!x.use} onChange={(e) => edit(i, { use: e.target.checked })} /> Use version {x.label}
              </label>
              <div className="mt-2 space-y-2">
                <input aria-label={`Headline ${x.label}`} className="input" value={x.headline} maxLength={40} onChange={(e) => edit(i, { headline: e.target.value })} />
                <textarea aria-label={`Main text ${x.label}`} className="input" rows={3} value={x.primaryText} maxLength={500} onChange={(e) => edit(i, { primaryText: e.target.value })} />
                <div className="grid gap-2 sm:grid-cols-2">
                  <input aria-label={`Description ${x.label}`} className="input" value={x.description} maxLength={30} onChange={(e) => edit(i, { description: e.target.value })} placeholder="Short description" />
                  <select aria-label={`Button ${x.label}`} className="input" value={CTA_FOR[destination].includes(x.cta) ? x.cta : CTA_FOR[destination][0]} onChange={(e) => edit(i, { cta: e.target.value })}>
                    {CTA_FOR[destination].map((c) => <option key={c} value={c}>{CTA_LABEL[c]}</option>)}
                  </select>
                </div>
                <input aria-label={`Picture or video link ${x.label}`} className="input" value={x.mediaUrl ?? ""} onChange={(e) => edit(i, { mediaUrl: e.target.value || null })} placeholder="https://… picture (.jpg/.png) or video (.mp4)" />
                <p className="text-right text-xs text-ink-3">{x.headline.length}/40 · {x.primaryText.length} characters</p>
              </div>
            </li>
          ))}
        </ul>
      </fieldset>

      <fieldset hidden={step !== 5} className="space-y-3">
        <legend className="font-semibold">Check and save</legend>
        <div className="rounded-xl bg-panel-2 p-3 text-sm" data-testid="wizard-summary">
          <p>
            Show {chosen.length || "no"} version{chosen.length === 1 ? "" : "s"} of an ad for <strong>{product?.name ?? "your business"}</strong> to {audienceText}{where}, {who}
            {v("excludeBuyers") === "on" && !special && (v("audience") === "everyone" || v("audience") === "lookalike") ? ", leaving out people who already bought" : ""}. A tap opens {dest}.
          </p>
          <p className="mt-2">
            Estimated spend: <strong data-testid="est-daily">{budget ? `${naira(budget)} a day` : "set a daily budget"}</strong>
            {days && budget ? `, about ${naira(budget * days)} over ${days} day${days === 1 ? "" : "s"}` : budget ? ", until you pause it" : ""}.
          </p>
          {overCap ? <p className="mt-2 text-bad">Over the monthly cap: lower the budget or set an end date.</p> : null}
          <p className="mt-2 text-xs text-ink-3">Saving spends nothing. Everything is created paused on Meta and only starts when someone with approval rights presses Approve &amp; launch.</p>
        </div>
        <input type="hidden" name="variants" value={JSON.stringify(chosen.map((x) => ({ ...x, use: undefined, cta: CTA_FOR[destination].includes(x.cta) ? x.cta : CTA_FOR[destination][0] })))} />
        <Submit pending="Saving…">Save for approval</Submit>
      </fieldset>

      {state?.error ? <p role="alert" className="rounded-xl bg-bad-soft px-3 py-2 text-sm text-bad">{state.error}</p> : null}
      {state?.ok ? <p role="status" className="rounded-xl bg-ok-soft px-3 py-2 text-sm text-ok">{state.ok}</p> : null}

      <div className="flex justify-between gap-2">
        <button type="button" className="btn-ghost" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0}>Back</button>
        {step < 5 ? (
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              read();
              if (step === 3 && !variants.length) draft();
              setStep((s) => Math.min(5, s + 1));
            }}
            disabled={step === 4 && !chosen.length}
          >
            Next
          </button>
        ) : null}
      </div>
    </form>
  );
}
