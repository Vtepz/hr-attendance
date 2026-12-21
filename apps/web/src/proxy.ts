import { NextResponse, type NextRequest } from "next/server";

/**
 * Phase 1 admin gate: HTTP Basic auth from ADMIN_USER / ADMIN_PASSWORD.
 * Mobile API routes use per-employee tokens instead and are excluded below.
 * Phase 2 replaces this with real sign-in, roles and MFA for admins.
 */
export function proxy(request: NextRequest) {
  const user = process.env.ADMIN_USER;
  const password = process.env.ADMIN_PASSWORD;
  if (!user || !password) {
    return new NextResponse("Set ADMIN_USER and ADMIN_PASSWORD to open the admin.", { status: 503 });
  }
  const header = request.headers.get("authorization") ?? "";
  const [scheme, encoded] = header.split(" ");
  if (scheme === "Basic" && encoded) {
    const [u, ...rest] = atob(encoded).split(":");
    if (u === user && rest.join(":") === password) return NextResponse.next();
  }
  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="HR admin"' },
  });
}

export const config = {
  matcher: ["/((?!api/punches|api/devices|api/me|_next/static|_next/image|favicon.ico).*)"],
};
