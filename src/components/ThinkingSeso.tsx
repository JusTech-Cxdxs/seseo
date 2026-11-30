"use client";

import { useFormStatus } from "react-dom";
import { Mascot } from "./Mascot";

/** Inside a form: Seso thinks (typing dots) while the form's action runs, e.g. the agent playground. */
export function ThinkingSeso({ name = "Seso" }: { name?: string }) {
  const { pending } = useFormStatus();
  return (
    <div aria-live="polite" className="min-h-0">
      {pending ? (
        <div className="flex items-center gap-2 rounded-xl bg-ai-soft px-3 py-2 text-sm text-ink-2" data-testid="playground-thinking">
          <Mascot size={36} mood="thinking" decorative />
          <span>{name} is thinking…</span>
        </div>
      ) : null}
    </div>
  );
}
