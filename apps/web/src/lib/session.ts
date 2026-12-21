import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { readSession, type SessionInfo, SESSION_MAX_HOURS } from "./accounts";

export const SESSION_COOKIE = "hr_session";

export async function setSessionCookie(token: string) {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_HOURS * 3600,
  });
}

export async function clearSessionCookie() {
  (await cookies()).delete(SESSION_COOKIE);
}

export async function currentSession(): Promise<SessionInfo | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? readSession(token) : null;
}

export async function requestMeta() {
  const h = await headers();
  return { ip: h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null, userAgent: h.get("user-agent") };
}

/**
 * The gate for every admin page and action. Checked on the server for each request,
 * so it holds even if the proxy is bypassed.
 */
export async function requireStaff(roles: readonly string[] = ["manager", "hr", "admin"]): Promise<SessionInfo> {
  const session = await currentSession();
  if (!session) redirect("/login");
  if (session.mfaRequired && !session.mfaPassed) redirect("/login/code");
  if (session.mustChangePassword) redirect("/login/password");
  if (!["manager", "hr", "admin"].includes(session.role)) redirect("/login?error=not_staff");
  if (!roles.includes(session.role)) redirect("/?denied=1");
  return session;
}
