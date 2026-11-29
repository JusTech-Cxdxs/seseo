import { verifyTikTok } from "@/lib/channels/signature";
import { ingest } from "@/lib/ingest";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const raw = await req.text();
  const ok = verifyTikTok(raw, req.headers.get("tiktok-signature"), process.env.TIKTOK_CLIENT_SECRET ?? "");
  if (!ok) return new Response("Bad signature", { status: 401 });
  await ingest("tiktok", JSON.parse(raw || "{}"), true);
  return new Response("ok");
}
