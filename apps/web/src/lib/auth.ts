import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { employees } from "@/db/schema";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** A new mobile app token. Show it once (as a QR code for the phone); only its hash is stored. */
export function newAppToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

/**
 * The employee behind a mobile request. The employee is always taken from the
 * token, never from the request body, so nobody can punch for someone else.
 */
export async function employeeFromRequest(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match) return null;
  const [employee] = await db
    .select()
    .from(employees)
    .where(eq(employees.appTokenHash, hashToken(match[1]!.trim())))
    .limit(1);
  if (!employee || employee.status === "terminated") return null;
  return employee;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
