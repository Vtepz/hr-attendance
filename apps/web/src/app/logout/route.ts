import { cookies } from "next/headers";
import { endSession, readSession } from "@/lib/accounts";
import { SESSION_COOKIE } from "@/lib/session";

export async function POST(request: Request) {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    const session = await readSession(token);
    if (session) await endSession(session.sessionId);
  }
  jar.delete(SESSION_COOKIE);
  return Response.redirect(new URL("/login", request.url), 303);
}
