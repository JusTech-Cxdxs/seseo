"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import type { FormState } from "@/lib/actions/auth";

export function Submit({ children, className = "btn-primary", pending: pendingText }: { children: React.ReactNode; className?: string; pending?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending}>
      {pending ? (pendingText ?? "Working…") : children}
    </button>
  );
}

/** A form bound to a server action that returns { error } or { ok }, with the message shown under it. */
export function ActionForm({
  action,
  children,
  className = "space-y-4",
  resetOnOk = false,
}: {
  action: (state: FormState, form: FormData) => Promise<FormState>;
  children: React.ReactNode;
  className?: string;
  resetOnOk?: boolean;
}) {
  const [state, formAction] = useActionState(action, undefined);
  return (
    <form action={formAction} className={className} key={resetOnOk && state?.ok ? state.ok + Math.random() : undefined}>
      {children}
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
    </form>
  );
}
