/** Sign-in, lockout, two-step codes and sessions, against a real PostgreSQL. */
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db/client";
import { auditLog, branches, employees, legalEntities, sessions, userAccounts } from "@/db/schema";
import {
  beginTotpSetup,
  changePassword,
  checkPassword,
  checkTotp,
  createAccount,
  createSession,
  decryptSecret,
  encryptSecret,
  endAllSessions,
  LOCK_MINUTES,
  MAX_FAILED_ATTEMPTS,
  passMfa,
  readSession,
  SESSION_IDLE_MINUTES,
} from "@/lib/accounts";

process.env.AUTH_SECRET_KEY = "test-key-test-key-test-key-test-key-1234";
const ids: Record<string, string> = {};
const passwords: Record<string, string> = {};
const accounts: Record<string, string> = {};

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  await db.execute(
    sql`TRUNCATE sessions, user_accounts, punches, day_requests, device_bindings, shift_assignments, holidays, shifts, timesheet_locks, employees, positions, units, branches, legal_entities RESTART IDENTITY CASCADE`,
  );
  const [entity] = await db.insert(legalEntities).values({ name: "T", country: "VN", currency: "VND" }).returning();
  const [branch] = await db
    .insert(branches)
    .values({
      legalEntityId: entity!.id,
      code: "T",
      name: "T",
      timeZone: "Asia/Ho_Chi_Minh",
      checkInPolicy: { geofences: [], wifiBssids: [], locationRule: "any", requireSelfie: false, minLiveness: 0.8, maxAccuracyMeters: 80 },
    })
    .returning();
  for (const [code, role] of [
    ["HR", "hr"],
    ["MGR", "manager"],
    ["STAFF", "employee"],
  ] as const) {
    const [e] = await db
      .insert(employees)
      .values({ code, fullName: code, branchId: branch!.id, startDate: "2026-01-01", role })
      .returning();
    ids[code] = e!.id;
    const created = await createAccount(e!.id, `${code.toLowerCase()}@example.com`, null);
    passwords[code] = created.temporaryPassword;
    accounts[code] = created.account.id;
  }
});

afterAll(async () => {
  await pool.end();
});

const codeAt = (secret: string, ts: number) =>
  new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30 }).generate({ timestamp: ts });

describe("passwords and lockout", () => {
  it("stores only a slow hash, never the password", async () => {
    const [a] = await db.select().from(userAccounts).where(eq(userAccounts.id, accounts.HR!));
    expect(a!.passwordHash.startsWith("$argon2id$")).toBe(true);
    expect(a!.passwordHash).not.toContain(passwords.HR);
  });

  it("gives the same answer for a wrong password and an unknown email", async () => {
    expect(await checkPassword("hr@example.com", "wrong-password")).toEqual({ ok: false, reason: "invalid" });
    expect(await checkPassword("nobody@example.com", "wrong-password")).toEqual({ ok: false, reason: "invalid" });
  });

  it("asks HR to set up two-step codes and to change the temporary password", async () => {
    const r = await checkPassword("HR@example.com ", passwords.HR!);
    expect(r).toMatchObject({ ok: true, role: "hr", needsMfa: true, needsMfaSetup: true, mustChangePassword: true });
  });

  it("does not require two-step codes for managers who have not turned them on", async () => {
    expect(await checkPassword("mgr@example.com", passwords.MGR!)).toMatchObject({ ok: true, needsMfa: false });
  });

  it("refuses employees who are not staff", async () => {
    expect(await checkPassword("staff@example.com", passwords.STAFF!)).toEqual({ ok: false, reason: "not_staff" });
  });

  it(`locks the account for ${LOCK_MINUTES} minutes after ${MAX_FAILED_ATTEMPTS} wrong passwords, even for the right one`, async () => {
    for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i++) await checkPassword("mgr@example.com", "nope-nope-nope");
    expect(await checkPassword("mgr@example.com", "nope-nope-nope")).toEqual({ ok: false, reason: "locked" });
    expect(await checkPassword("mgr@example.com", passwords.MGR!)).toEqual({ ok: false, reason: "locked" });
    const later = new Date(Date.now() + (LOCK_MINUTES + 1) * 60000);
    expect((await checkPassword("mgr@example.com", passwords.MGR!, later)).ok).toBe(true);
    // The audit log is append-only and keeps rows from earlier runs, so look at this account only.
    const logs = await db.select().from(auditLog).where(and(eq(auditLog.action, "login.locked"), eq(auditLog.entityId, accounts.MGR!)));
    expect(logs.length).toBe(1);
  });

  it("refuses a short new password and accepts a good one", async () => {
    expect(await changePassword(accounts.MGR!, "short")).toMatch(/at least 12/);
    expect(await changePassword(accounts.MGR!, "a long enough sentence")).toBeNull();
    expect((await checkPassword("mgr@example.com", "a long enough sentence")).ok).toBe(true);
  });

  it("turns off sign-in for terminated employees", async () => {
    await db.update(employees).set({ status: "terminated" }).where(eq(employees.id, ids.MGR!));
    expect(await checkPassword("mgr@example.com", "a long enough sentence")).toEqual({ ok: false, reason: "disabled" });
    await db.update(employees).set({ status: "active" }).where(eq(employees.id, ids.MGR!));
  });
});

