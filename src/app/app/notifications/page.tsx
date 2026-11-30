import { ActionForm, Submit } from "@/components/forms";
import { Mascot } from "@/components/Mascot";
import { PushDevice } from "@/components/pwa/PushDevice";
import { timeAgo } from "@/components/ui";
import { removeDevice, saveNotificationPrefs } from "@/lib/actions/push";
import { requireWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { getPrefs, listSubscriptions, PUSH_TYPES, vapidConfig, type PushType } from "@/lib/push";

export const metadata = { title: "Phone alerts" };

export default async function NotificationsPage() {
  const ws = await requireWorkspace("inbox.read");
  const [prefs, devices] = await Promise.all([getPrefs(ws.user.id), listSubscriptions(ws.user.id)]);
  const vapid = vapidConfig();
  const types = (Object.keys(PUSH_TYPES) as PushType[]).filter((t) => can(ws.role, PUSH_TYPES[t].permission));
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <header className="bg-splash relative overflow-hidden rounded-3xl p-6 sm:p-8">
        <div className="relative z-10 max-w-md">
          <h1 className="text-2xl font-extrabold sm:text-3xl">Phone alerts</h1>
          <p className="mt-2 text-white/90">Know the moment a customer needs you, a reply waits for approval, a transfer needs confirming, or your money brief is ready. Even when Seseo is closed.</p>
        </div>
        <Mascot size={120} mood="wave" className="absolute -right-2 -bottom-4 hidden sm:block" decorative />
      </header>

      <section className="card p-5" aria-labelledby="dev-h">
        <h2 id="dev-h" className="text-lg font-bold">This device</h2>
        <p className="mt-1 mb-4 text-sm text-ink-2">Works best with Seseo installed on your phone (Chrome: menu → Install app; iPhone: Share → Add to Home Screen).</p>
        <PushDevice vapidKey={vapid?.publicKey} />
      </section>

      <section className="card p-5" aria-labelledby="types-h">
        <h2 id="types-h" className="text-lg font-bold">What to alert me about</h2>
        <p className="mt-1 mb-4 text-sm text-ink-2">For every business you work in, on all your devices.</p>
        <ActionForm action={saveNotificationPrefs}>
          <fieldset className="space-y-2">
            <legend className="sr-only">Alert types</legend>
            {types.map((t) => (
              <label key={t} className="flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 hover:bg-panel-2">
                <input type="hidden" name="known" value={t} />
                <input type="checkbox" name="types" value={t} defaultChecked={prefs[t]} className="mt-1 h-4 w-4 accent-[var(--brand)]" data-testid={`pref-${t}`} />
                <span>
                  <span className="block font-semibold">{PUSH_TYPES[t].label}</span>
                  <span className="block text-sm text-ink-2">{PUSH_TYPES[t].hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <Submit>Save my alerts</Submit>
        </ActionForm>
      </section>

      <section className="card p-5" aria-labelledby="devs-h">
        <h2 id="devs-h" className="text-lg font-bold">Your devices</h2>
        {devices.length ? (
          <ul className="mt-3 divide-y divide-line">
            {devices.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                <span>
                  <span className="block font-semibold">{d.label ?? "A browser"}</span>
                  <span className="block text-xs text-ink-3">Added {timeAgo(d.createdAt)}{d.lastSentAt ? ` · last alert ${timeAgo(d.lastSentAt)}` : ""}</span>
                </span>
                <form action={removeDevice}>
                  <input type="hidden" name="id" value={d.id} />
                  <button className="btn-ghost px-3 py-1.5 text-xs">Remove</button>
                </form>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-ink-3">No devices yet. Turn alerts on above, on each phone or computer you use.</p>
        )}
      </section>
    </div>
  );
}
