import { cookies } from "next/headers";
import { currentWorkspace } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { creatorInfo, exchangeCode, saveTikTokChannel } from "@/lib/channels/tiktok";
import { env } from "@/lib/env";
import { readState } from "@/lib/oauth-state";

export const dynamic = "force-dynamic";

const back = (q: string) => Response.redirect(`${env.appUrl}/app/channels?${q}`, 302);

/** TikTok sends the owner back here with a one-time code; Seseo swaps it for tokens and saves the channel. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const jar = await cookies();
  const nonce = jar.get("seseo_oauth")?.value;
  jar.delete("seseo_oauth");
  if (url.searchParams.get("error")) return back(`error=${encodeURIComponent(`TikTok: ${url.searchParams.get("error_description") ?? url.searchParams.get("error")}`)}`);
  const st = await readState(url.searchParams.get("state") ?? "", nonce, "tiktok");
  const ws = await currentWorkspace();
  // The person finishing must be the one who started, still with access to that business.
  if (!st || !ws || ws.user.id !== st.userId || !ws.businesses.some((b) => b.id === st.businessId)) return back(`error=${encodeURIComponent("That TikTok sign-in link has expired. Please try again.")}`);
  const code = url.searchParams.get("code");
  if (!code) return back(`error=${encodeURIComponent("TikTok did not send a sign-in code.")}`);
  try {
    const t = await exchangeCode(code);
    const temp = { id: "", kind: "tiktok" as const, externalId: t.openId, secrets: t as unknown as Record<string, string>, config: {} };
    const info = await creatorInfo(temp).catch(() => ({ username: "", nickname: "" }));
    const channelId = await saveTikTokChannel(st.businessId, t, info);
    await audit({ businessId: st.businessId, actor: ws.user.id, action: "channel.connect", target: channelId, detail: { kind: "tiktok", username: info.username } });
    return back("connected=tiktok");
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message : "TikTok sign-in failed")}`);
  }
}
