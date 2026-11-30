"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useRealtime } from "@/components/realtime/RealtimeProvider";

/**
 * The fallback for live updates: while the realtime stream is not connected (old browser, a proxy that
 * buffers streams, the database listener down), re-render the page every few seconds while the tab is
 * visible. When the stream is live this does nothing.
 */
export function AutoRefresh({ ms = 4000 }: { ms?: number }) {
  const router = useRouter();
  const { status } = useRealtime();
  useEffect(() => {
    if (status === "live") return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, ms);
    return () => clearInterval(t);
  }, [router, ms, status]);
  return null;
}
