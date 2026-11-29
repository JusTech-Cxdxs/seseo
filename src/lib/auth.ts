import "server-only";
import bcrypt from "bcryptjs";
import { asc, eq, sql } from "drizzle-orm";
import { jwtVerify, SignJWT } from "jose";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { db, schema } from "@/db";
import { env } from "@/lib/env";
import { can, type Permission } from "@/lib/permissions";

/**
 * Sign-in: a signed, HTTP-only session cookie (HS256 JWT) carrying the user id and a session version.
 * Changing the password or "sign out everywhere" bumps the version and retires every older cookie.
 * In production the cookie uses the __Host- prefix: HTTPS only, this host only.
 */
export const SESSION_COOKIE = process.env.NODE_ENV === "production" ? "__Host-seseo" : "seseo";
export const BUSINESS_COOKIE = "seseo_biz";
const MAX_AGE = 14 * 86400;

const key = () => new TextEncoder().encode(env.authSecret);

export const hashPassword = (pw: string) => bcrypt.hash(pw, 12);
export const checkPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash);

export function passwordProblem(pw: string) {
  if (pw.length < 10) return "Use at least 10 characters.";
  if (pw.length > 128) return "Use 128 characters or fewer.";
  if (!/[a-zA-Z]/.test(pw) || !/\d/.test(pw)) return "Use both letters and numbers.";
  if (/^(password|qwerty|123456|seseo|admin)/i.test(pw)) return "That password is too easy to guess.";
  return null;
}

export async function startSession(user: { id: string; sessionVersion: number }) {
  const token = await new SignJWT({ sub: user.id, v: user.sessionVersion })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + MAX_AGE)
    .sign(key());
  (await cookies()).set(SESSION_COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: MAX_AGE });
  await db.update(schema.users).set({ lastLoginAt: new Date(), failedLogins: 0, lockedUntil: null }).where(eq(schema.users.id, user.id));
}

export async function endSession(everywhere = false) {
  const u = await currentUser();
  if (u && everywhere) await db.update(schema.users).set({ sessionVersion: sql`${schema.users.sessionVersion} + 1` }).where(eq(schema.users.id, u.id));
  (await cookies()).delete(SESSION_COOKIE);
}

export const currentUser = cache(async () => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key(), { algorithms: ["HS256"] });
    const [u] = await db.select().from(schema.users).where(eq(schema.users.id, String(payload.sub)));
    if (!u || u.sessionVersion !== payload.v) return null;
    return u;
  } catch {
    return null;
  }
});

export type Workspace = NonNullable<Awaited<ReturnType<typeof currentWorkspace>>>;

/** The signed-in person, their account and role, and the business they are working in. */
export const currentWorkspace = cache(async () => {
  const user = await currentUser();
  if (!user) return null;
  const ms = await db
    .select({ m: schema.memberships, a: schema.accounts })
    .from(schema.memberships)
    .innerJoin(schema.accounts, eq(schema.accounts.id, schema.memberships.accountId))
    .where(eq(schema.memberships.userId, user.id));
  if (!ms.length) return { user, membership: null, account: null, business: null, businesses: [], role: "viewer" as string };
  // Oldest first, so the default business never changes under the person.
  const all = await db
    .select()
    .from(schema.businesses)
    .where(sql`${schema.businesses.accountId} in (${sql.join(ms.map((x) => sql`${x.a.id}`), sql`, `)})`)
    .orderBy(asc(schema.businesses.createdAt), asc(schema.businesses.name));
  const allowed = all.filter((b) => {
    const m = ms.find((x) => x.a.id === b.accountId)!.m;
    return !m.businessIds.length || m.businessIds.includes(b.id);
  });
  const wanted = (await cookies()).get(BUSINESS_COOKIE)?.value;
  const business = allowed.find((b) => b.id === wanted) ?? allowed[0] ?? null;
  const pair = business ? ms.find((x) => x.a.id === business.accountId)! : ms[0];
  return { user, membership: pair.m, account: pair.a, business, businesses: allowed, role: pair.m.role };
});

/** For pages: signed in with a business, or off to sign-in / onboarding. */
export async function requireWorkspace(permission?: Permission) {
  const ws = await currentWorkspace();
  if (!ws) redirect("/login");
  if (!ws.business || !ws.account) redirect("/onboarding");
  if (permission && !can(ws.role, permission)) redirect("/app?denied=1");
  return ws as Workspace & { business: typeof schema.businesses.$inferSelect; account: typeof schema.accounts.$inferSelect };
}

/** For server actions: throws instead of redirecting, so the form shows the message. */
export async function authorize(permission: Permission) {
  const ws = await currentWorkspace();
  if (!ws?.business || !ws.account) throw new Error("Please sign in again.");
  if (!can(ws.role, permission)) throw new Error("Your role does not allow this.");
  return ws as Workspace & { business: typeof schema.businesses.$inferSelect; account: typeof schema.accounts.$inferSelect };
}

/** Ten wrong passwords lock the account for 15 minutes. */
export async function recordFailedLogin(email: string) {
  await db.execute(sql`
    update users set failed_logins = failed_logins + 1,
      locked_until = case when failed_logins + 1 >= 10 then now() + interval '15 minutes' else locked_until end
    where lower(email) = lower(${email})`);
}

export async function findUserByEmail(email: string) {
  const [u] = await db.select().from(schema.users).where(sql`lower(${schema.users.email}) = lower(${email})`);
  return u ?? null;
}

