"use client";

import { useEffect, useState } from "react";
import { removePushSubscription, savePushSubscription, sendTestPush } from "@/lib/actions/push";
import { deviceLabel, urlBase64ToUint8Array } from "./PwaClient";

type State = "checking" | "unsupported" | "denied" | "off" | "on" | "busy";

/** This device: turn phone alerts on or off, and send a test. */
export function PushDevice({ vapidKey }: { vapidKey?: string }) {
  const [state, setState] = useState<State>("checking");
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      if (!vapidKey || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return setState("unsupported");
      if (Notification.permission === "denied") return setState("denied");
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager.getSubscription();
      setState(sub ? "on" : "off");
    })().catch(() => setState("unsupported"));
  }, [vapidKey]);

  async function turnOn() {
    if (!vapidKey) return;
    setState("busy");
    setMessage(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setState(permission === "denied" ? "denied" : "off");
        return;
      }
      const reg = (await navigator.serviceWorker.getRegistration("/")) ?? (await navigator.serviceWorker.register("/sw.js", { scope: "/" }));
      await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(vapidKey) }));
      const r = await savePushSubscription(sub.toJSON() as Parameters<typeof savePushSubscription>[0], deviceLabel());
      if (!r.ok) throw new Error(r.error);
      setState("on");
      setMessage("Alerts are on for this device.");
    } catch (e) {
      setState("off");
      setMessage(e instanceof Error ? e.message : "Could not turn alerts on.");
    }
  }

  async function turnOff() {
    setState("busy");
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (sub) {
      await removePushSubscription(sub.endpoint);
      await sub.unsubscribe().catch(() => {});
    }
    setState("off");
    setMessage("Alerts are off for this device.");
  }

  async function test() {
    setMessage(null);
    const r = await sendTestPush();
    setMessage(r.message);
  }

  return (
    <div className="space-y-3" data-testid="push-device" data-state={state}>
      {state === "unsupported" ? (
        <p className="rounded-xl bg-panel-2 p-3 text-sm text-ink-2">
          {vapidKey ? "This browser cannot receive alerts. On iPhone, add Seseo to your home screen first, then open it from there." : "Phone alerts are not set up on this server yet. Your administrator adds VAPID keys (see docs/REALTIME_AND_APP.md)."}
        </p>
      ) : state === "denied" ? (
        <p className="rounded-xl bg-warn-soft p-3 text-sm text-warn">Notifications are blocked for Seseo in this browser. Allow them in the browser&apos;s site settings, then come back.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {state === "on" ? (
            <>
              <span className="chip bg-ok-soft text-ok">● On for this device</span>
              <button type="button" className="btn-ghost" onClick={test}>Send a test</button>
              <button type="button" className="btn-ghost" onClick={turnOff}>Turn off here</button>
            </>
          ) : (
            <button type="button" className="btn-primary" onClick={turnOn} disabled={state === "busy" || state === "checking"}>
              {state === "busy" ? "Asking your browser…" : "Turn on alerts on this device"}
            </button>
          )}
        </div>
      )}
      {message ? <p role="status" className="text-sm text-ink-2">{message}</p> : null}
    </div>
  );
}
