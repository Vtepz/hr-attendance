import { NextResponse, type NextRequest } from "next/server";

const SESSION_COOKIE = "hr_session";

/**
 * Quick check before admin pages: no session cookie means go to sign-in.
 * The real check (valid session, two-step code, role) runs on the server in
 * requireStaff() for every page and action, as the Next.js docs advise.
 * The phone API uses per-employee tokens and is excluded.
 */
export function proxy(request: NextRequest) {
  if (request.cookies.get(SESSION_COOKIE)?.value) return NextResponse.next();
  return NextResponse.redirect(new URL("/login", request.url));
}

export const config = {
  matcher: ["/((?!login|logout|api/punches|api/devices|api/me|_next/static|_next/image|favicon.ico).*)"],
};
