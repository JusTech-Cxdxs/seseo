import { cookies } from "next/headers";
import { currentWorkspace } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { finishLinkedInSignIn } from "@/lib/channels/linkedin-connect";
import { env } from "@/lib/env";
import { readState } from "@/lib/oauth-state";

export const dynamic = "force-dynamic";

const back = (q: string) => Response.redirect(`${env.appUrl}/app/channels?${q}`, 302);

/** LinkedIn sends the owner back with a one-time code: swap it for tokens, then connect the Page(s). */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const jar = await cookies();
  const nonce = jar.get("seseo_oauth")?.value;
  jar.delete("seseo_oauth");
  if (url.searchParams.get("error")) return back(`error=${encodeURIComponent(`LinkedIn: ${url.searchParams.get("error_description") ?? url.searchParams.get("error")}`)}`);
  const st = await readState(url.searchParams.get("state") ?? "", nonce, "linkedin");
  const ws = await currentWorkspace();
  // The person finishing must be the one who started, still with access to that business.
  if (!st || !ws || ws.user.id !== st.userId || !ws.businesses.some((b) => b.id === st.businessId)) return back(`error=${encodeURIComponent("That LinkedIn sign-in link has expired. Please try again.")}`);
  const code = url.searchParams.get("code");
  if (!code) return back(`error=${encodeURIComponent("LinkedIn did not send a sign-in code.")}`);
  try {
    const r = await finishLinkedInSignIn(st.businessId, st.userId, code);
    if (r.pick) return back(`linkedin=${encodeURIComponent(r.pick)}`);
    await audit({ businessId: st.businessId, actor: ws.user.id, action: "channel.connect", detail: { kind: "linkedin", connected: r.done, problems: r.problems } });
    const q = new URLSearchParams({ connected: r.done.join(", ") || "nothing" });
    if (r.problems.length) q.set("error", r.problems.join("; ").slice(0, 300));
    return back(q.toString());
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message : "LinkedIn sign-in failed")}`);
  }
}
