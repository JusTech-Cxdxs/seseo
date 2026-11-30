"use client";

import { useEffect, useState } from "react";
import { Mascot } from "@/components/Mascot";
import { savePushSubscription } from "@/lib/actions/push";

type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };

const DISMISS_KEY = "seseo_install_dismissed";
const store = {
  get(k: string) {
    try {
      return window.localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string) {
    try {
      window.localStorage.setItem(k, v);
    } catch {}
  },
};

export function urlBase64ToUint8Array(base64: string) {
  const padded = (base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? "Android" : /iPhone|iPad/i.test(ua) ? "iPhone" : /Mac/i.test(ua) ? "Mac" : /Windows/i.test(ua) ? "Windows" : /Linux/i.test(ua) ? "Linux" : "device";
  const browser = /Edg\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser";
  return `${browser} on ${os}`;
}

/**
 * "The application": registers the service worker (production only, so development reloads stay fresh),
 * keeps this device's alert subscription current, and offers to install Seseo on the home screen.
 */
export function PwaClient({ vapidKey }: { vapidKey?: string }) {
  const [install, setInstall] = useState<InstallEvent | null>(null);
  const [iosTip, setIosTip] = useState(false);

  useEffect(() => {
    if (!("serviceWorker" in navigator) || process.env.NODE_ENV !== "production") return;
    navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then(async (reg) => {
        // The browser may have rotated the subscription since last time: tell the server the current one.
        if (!vapidKey || !("PushManager" in window) || Notification.permission !== "granted") return;
        const sub = await reg.pushManager.getSubscription();
        if (sub) await savePushSubscription(sub.toJSON() as Parameters<typeof savePushSubscription>[0], deviceLabel());
      })
      .catch(() => {});
  }, [vapidKey]);

  useEffect(() => {
    const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
    if (standalone) return;
    const dismissed = Number(store.get(DISMISS_KEY) ?? 0);
    if (dismissed && Date.now() - dismissed < 30 * 86400_000) return;
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstall(e as InstallEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    // Safari on iPhone has no install prompt: show how, once in a while.
    if (/iPhone|iPad/.test(navigator.userAgent) && /Safari/.test(navigator.userAgent) && !/CriOS|FxiOS/.test(navigator.userAgent)) setIosTip(true);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  const close = () => {
    store.set(DISMISS_KEY, String(Date.now()));
    setInstall(null);
    setIosTip(false);
  };

  if (!install && !iosTip) return null;
  return (
    <div className="fixed inset-x-0 top-0 z-50 flex justify-center p-3 sm:top-auto sm:bottom-4 sm:left-auto sm:right-4 sm:justify-end" data-testid="install-prompt">
      <div className="bg-splash flex w-full max-w-sm items-center gap-3 rounded-2xl p-3 shadow-2xl shadow-brand/30" role="dialog" aria-label="Install Seseo">
        <span className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-white">
          <Mascot size={40} mood="wave" decorative />
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-semibold">Put Seseo on your home screen</p>
          <p className="text-white/90">{install ? "Chats and alerts in real time, like an app." : "Tap Share, then “Add to Home Screen”."}</p>
        </div>
        {install ? (
          <button
            type="button"
            className="rounded-xl bg-white px-3 py-2 text-sm font-semibold text-[#0f3fc4] hover:bg-white/90"
            onClick={async () => {
              await install.prompt();
              await install.userChoice.catch(() => null);
              close();
            }}
          >
            Install
          </button>
        ) : null}
        <button type="button" className="grid h-8 w-8 place-items-center rounded-lg text-white hover:bg-white/15" aria-label="Not now" onClick={close}>
          ×
        </button>
      </div>
    </div>
  );
}
