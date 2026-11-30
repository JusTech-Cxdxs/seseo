import { serveAsset } from "@/lib/billing/partners";

export const dynamic = "force-dynamic";

/** /p/<slug>/logo and /p/<slug>/hero: a partner's uploaded images, with their real content type. */
export async function GET(_: Request, { params }: { params: Promise<{ slug: string; asset: string }> }) {
  const { slug, asset } = await params;
  return serveAsset(slug, asset);
}
