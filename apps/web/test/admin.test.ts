/** Settings changes (offices, holidays, employees, app codes, sign-ins), against a real PostgreSQL. */
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db/client";
import { auditLog, branches, deviceBindings, employees, holidays, legalEntities, sessions, timesheetLocks, userAccounts } from "@/db/schema";
import { checkPassword, createSession } from "@/lib/accounts";
import {
  type Actor,
  addHoliday,
  AdminError,
  createEmployee,
  createStaffSignIn,
  issueAppCode,
  releasePhone,
  removeHoliday,
  setSignInDisabled,
  updateCheckInPolicy,
  updateEmployee,
} from "@/lib/admin";
import { employeeFromRequest, hashToken } from "@/lib/auth";

process.env.AUTH_SECRET_KEY = "test-key-test-key-test-key-test-key-1234";

let branchId = "";
let otherBranchId = "";
const ids: Record<string, string> = {};
let admin: Actor;
let hr: Actor;
let manager: Actor;

const goodPolicy = {
  geofences: [{ name: "HQ", latitude: 10.7769, longitude: 106.7009, radiusMeters: 150 }],
  wifiBssids: ["A4-2B-B0-11-22-33", "a4:2b:b0:11:22:33"],
  locationRule: "any",
  requireSelfie: true,
  minLiveness: 0.8,
  maxAccuracyMeters: 80,
};

function bearer(token: string) {
  return new Request("http://test/api", { headers: { authorization: `Bearer ${token}` } });
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  await db.execute(
    sql`TRUNCATE sessions, user_accounts, punch_photos, punches, day_requests, device_bindings, shift_assignments, holidays, shifts, timesheet_locks, employees, positions, units, branches, legal_entities RESTART IDENTITY CASCADE`,
  );
  const [entity] = await db.insert(legalEntities).values({ name: "T", country: "VN", currency: "VND" }).returning();
  const policy = { geofences: [], wifiBssids: ["aa:bb:cc:dd:ee:ff"], locationRule: "any" as const, requireSelfie: false, minLiveness: 0.8, maxAccuracyMeters: 80 };
  const [b1] = await db.insert(branches).values({ legalEntityId: entity!.id, code: "HCM", name: "HCM", timeZone: "Asia/Ho_Chi_Minh", checkInPolicy: policy }).returning();
  const [b2] = await db.insert(branches).values({ legalEntityId: entity!.id, code: "PNH", name: "PNH", timeZone: "Asia/Phnom_Penh", checkInPolicy: policy }).returning();
  branchId = b1!.id;
  otherBranchId = b2!.id;
  for (const [code, role] of [
    ["ADM", "admin"],
    ["HR", "hr"],
    ["MGR", "manager"],
  ] as const) {
    const [e] = await db.insert(employees).values({ code, fullName: code, branchId, startDate: "2026-01-01", role }).returning();
    ids[code] = e!.id;
  }
  admin = { employeeId: ids.ADM!, role: "admin" };
  hr = { employeeId: ids.HR!, role: "hr" };
  manager = { employeeId: ids.MGR!, role: "manager" };
});

afterAll(async () => {
  await pool.end();
});

describe("office check-in rules", () => {
  it("saves a valid policy, tidying Wi-Fi addresses, and logs before and after", async () => {
    const saved = await updateCheckInPolicy(hr, branchId, goodPolicy);
    expect(saved.wifiBssids).toEqual(["a4:2b:b0:11:22:33"]);
    const [row] = await db.select().from(branches).where(eq(branches.id, branchId));
    expect(row!.checkInPolicy.geofences[0]!.name).toBe("HQ");
    const [log] = await db.select().from(auditLog).where(and(eq(auditLog.action, "branch.policy.update"), eq(auditLog.entityId, branchId)));
    expect(log!.actorId).toBe(ids.HR);
    expect((log!.before as { wifiBssids: string[] }).wifiBssids).toEqual(["aa:bb:cc:dd:ee:ff"]);
  });

  it("refuses rules nobody could check in with, and bad values", async () => {
    await expect(updateCheckInPolicy(hr, branchId, { ...goodPolicy, geofences: [], wifiBssids: [] })).rejects.toThrow(/at least one/);
    await expect(updateCheckInPolicy(hr, branchId, { ...goodPolicy, wifiBssids: [], locationRule: "all" })).rejects.toThrow(/Both/);
    await expect(updateCheckInPolicy(hr, branchId, { ...goodPolicy, wifiBssids: ["office-wifi"] })).rejects.toThrow(/Wi-Fi/);
    await expect(
      updateCheckInPolicy(hr, branchId, { ...goodPolicy, geofences: [{ ...goodPolicy.geofences[0], radiusMeters: 5 }] }),
    ).rejects.toThrow(/20 m/);
  });

  it("refuses managers", async () => {
    await expect(updateCheckInPolicy(manager, branchId, goodPolicy)).rejects.toBeInstanceOf(AdminError);
  });
});

