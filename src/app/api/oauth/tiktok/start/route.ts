import { cookies } from "next/headers";
import { currentWorkspace } from "@/lib/auth";
import { authorizeUrl, tiktokApp } from "@/lib/channels/tiktok";
import { env } from "@/lib/env";
import { makeState } from "@/lib/oauth-state";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** "Continue with TikTok": sends the owner to TikTok to approve posting for the current business. */
export async function GET() {
  const ws = await currentWorkspace();
  if (!ws?.business || !can(ws.role, "channels.manage")) return Response.redirect(`${env.appUrl}/login`, 302);
  if (!tiktokApp().clientKey) return Response.redirect(`${env.appUrl}/app/channels?error=${encodeURIComponent("TikTok is not set up on this server yet (TIKTOK_CLIENT_KEY).")}`, 302);
  const { state, nonce } = await makeState({ businessId: ws.business.id, userId: ws.user.id, provider: "tiktok" });
  (await cookies()).set("seseo_oauth", nonce, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/oauth", maxAge: 600 });
  return Response.redirect(authorizeUrl(state), 302);
}
