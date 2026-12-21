/**
 * Admin accounts, sessions and two-step codes. Framework-free so it can be tested directly;
 * src/lib/session.ts connects it to cookies and pages.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { and, eq, gt, lt } from "drizzle-orm";
import { Secret, TOTP } from "otpauth";
import { db } from "@/db/client";
import { auditLog, employees, sessions, userAccounts } from "@/db/schema";

export const STAFF_ROLES = ["manager", "hr", "admin"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
/** Roles that must use two-step codes. */
const MFA_ROLES = new Set(["hr", "admin"]);

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;
export const SESSION_IDLE_MINUTES = 60;
export const SESSION_MAX_HOURS = 12;
export const MIN_PASSWORD_LENGTH = 12;

// ---------- passwords ----------

export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (/^(.)\1+$/.test(password)) return "Use a less predictable password.";
  return null;
}

export const hashPassword = (password: string) => hash(password);

/** A random temporary password for a new account (must be changed at first sign-in). */
export function temporaryPassword(): string {
  return randomBytes(12).toString("base64url");
}

// ---------- secret encryption ----------

function key(): Buffer {
  const raw = process.env.AUTH_SECRET_KEY;
  if (!raw || raw.length < 32) throw new Error("Set AUTH_SECRET_KEY to a random string of at least 32 characters");
  return createHash("sha256").update(raw).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64url")).join(".");
}

export function decryptSecret(sealed: string): string {
  const [iv, tag, data] = sealed.split(".").map((p) => Buffer.from(p, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", key(), iv!);
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(data!), decipher.final()]).toString("utf8");
}

// ---------- audit ----------

async function audit(action: string, accountId: string | null, actorId: string | null, after?: unknown) {
  await db.insert(auditLog).values({ action, entity: "user_account", entityId: accountId, actorId, after: after ?? null });
}

// ---------- accounts ----------

export async function createAccount(employeeId: string, email: string, createdBy: string | null) {
  const password = temporaryPassword();
  const [account] = await db
    .insert(userAccounts)
    .values({ employeeId, email: email.trim().toLowerCase(), passwordHash: await hashPassword(password) })
    .returning();
  await audit("account.create", account!.id, createdBy, { employeeId, email: account!.email });
  return { account: account!, temporaryPassword: password };
}

export type LoginResult =
  | { ok: false; reason: "invalid" | "locked" | "disabled" | "not_staff" }
  | { ok: true; accountId: string; employeeId: string; role: StaffRole; needsMfa: boolean; needsMfaSetup: boolean; mustChangePassword: boolean };

/**
 * Check email + password. Locks the account for 15 minutes after 5 wrong passwords,
 * and gives the same "invalid" answer for unknown emails so accounts cannot be guessed.
 */
export async function checkPassword(email: string, password: string, now = new Date()): Promise<LoginResult> {
  const [row] = await db
    .select({ a: userAccounts, role: employees.role, status: employees.status })
    .from(userAccounts)
    .innerJoin(employees, eq(userAccounts.employeeId, employees.id))
    .where(eq(userAccounts.email, email.trim().toLowerCase()));
  if (!row) {
    await hashPassword(password); // same work either way, so timing does not reveal accounts
    return { ok: false, reason: "invalid" };
  }
  const { a } = row;
  if (a.lockedUntil && a.lockedUntil > now) return { ok: false, reason: "locked" };
  if (a.disabled || row.status === "terminated") return { ok: false, reason: "disabled" };

  if (!(await verify(a.passwordHash, password))) {
    const failed = a.failedAttempts + 1;
    const lock = failed >= MAX_FAILED_ATTEMPTS;
    await db
      .update(userAccounts)
      .set({ failedAttempts: lock ? 0 : failed, lockedUntil: lock ? new Date(now.getTime() + LOCK_MINUTES * 60000) : a.lockedUntil })
      .where(eq(userAccounts.id, a.id));
    await audit(lock ? "login.locked" : "login.failed", a.id, null);
    return { ok: false, reason: lock ? "locked" : "invalid" };
  }
  if (!(STAFF_ROLES as readonly string[]).includes(row.role)) return { ok: false, reason: "not_staff" };

  await db.update(userAccounts).set({ failedAttempts: 0, lockedUntil: null }).where(eq(userAccounts.id, a.id));
  const mfaRequired = MFA_ROLES.has(row.role) || a.totpEnabled;
  return {
    ok: true,
    accountId: a.id,
    employeeId: a.employeeId,
    role: row.role as StaffRole,
    needsMfa: mfaRequired,
    needsMfaSetup: mfaRequired && !a.totpEnabled,
    mustChangePassword: a.mustChangePassword,
  };
}

export async function changePassword(accountId: string, newPassword: string): Promise<string | null> {
  const problem = passwordProblem(newPassword);
  if (problem) return problem;
  await db
    .update(userAccounts)
    .set({ passwordHash: await hashPassword(newPassword), mustChangePassword: false })
    .where(eq(userAccounts.id, accountId));
  await audit("password.change", accountId, null);
  return null;
}

// ---------- two-step codes (authenticator app) ----------

