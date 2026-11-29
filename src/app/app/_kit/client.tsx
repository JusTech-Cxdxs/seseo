"use client";

import { useActionState, useState, useTransition } from "react";
import { useFormStatus } from "react-dom";
import type { OnceState } from "@/lib/actions/workspace";

/** Copies a value to the clipboard. */
export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn-ghost px-3 py-1 text-xs"
      onClick={() => {
        navigator.clipboard?.writeText(value).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          },
          () => setDone(false),
        );
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

/** A code block with a copy button. */
export function Snippet({ code, testId }: { code: string; testId?: string }) {
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-xl bg-panel-2 p-3 pr-20 text-xs leading-relaxed" data-testid={testId}>
        <code>{code}</code>
      </pre>
      <div className="absolute top-2 right-2">
        <CopyButton value={code} />
      </div>
    </div>
  );
}

function OnceSubmit({ children, className = "btn-primary" }: { children: React.ReactNode; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending}>
      {pending ? "Working…" : children}
    </button>
  );
}

/**
 * A form whose action may return values to show exactly once (an API key, a signing secret, an invite link).
 * They live only in this browser tab's memory; reloading the page hides them for good.
 */
export function OnceForm({
  action,
  children,
  submit,
  className = "space-y-3",
  testId,
  onceTestId,
}: {
  action: (state: OnceState, form: FormData) => Promise<OnceState>;
  children: React.ReactNode;
  submit: string;
  className?: string;
  testId?: string;
  onceTestId?: string;
}) {
  const [state, formAction] = useActionState(action, undefined);
  return (
    <div className="space-y-3">
      <form action={formAction} className={className} data-testid={testId}>
        {children}
        <OnceSubmit>{submit}</OnceSubmit>
      </form>
      {state?.error ? (
        <p role="alert" className="rounded-xl bg-bad-soft px-3 py-2 text-sm text-bad">
          {state.error}
        </p>
      ) : null}
      {state?.ok ? (
        <p role="status" className="rounded-xl bg-ok-soft px-3 py-2 text-sm text-ok">
          {state.ok}
        </p>
      ) : null}
      {state?.once?.length ? (
        <div className="space-y-2 rounded-xl border border-warn/40 bg-warn-soft p-3" data-testid={onceTestId}>
          <p className="text-xs font-semibold text-warn">Shown once. Copy it somewhere safe now.</p>
          {state.once.map((o) => (
            <div key={o.label}>
              <p className="text-xs text-ink-2">{o.label}</p>
              <div className="mt-1 flex items-start gap-2">
                <code className="block min-w-0 flex-1 rounded-lg bg-panel px-2 py-1.5 text-xs break-all" data-testid="once-value">
                  {o.value}
                </code>
                <CopyButton value={o.value} />
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

type Opt = { id: string; label: string };

/** The post composer: the caption box can be filled by "Draft caption with AI" without losing the rest. */
export function PostForm({
  save,
  draft,
  channels,
  products,
  today,
  canPublish,
  initial,
}: {
  save: (state: { error?: string; ok?: string } | undefined, form: FormData) => Promise<{ error?: string; ok?: string } | undefined>;
  draft: (productId: string, note: string) => Promise<{ caption?: string; error?: string }>;
  channels: Opt[];
  products: Opt[];
  today: string;
  canPublish: boolean;
  /** Present when editing an existing post. */
  initial?: { id: string; caption: string; media: string; channelIds: string[]; day: string; time: string; mode: string; productId: string };
}) {
  const [caption, setCaption] = useState(initial?.caption ?? "");
  const [productId, setProductId] = useState(initial?.productId ?? "");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [drafting, startDraft] = useTransition();
  const [state, formAction] = useActionState(async (prev: { error?: string; ok?: string } | undefined, fd: FormData) => {
    const r = await save(prev, fd);
    if (r?.ok) {
      setCaption("");
      setProductId("");
    }
    return r;
  }, undefined);

  return (
    <form action={formAction} className="space-y-4" data-testid="post-form">
      {initial ? <input type="hidden" name="postId" value={initial.id} /> : null}
      <div>
        <label className="label" htmlFor="post-product">Product (optional)</label>
        <div className="flex flex-wrap gap-2">
          <select id="post-product" name="productId" className="input min-w-0 flex-1" value={productId} onChange={(e) => setProductId(e.target.value)}>
            <option value="">No product</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
          <button
            type="button"
            className="btn-ghost"
            disabled={drafting}
            data-testid="draft-caption"
            onClick={() =>
              startDraft(async () => {
                setDraftError(null);
                const r = await draft(productId, caption);
                if (r.caption) setCaption(r.caption);
                else setDraftError(r.error ?? "Could not draft a caption.");
              })
            }
          >
            {drafting ? "Drafting…" : "✨ Draft caption with AI"}
          </button>
        </div>
        {draftError ? <p role="alert" className="mt-1 text-xs text-bad">{draftError}</p> : null}
      </div>
      <div>
        <label className="label" htmlFor="post-caption">Caption</label>
        <textarea id="post-caption" name="caption" rows={5} className="input" value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="What do you want to say?" />
      </div>
      <div>
        <label className="label" htmlFor="post-media">Pictures and videos (one link per line, add &quot;video&quot; after a video link)</label>
        <textarea id="post-media" name="media" rows={2} className="input font-mono text-xs" defaultValue={initial?.media} placeholder={"https://…/photo.jpg\nhttps://…/clip.mp4 video"} />
      </div>
      <fieldset>
        <legend className="label">Post on</legend>
        {channels.length ? (
          <div className="flex flex-wrap gap-3">
            {channels.map((c) => (
              <label key={c.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="channelIds" value={c.id} defaultChecked={initial?.channelIds.includes(c.id)} /> {c.label}
              </label>
            ))}
          </div>
        ) : (
          <p className="text-sm text-ink-3">Connect Instagram, a Facebook Page, TikTok or LinkedIn under Channels to post there.</p>
        )}
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label className="label" htmlFor="post-day">Date</label>
          <input id="post-day" name="day" type="date" min={today} className="input" defaultValue={initial?.day} />
        </div>
        <div>
          <label className="label" htmlFor="post-time">Time</label>
          <input id="post-time" name="time" type="time" defaultValue={initial?.time || "10:00"} className="input" />
        </div>
        <div>
          <label className="label" htmlFor="post-mode">How</label>
          <select id="post-mode" name="mode" className="input" defaultValue={initial?.mode ?? "auto"}>
            <option value="auto">Post for me</option>
            <option value="remind">Remind me to post it</option>
          </select>
        </div>
      </div>
      <p className="text-xs text-ink-3">
        Leave the date empty to keep it as a draft.{canPublish ? "" : " Someone with publishing rights will need to press Publish now."}
      </p>
      <OnceSubmit>{initial ? "Save changes" : "Save post"}</OnceSubmit>
      {state?.error ? <p role="alert" className="rounded-xl bg-bad-soft px-3 py-2 text-sm text-bad">{state.error}</p> : null}
      {state?.ok ? <p role="status" className="rounded-xl bg-ok-soft px-3 py-2 text-sm text-ok">{state.ok}</p> : null}
    </form>
  );
}
