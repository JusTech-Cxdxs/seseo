import { NextResponse, type NextRequest } from "next/server";

/**
 * Every page gets a per-request nonce and a strict Content Security Policy. The dashboard (/app) needs a
 * session cookie; pages still verify the session properly on the server.
 */
export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const isApp = pathname.startsWith("/app") || pathname.startsWith("/onboarding") || pathname.startsWith("/partners/dashboard");
  const isAdmin = pathname === "/admin" || pathname.startsWith("/admin/");
  if (isApp && !req.cookies.get("seseo") && !req.cookies.get("__Host-seseo")) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = `?next=${encodeURIComponent(pathname)}`;
    return NextResponse.redirect(url);
  }
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV !== "production";
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "font-src 'self' data:",
    `connect-src 'self'${dev ? " ws:" : ""}`,
    // The service worker (/sw.js) and the app manifest are our own files; nothing else may install.
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self' https://checkout.paystack.com https://checkout.flutterwave.com",
    "object-src 'none'",
    ...(dev ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
  const h = new Headers(req.headers);
  h.set("x-nonce", nonce);
  h.set("content-security-policy", csp);
  const res = NextResponse.next({ request: { headers: h } });
  res.headers.set("Content-Security-Policy", csp);
  // Partner referrals: a visit to a partner's page or /signup?partner=<slug> remembers the partner for 60
  // days, so the sign-up is credited to them (first partner wins; the signup form's own field still overrides).
  const partner = pathname.match(/^\/p\/([a-z0-9-]{1,60})\/?$/)?.[1] ?? (pathname === "/signup" ? req.nextUrl.searchParams.get("partner")?.trim().toLowerCase() : null);
  if (partner && /^[a-z0-9-]{1,60}$/.test(partner) && !req.cookies.get("seseo_partner")) {
    res.cookies.set("seseo_partner", partner, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 86400, secure: !dev });
  }
  if (isApp || isAdmin) {
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    res.headers.set("Cache-Control", "no-store");
  }
  return res;
}

export const config = {
  matcher: [{ source: "/((?!_next/static|_next/image|api/|widget.js|favicon.ico|robots.txt|sitemap.xml).*)", missing: [{ type: "header", key: "next-router-prefetch" }] }],
};
