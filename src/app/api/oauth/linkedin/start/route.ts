import { cookies } from "next/headers";
import { currentWorkspace } from "@/lib/auth";
import { linkedinApp, linkedinAuthorizeUrl } from "@/lib/channels/linkedin";
import { env } from "@/lib/env";
import { makeState } from "@/lib/oauth-state";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** "Continue with LinkedIn": the owner signs in and picks which company Pages to connect. */
export async function GET() {
  const ws = await currentWorkspace();
  if (!ws?.business || !can(ws.role, "channels.manage")) return Response.redirect(`${env.appUrl}/login`, 302);
  const app = linkedinApp();
  if (!app.clientId || !app.clientSecret) return Response.redirect(`${env.appUrl}/app/channels?error=${encodeURIComponent("LinkedIn sign-in is not set up on this server yet (LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET).")}`, 302);
  const { state, nonce } = await makeState({ businessId: ws.business.id, userId: ws.user.id, provider: "linkedin" });
  (await cookies()).set("seseo_oauth", nonce, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/oauth", maxAge: 600 });
  return Response.redirect(linkedinAuthorizeUrl(state), 302);
}