describe("holidays", () => {
  it("adds an office holiday and a company holiday", async () => {
    const office = await addHoliday(hr, { name: "Reunification Day", dateFrom: "2027-04-30", dateTo: "2027-05-01", paid: true, scope: branchId });
    expect(office.target).toEqual({ kind: "branch", id: branchId });
    const company = await addHoliday(hr, { name: "New Year", dateFrom: "2027-01-01", dateTo: "2027-01-01", paid: true, scope: "company" });
    expect(company.target).toEqual({ kind: "company" });
  });

  it("refuses an end before the start and over-long holidays", async () => {
    await expect(addHoliday(hr, { name: "X", dateFrom: "2027-02-10", dateTo: "2027-02-09", paid: true, scope: branchId })).rejects.toThrow(/on or after/);
    await expect(addHoliday(hr, { name: "X", dateFrom: "2027-02-01", dateTo: "2027-03-01", paid: true, scope: branchId })).rejects.toThrow(/15 days/);
  });

  it("will not change a locked month", async () => {
    await db.insert(timesheetLocks).values({ branchId: otherBranchId, month: "2027-09", lockedBy: ids.HR! });
    // Another office's lock does not block this office.
    const h = await addHoliday(hr, { name: "Office day", dateFrom: "2027-09-02", dateTo: "2027-09-02", paid: true, scope: branchId });
    // A company-wide holiday touches every office, so the lock blocks it.
    await expect(addHoliday(hr, { name: "Company day", dateFrom: "2027-08-31", dateTo: "2027-09-01", paid: true, scope: "company" })).rejects.toThrow(/2027-09 is locked/);
    await db.insert(timesheetLocks).values({ branchId, month: "2027-09", lockedBy: ids.HR! });
    await expect(removeHoliday(hr, h.id)).rejects.toThrow(/locked/);
  });

  it("removes a holiday and keeps a copy in the audit log", async () => {
    const h = await addHoliday(hr, { name: "Temp", dateFrom: "2027-10-10", dateTo: "2027-10-10", paid: false, scope: branchId });
    await removeHoliday(hr, h.id);
    expect(await db.select().from(holidays).where(eq(holidays.id, h.id))).toHaveLength(0);
    const [log] = await db.select().from(auditLog).where(and(eq(auditLog.action, "holiday.remove"), eq(auditLog.entityId, h.id)));
    expect((log!.before as { name: string }).name).toBe("Temp");
  });
});

describe("employees and roles", () => {
  it("creates an employee with a tidy code and refuses a duplicate code", async () => {
    const e = await createEmployee(hr, { code: " vn014 ", fullName: "New Person", branchId, role: "employee", status: "probation", startDate: "2026-12-01" });
    expect(e.code).toBe("VN014");
    ids.NEW = e.id;
    await expect(
      createEmployee(hr, { code: "VN014", fullName: "Someone Else", branchId, role: "employee", status: "active", startDate: "2026-12-01" }),
    ).rejects.toThrow(/already used/);
  });

  it("lets only an admin hand out the HR or admin role", async () => {
    await expect(
      createEmployee(hr, { code: "VN015", fullName: "Would Be HR", branchId, role: "hr", status: "active", startDate: "2026-12-01" }),
    ).rejects.toThrow(/Only an admin/);
    const base = { fullName: "New Person", branchId, role: "admin", status: "active" };
    await expect(updateEmployee(hr, ids.NEW!, base)).rejects.toThrow(/Only an admin/);
    await expect(updateEmployee(hr, ids.ADM!, { ...base, fullName: "ADM" })).rejects.toThrow(/Only an admin/);
  });

  it("does not let anyone change their own role", async () => {
    await expect(updateEmployee(admin, ids.ADM!, { fullName: "ADM", branchId, role: "employee", status: "active" })).rejects.toThrow(/your own role/);
  });

  it("moves an employee to another office and logs the change", async () => {
    await updateEmployee(hr, ids.NEW!, { fullName: "New Person", branchId: otherBranchId, role: "manager", status: "active" });
    const [e] = await db.select().from(employees).where(eq(employees.id, ids.NEW!));
    expect(e!.branchId).toBe(otherBranchId);
    const logs = await db.select().from(auditLog).where(and(eq(auditLog.action, "employee.update"), eq(auditLog.entityId, ids.NEW!)));
    expect((logs.at(-1)!.before as { branchId: string }).branchId).toBe(branchId);
  });
});