function totpFor(secretBase32: string, label: string) {
  return new TOTP({ issuer: "HR Attendance", label, secret: Secret.fromBase32(secretBase32), digits: 6, period: 30 });
}

/** Start setup: store a new (not yet enabled) secret and return the otpauth:// link for the QR code. */
export async function beginTotpSetup(accountId: string): Promise<{ uri: string; secret: string }> {
  const [a] = await db.select().from(userAccounts).where(eq(userAccounts.id, accountId));
  if (!a) throw new Error("Account not found");
  if (a.totpEnabled) throw new Error("Two-step codes are already on");
  // Reuse an unconfirmed secret, so reloading the page does not break a code already scanned.
  const secret = a.totpSecretEnc ? decryptSecret(a.totpSecretEnc) : new Secret({ size: 20 }).base32;
  if (!a.totpSecretEnc)
    await db.update(userAccounts).set({ totpSecretEnc: encryptSecret(secret) }).where(eq(userAccounts.id, accountId));
  return { uri: totpFor(secret, a.email).toString(), secret };
}

/** Check a 6-digit code. A code that was already used is refused (no replay). */
export async function checkTotp(accountId: string, code: string, now = Date.now()): Promise<boolean> {
  const [a] = await db.select().from(userAccounts).where(eq(userAccounts.id, accountId));
  if (!a?.totpSecretEnc || !/^\d{6}$/.test(code.trim())) return false;
  const totp = totpFor(decryptSecret(a.totpSecretEnc), a.email);
  const delta = totp.validate({ token: code.trim(), timestamp: now, window: 1 });
  if (delta === null) return false;
  const counter = Math.floor(now / 30000) + delta;
  if (a.totpLastCounter !== null && counter <= a.totpLastCounter) return false;
  // Conditional update: if two requests race with the same code, only one wins.
  const updated = await db
    .update(userAccounts)
    .set({ totpLastCounter: counter, totpEnabled: true })
    .where(
      and(
        eq(userAccounts.id, accountId),
        a.totpLastCounter === null ? eq(userAccounts.id, accountId) : lt(userAccounts.totpLastCounter, counter),
      ),
    )
    .returning({ id: userAccounts.id });
  if (updated.length === 0) return false;
  if (!a.totpEnabled) await audit("mfa.enable", accountId, a.employeeId);
  return true;
}

// ---------- sessions ----------

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(accountId: string, mfaPassed: boolean, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await db.insert(sessions).values({
    id: hashToken(token),
    accountId,
    mfaPassed,
    expiresAt: new Date(now.getTime() + SESSION_MAX_HOURS * 3600_000),
    ip: meta.ip ?? null,
    userAgent: meta.userAgent?.slice(0, 300) ?? null,
  });
  return token;
}

export interface SessionInfo {
  sessionId: string;
  accountId: string;
  employeeId: string;
  fullName: string;
  role: string;
  mfaPassed: boolean;
  mfaRequired: boolean;
  totpEnabled: boolean;
  mustChangePassword: boolean;
}

/** Look up a session; expired, idle, disabled or terminated means signed out. */
export async function readSession(token: string, now = new Date()): Promise<SessionInfo | null> {
  const id = hashToken(token);
  const [row] = await db
    .select({ s: sessions, a: userAccounts, e: employees })
    .from(sessions)
    .innerJoin(userAccounts, eq(sessions.accountId, userAccounts.id))
    .innerJoin(employees, eq(userAccounts.employeeId, employees.id))
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, now)));
  if (!row) return null;
  const idleLimit = new Date(now.getTime() - SESSION_IDLE_MINUTES * 60000);
  if (row.s.lastSeenAt < idleLimit || row.a.disabled || row.e.status === "terminated") {
    await db.delete(sessions).where(eq(sessions.id, id));
    return null;
  }
  // Refresh "last seen" at most once a minute.
  if (now.getTime() - row.s.lastSeenAt.getTime() > 60000)
    await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, id));
  return {
    sessionId: id,
    accountId: row.a.id,
    employeeId: row.e.id,
    fullName: row.e.fullName,
    role: row.e.role,
    mfaPassed: row.s.mfaPassed,
    mfaRequired: MFA_ROLES.has(row.e.role) || row.a.totpEnabled,
    totpEnabled: row.a.totpEnabled,
    mustChangePassword: row.a.mustChangePassword,
  };
}

export async function passMfa(sessionId: string) {
  await db.update(sessions).set({ mfaPassed: true }).where(eq(sessions.id, sessionId));
}

export async function endSession(sessionId: string) {
  await db.delete(sessions).where(eq(sessions.id, sessionId));
}

/** Sign out everywhere, e.g. after a password change. */
export async function endAllSessions(accountId: string, exceptSessionId?: string) {
  const all = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.accountId, accountId));
  for (const s of all) if (s.id !== exceptSessionId) await db.delete(sessions).where(eq(sessions.id, s.id));
}

export async function recordLogin(accountId: string, employeeId: string, ip: string | null) {
  await db.update(userAccounts).set({ lastLoginAt: new Date() }).where(eq(userAccounts.id, accountId));
  await audit("login.success", accountId, employeeId, { ip });
}
