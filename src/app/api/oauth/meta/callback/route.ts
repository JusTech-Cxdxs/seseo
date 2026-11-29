import { cookies } from "next/headers";
import { currentWorkspace } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { connectPages, listPages, metaUserToken } from "@/lib/channels/meta-connect";
import { env } from "@/lib/env";
import { readState } from "@/lib/oauth-state";

export const dynamic = "force-dynamic";

const back = (q: string) => Response.redirect(`${env.appUrl}/app/channels?${q}`, 302);

export async function GET(req: Request) {
  const url = new URL(req.url);
  const jar = await cookies();
  const nonce = jar.get("seseo_oauth")?.value;
  jar.delete("seseo_oauth");
  if (url.searchParams.get("error")) return back(`error=${encodeURIComponent(`Facebook: ${url.searchParams.get("error_description") ?? url.searchParams.get("error")}`)}`);
  const st = await readState(url.searchParams.get("state") ?? "", nonce, "meta");
  const ws = await currentWorkspace();
  if (!st || !ws || ws.user.id !== st.userId || !ws.businesses.some((b) => b.id === st.businessId)) return back(`error=${encodeURIComponent("That Facebook sign-in link has expired. Please try again.")}`);
  const code = url.searchParams.get("code");
  if (!code) return back(`error=${encodeURIComponent("Facebook did not send a sign-in code.")}`);
  try {
    const token = await metaUserToken(code);
    const pages = await listPages(token);
    if (!pages.length) return back(`error=${encodeURIComponent("No Facebook Pages were shared. Choose at least one Page on Facebook's screen.")}`);
    const r = await connectPages(st.businessId, pages);
    await audit({ businessId: st.businessId, actor: ws.user.id, action: "channel.connect", detail: { kind: "meta", connected: r.done, problems: r.problems } });
    const q = new URLSearchParams({ connected: r.done.join(", ") || "nothing" });
    if (r.problems.length) q.set("error", r.problems.join("; ").slice(0, 300));
    return back(q.toString());
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message : "Facebook sign-in failed")}`);
  }
}
