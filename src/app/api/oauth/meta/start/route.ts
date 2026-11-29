import { cookies } from "next/headers";
import { currentWorkspace } from "@/lib/auth";
import { metaAppId, metaAuthorizeUrl } from "@/lib/channels/meta-connect";
import { env } from "@/lib/env";
import { makeState } from "@/lib/oauth-state";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** "Continue with Facebook": the owner picks the Pages (and linked Instagram accounts) to connect. */
export async function GET() {
  const ws = await currentWorkspace();
  if (!ws?.business || !can(ws.role, "channels.manage")) return Response.redirect(`${env.appUrl}/login`, 302);
  if (!metaAppId() || !env.metaAppSecret) return Response.redirect(`${env.appUrl}/app/channels?error=${encodeURIComponent("Facebook sign-in is not set up on this server yet (META_APP_ID, META_APP_SECRET).")}`, 302);
  const { state, nonce } = await makeState({ businessId: ws.business.id, userId: ws.user.id, provider: "meta" });
  (await cookies()).set("seseo_oauth", nonce, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/oauth", maxAge: 600 });
  return Response.redirect(metaAuthorizeUrl(state), 302);
}