describe("two-step codes", () => {
  it("encrypts the secret at rest", async () => {
    const { secret } = await beginTotpSetup(accounts.HR!);
    const [a] = await db.select().from(userAccounts).where(eq(userAccounts.id, accounts.HR!));
    expect(a!.totpSecretEnc).not.toContain(secret);
    expect(decryptSecret(a!.totpSecretEnc!)).toBe(secret);
    // Flip one bit of the encrypted data: the authentication tag must catch it.
    // (Editing a base64 character is not enough, as its spare bits may not change the bytes.)
    const [iv, tag, data] = encryptSecret("x").split(".");
    const tampered = Buffer.from(data!, "base64url");
    tampered[0]! ^= 1;
    expect(() => decryptSecret([iv, tag, tampered.toString("base64url")].join("."))).toThrow();
  });

  it("keeps the same secret if the setup page is reloaded", async () => {
    const first = await beginTotpSetup(accounts.HR!);
    const second = await beginTotpSetup(accounts.HR!);
    expect(second.secret).toBe(first.secret);
    expect(first.uri).toContain("otpauth://totp/");
  });

  it("turns codes on with the first right code, and refuses wrong or reused codes", async () => {
    const { secret } = await beginTotpSetup(accounts.HR!);
    const now = Date.now();
    expect(await checkTotp(accounts.HR!, "000000", now)).toBe(false);
    const code = codeAt(secret, now);
    expect(await checkTotp(accounts.HR!, code, now)).toBe(true);
    expect(await checkTotp(accounts.HR!, code, now)).toBe(false); // replay
    const [a] = await db.select().from(userAccounts).where(eq(userAccounts.id, accounts.HR!));
    expect(a!.totpEnabled).toBe(true);
    // The next 30-second code works.
    expect(await checkTotp(accounts.HR!, codeAt(secret, now + 30000), now + 30000)).toBe(true);
    // A code from 5 minutes ago does not.
    expect(await checkTotp(accounts.HR!, codeAt(secret, now - 300000), now + 30000)).toBe(false);
  });
});

describe("sessions", () => {
  it("is not usable for admin pages until the two-step code is passed", async () => {
    const token = await createSession(accounts.HR!, false);
    const s = await readSession(token);
    expect(s).toMatchObject({ role: "hr", mfaRequired: true, mfaPassed: false });
    await passMfa(s!.sessionId);
    expect((await readSession(token))!.mfaPassed).toBe(true);
  });

  it("stores only a hash of the session token", async () => {
    const token = await createSession(accounts.HR!, true);
    const rows = await db.select().from(sessions);
    expect(rows.some((r) => r.id === token)).toBe(false);
  });

  it(`signs out after ${SESSION_IDLE_MINUTES} idle minutes`, async () => {
    const token = await createSession(accounts.HR!, true);
    const later = new Date(Date.now() + (SESSION_IDLE_MINUTES + 1) * 60000);
    expect(await readSession(token, later)).toBeNull();
    expect(await readSession(token)).toBeNull(); // and the session is gone
  });

  it("signs out when the account is turned off", async () => {
    const token = await createSession(accounts.HR!, true);
    await db.update(userAccounts).set({ disabled: true }).where(eq(userAccounts.id, accounts.HR!));
    expect(await readSession(token)).toBeNull();
    await db.update(userAccounts).set({ disabled: false }).where(eq(userAccounts.id, accounts.HR!));
  });

  it("signs out other devices after a password change", async () => {
    const keep = await createSession(accounts.HR!, true);
    const other = await createSession(accounts.HR!, true);
    await endAllSessions(accounts.HR!, (await readSession(keep))!.sessionId);
    expect(await readSession(keep)).not.toBeNull();
    expect(await readSession(other)).toBeNull();
  });

  it("refuses a made-up token", async () => {
    expect(await readSession("made-up")).toBeNull();
  });
});