describe("phone app codes and phones", () => {
  it("issues a code that works, and a new code stops the old one", async () => {
    const first = await issueAppCode(hr, ids.NEW!);
    expect((await employeeFromRequest(bearer(first)))?.id).toBe(ids.NEW);
    const second = await issueAppCode(hr, ids.NEW!);
    expect(await employeeFromRequest(bearer(first))).toBeNull();
    expect((await employeeFromRequest(bearer(second)))?.id).toBe(ids.NEW);
    const [e] = await db.select().from(employees).where(eq(employees.id, ids.NEW!));
    expect(e!.appTokenHash).toBe(hashToken(second));
    const logs = await db.select().from(auditLog).where(eq(auditLog.entityId, ids.NEW!));
    expect(logs.map((l) => l.action)).toEqual(expect.arrayContaining(["employee.app_code.issue", "employee.app_code.replace"]));
  });

  it("frees a phone only with a reason, so the person can register a new one", async () => {
    await db.insert(deviceBindings).values({ employeeId: ids.NEW!, deviceId: "phone-1", model: "Pixel" });
    await expect(releasePhone(hr, ids.NEW!, "")).rejects.toThrow(/why/);
    await releasePhone(hr, ids.NEW!, "Lost phone");
    const active = await db.select().from(deviceBindings).where(and(eq(deviceBindings.employeeId, ids.NEW!), eq(deviceBindings.active, true)));
    expect(active).toHaveLength(0);
    await expect(releasePhone(hr, ids.NEW!, "again")).rejects.toThrow(/no registered phone/);
  });
});

describe("web sign-ins", () => {
  it("creates a manager sign-in with a temporary password, and refuses plain employees", async () => {
    const temp = await createStaffSignIn(hr, ids.NEW!, "New.Person@Example.com");
    const login = await checkPassword("new.person@example.com", temp);
    expect(login.ok).toBe(true);
    const [plain] = await db.insert(employees).values({ code: "VN099", fullName: "Plain", branchId, startDate: "2026-01-01" }).returning();
    await expect(createStaffSignIn(hr, plain!.id, "plain@example.com")).rejects.toThrow(/Change the role/);
    await expect(createStaffSignIn(hr, ids.NEW!, "again@example.com")).rejects.toThrow(/already has a sign-in/);
  });

  it("only admins can create HR sign-ins", async () => {
    await expect(createStaffSignIn(hr, ids.HR!, "hr@example.com")).rejects.toThrow(/Only an admin/);
    await expect(createStaffSignIn(admin, ids.HR!, "hr@example.com")).resolves.toBeTypeOf("string");
  });

  it("an admin can turn a sign-in off, which signs the person out", async () => {
    const [account] = await db.select().from(userAccounts).where(eq(userAccounts.employeeId, ids.NEW!));
    await createSession(account!.id, true);
    await expect(setSignInDisabled(hr, ids.NEW!, true)).rejects.toBeInstanceOf(AdminError);
    await setSignInDisabled(admin, ids.NEW!, true);
    expect(await db.select().from(sessions).where(eq(sessions.accountId, account!.id))).toHaveLength(0);
    await setSignInDisabled(admin, ids.NEW!, false);
  });
});

describe("leaving", () => {
  it("needs a last day, then turns off the app code, phone and web sign-in together", async () => {
    const code = await issueAppCode(hr, ids.NEW!);
    await db.insert(deviceBindings).values({ employeeId: ids.NEW!, deviceId: "phone-2", model: "iPhone" });
    const [account] = await db.select().from(userAccounts).where(eq(userAccounts.employeeId, ids.NEW!));
    await createSession(account!.id, true);

    const leave = { fullName: "New Person", branchId: otherBranchId, role: "manager", status: "terminated" };
    await expect(updateEmployee(hr, ids.NEW!, leave)).rejects.toThrow(/last working day/);
    await expect(updateEmployee(hr, ids.NEW!, { ...leave, endDate: "2025-01-01" })).rejects.toThrow(/before the start/);
    await updateEmployee(hr, ids.NEW!, { ...leave, endDate: "2026-12-31" });

    expect(await employeeFromRequest(bearer(code))).toBeNull();
    const phones = await db.select().from(deviceBindings).where(and(eq(deviceBindings.employeeId, ids.NEW!), eq(deviceBindings.active, true)));
    expect(phones).toHaveLength(0);
    const [after] = await db.select().from(userAccounts).where(eq(userAccounts.id, account!.id));
    expect(after!.disabled).toBe(true);
    expect(await db.select().from(sessions).where(eq(sessions.accountId, account!.id))).toHaveLength(0);
    await expect(issueAppCode(hr, ids.NEW!)).rejects.toThrow(/left/);
    const [log] = await db.select().from(auditLog).where(and(eq(auditLog.action, "employee.offboard"), eq(auditLog.entityId, ids.NEW!)));
    expect(log!.actorId).toBe(ids.HR);
  });
});
