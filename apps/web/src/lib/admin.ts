/**
 * Settings that HR and admins change in the web admin: office check-in rules, holidays,
 * employees, phone app codes and staff sign-ins. Every change is validated here (not only
 * in the form) and written to the audit log with the real person who made it.
 */
import type { BranchCheckInPolicy } from "@hr/core";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { auditLog, branches, deviceBindings, employees, holidays, sessions, timesheetLocks, userAccounts } from "@/db/schema";
import { createAccount, STAFF_ROLES } from "./accounts";
import { newAppToken } from "./auth";

export class AdminError extends Error {}

export interface Actor {
  employeeId: string;
  role: string;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function audit(
  tx: Tx,
  actor: Actor,
  action: string,
  entity: string,
  entityId: string,
  before: unknown,
  after: unknown,
  reason?: string,
) {
  await tx.insert(auditLog).values({ actorId: actor.employeeId, action, entity, entityId, before, after, reason: reason ?? null });
}

function requireRole(actor: Actor, roles: readonly string[]) {
  if (!roles.includes(actor.role)) throw new AdminError("You do not have permission to change this.");
}

/** Field names people see in error messages. */
const FIELD_LABEL: Record<string, string> = {
  geofences: "Office area",
  wifiBssids: "Office Wi-Fi",
  name: "name",
  latitude: "latitude",
  longitude: "longitude",
  radiusMeters: "radius",
  minLiveness: "Minimum selfie liveness",
  maxAccuracyMeters: "Weakest GPS accepted",
  locationRule: "Check-in rule",
  code: "Employee code",
  fullName: "Full name",
  branchId: "Office",
  role: "Role",
  status: "Status",
  startDate: "Start date",
  endDate: "Last working day",
  dateFrom: "First day",
  dateTo: "Last day",
};

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const where = issue.path
    .map((part) => (typeof part === "number" ? `${part + 1}` : (FIELD_LABEL[String(part)] ?? String(part))))
    .join(" ");
  return where ? `${where}: ${issue.message}` : issue.message;
}

/** A number field; an empty or non-numeric box gives a readable message. */
const numberField = (label: string) => z.number({ error: `enter a number for ${label}` }).refine(Number.isFinite, `enter a number for ${label}`);

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new AdminError(firstIssue(result.error));
  return result.data;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use a date like 2026-04-30");

// ---------- office check-in rules ----------

const BSSID = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

export const PolicySchema = z.object({
  geofences: z
    .array(
      z.object({
        name: z.string().trim().min(1, "each area needs a name").max(60),
        latitude: numberField("latitude").pipe(z.number().min(-90, "latitude is between -90 and 90").max(90, "latitude is between -90 and 90")),
        longitude: numberField("longitude").pipe(z.number().min(-180, "longitude is between -180 and 180").max(180, "longitude is between -180 and 180")),
        radiusMeters: numberField("radius").pipe(
          z.number().int("use whole metres").min(20, "radius must be at least 20 m").max(2000, "radius must be at most 2,000 m"),
        ),
      }),
    )
    .max(10),
  wifiBssids: z
    .array(z.string().transform((v) => v.trim().toLowerCase().replace(/-/g, ":")).pipe(z.string().regex(BSSID, "Wi-Fi addresses look like a4:2b:b0:11:22:33")))
    .max(30)
    .transform((list) => [...new Set(list)]),
  locationRule: z.enum(["any", "all"]),
  requireSelfie: z.boolean(),
  minLiveness: numberField("liveness").pipe(z.number().min(0, "use a value from 0 to 1").max(1, "use a value from 0 to 1")),
  maxAccuracyMeters: numberField("GPS accuracy").pipe(z.number().int("use whole metres").min(10, "use 10 to 500 m").max(500, "use 10 to 500 m")),
}).superRefine((p, ctx) => {
  if (p.geofences.length === 0 && p.wifiBssids.length === 0)
    ctx.addIssue({ code: "custom", message: "Add at least one office area or one office Wi-Fi, or nobody can check in." });
  if (p.locationRule === "all" && (p.geofences.length === 0 || p.wifiBssids.length === 0))
    ctx.addIssue({ code: "custom", message: "\"Both\" needs at least one office area and one office Wi-Fi." });
});

export async function updateCheckInPolicy(actor: Actor, branchId: string, input: unknown) {
  requireRole(actor, ["hr", "admin"]);
  const policy: BranchCheckInPolicy = parse(PolicySchema, input);
  await db.transaction(async (tx) => {
    const [before] = await tx.select().from(branches).where(eq(branches.id, branchId));
    if (!before) throw new AdminError("Office not found.");
    await tx.update(branches).set({ checkInPolicy: policy }).where(eq(branches.id, branchId));
    await audit(tx, actor, "branch.policy.update", "branch", branchId, before.checkInPolicy, policy);
  });
  return policy;
}

// ---------- holidays ----------

const HolidaySchema = z
  .object({
    name: z.string().trim().min(1, "name the holiday").max(80),
    dateFrom: isoDate,
    dateTo: isoDate,
    paid: z.boolean(),
    /** An office id, or "company" for every office. */
    scope: z.string().min(1),
  })
  .refine((h) => h.dateTo >= h.dateFrom, { message: "the last day must be on or after the first day" })
  .refine((h) => (Date.parse(h.dateTo) - Date.parse(h.dateFrom)) / 86400000 <= 14, {
    message: "a holiday can be at most 15 days; add longer breaks as separate entries",
  });

/** Months ("2026-04") from one date to another, inclusive. */
function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.slice(0, 7).split("-").map(Number) as [number, number];
  const end = to.slice(0, 7);
  for (;;) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    out.push(key);
    if (key >= end) return out;
    m += 1;
    if (m > 12) [y, m] = [y + 1, 1];
  }
}

/** A holiday cannot be added to or removed from a month whose timesheet is already locked. */
async function refuseLockedMonths(tx: Tx, target: { kind: string; id?: string }, from: string, to: string) {
  const months = monthsBetween(from, to);
  const conditions = [inArray(timesheetLocks.month, months)];
  if (target.kind === "branch" && target.id) conditions.push(eq(timesheetLocks.branchId, target.id));
  const [locked] = await tx.select({ month: timesheetLocks.month }).from(timesheetLocks).where(and(...conditions)).limit(1);
  if (locked) throw new AdminError(`The timesheet for ${locked.month} is locked, so its holidays cannot change.`);
}

export async function addHoliday(actor: Actor, input: unknown) {
  requireRole(actor, ["hr", "admin"]);
  const h = parse(HolidaySchema, input);
  return db.transaction(async (tx) => {
    let target: { kind: "company" } | { kind: "branch"; id: string } = { kind: "company" };
    if (h.scope !== "company") {
      const [branch] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, h.scope));
      if (!branch) throw new AdminError("Office not found.");
      target = { kind: "branch", id: branch.id };
    }
    await refuseLockedMonths(tx, target, h.dateFrom, h.dateTo);
    const [row] = await tx
      .insert(holidays)
      .values({ name: h.name, dateFrom: h.dateFrom, dateTo: h.dateTo, paid: h.paid, target })
      .returning();
    await audit(tx, actor, "holiday.add", "holiday", row!.id, null, row);
    return row!;
  });
}

export async function removeHoliday(actor: Actor, holidayId: string) {
  requireRole(actor, ["hr", "admin"]);
  await db.transaction(async (tx) => {
    const [before] = await tx.select().from(holidays).where(eq(holidays.id, holidayId));
    if (!before) throw new AdminError("Holiday not found.");
    await refuseLockedMonths(tx, before.target, before.dateFrom, before.dateTo);
    await tx.delete(holidays).where(eq(holidays.id, holidayId));
    await audit(tx, actor, "holiday.remove", "holiday", holidayId, before, null);
  });
}

// ---------- employees ----------

const ROLES = ["employee", "manager", "hr", "admin"] as const;
const STATUSES = ["active", "probation", "on_leave", "terminated"] as const;
const PRIVILEGED = new Set(["hr", "admin"]);

const optionalId = z
  .string()
  .optional()
  .transform((v) => (v ? v : null));

const NewEmployeeSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9_-]{1,19}$/, "use 2–20 letters or digits, like VN014"),
  fullName: z.string().trim().min(2, "enter the full name").max(120),
  branchId: z.string().uuid("choose an office"),
  unitId: optionalId,
  positionId: optionalId,
  managerId: optionalId,
  role: z.enum(ROLES),
  status: z.enum(["active", "probation"]),
  startDate: isoDate,
});

const EmployeeUpdateSchema = z.object({
  fullName: z.string().trim().min(2, "enter the full name").max(120),
  branchId: z.string().uuid("choose an office"),
  unitId: optionalId,
  positionId: optionalId,
  managerId: optionalId,
  role: z.enum(ROLES),
  status: z.enum(STATUSES),
  endDate: z
    .string()
    .optional()
    .transform((v) => (v ? v : null))
    .pipe(isoDate.nullable()),
});

/**
 * Only an admin can give or take away the hr and admin roles, and nobody can change
 * their own role, so a single account cannot promote itself.
 */
function checkRoleChange(actor: Actor, targetId: string | null, from: string | null, to: string) {
  if (from === to) return;
  if (targetId === actor.employeeId) throw new AdminError("You cannot change your own role. Ask another admin.");
  if ((PRIVILEGED.has(to) || (from && PRIVILEGED.has(from))) && actor.role !== "admin")
    throw new AdminError("Only an admin can give or remove the HR or admin role.");
}

function isUniqueViolation(error: unknown) {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

export async function createEmployee(actor: Actor, input: unknown) {
  requireRole(actor, ["hr", "admin"]);
  const data = parse(NewEmployeeSchema, input);
  checkRoleChange(actor, null, null, data.role);
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.insert(employees).values(data).returning();
      await audit(tx, actor, "employee.create", "employee", row!.id, null, data);
      return row!;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AdminError(`The code ${data.code} is already used.`);
    throw error;
  }
}

/**
 * Change an employee. Marking someone as left also turns off everything they could
 * sign in with: the phone app code, the registered phone, and their web sign-in.
 */
export async function updateEmployee(actor: Actor, employeeId: string, input: unknown) {
  requireRole(actor, ["hr", "admin"]);
  const data = parse(EmployeeUpdateSchema, input);
  if (data.managerId === employeeId) throw new AdminError("A person cannot be their own manager.");
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(employees).where(eq(employees.id, employeeId));
    if (!before) throw new AdminError("Employee not found.");
    checkRoleChange(actor, employeeId, before.role, data.role);
    if (PRIVILEGED.has(before.role) && actor.role !== "admin")
      throw new AdminError("Only an admin can change the record of an HR or admin person.");
    if (data.status === "terminated" && !data.endDate) throw new AdminError("Enter the last working day.");
    if (data.endDate && data.endDate < before.startDate) throw new AdminError("The last working day is before the start date.");
    if (data.status === "terminated" && employeeId === actor.employeeId) throw new AdminError("You cannot mark yourself as left.");

    const leaving = data.status === "terminated" && before.status !== "terminated";
    const [after] = await tx
      .update(employees)
      .set({ ...data, ...(leaving ? { appTokenHash: null } : {}) })
      .where(eq(employees.id, employeeId))
      .returning();
    const pick = (e: typeof before) => ({
      fullName: e.fullName,
      branchId: e.branchId,
      unitId: e.unitId,
      positionId: e.positionId,
      managerId: e.managerId,
      role: e.role,
      status: e.status,
      endDate: e.endDate,
    });
    await audit(tx, actor, "employee.update", "employee", employeeId, pick(before), pick(after!));

    if (leaving) {
      await tx
        .update(deviceBindings)
        .set({ active: false, revokedAt: new Date() })
        .where(and(eq(deviceBindings.employeeId, employeeId), eq(deviceBindings.active, true)));
      const [account] = await tx.select().from(userAccounts).where(eq(userAccounts.employeeId, employeeId));
      if (account) {
        await tx.update(userAccounts).set({ disabled: true }).where(eq(userAccounts.id, account.id));
        await tx.delete(sessions).where(eq(sessions.accountId, account.id));
      }
      await audit(tx, actor, "employee.offboard", "employee", employeeId, null, {
        appCode: "revoked",
        phone: "revoked",
        webSignIn: account ? "disabled" : "none",
      });
    }
    return after!;
  });
}

/**
 * A new phone app code. It replaces the old one at once, so a lost or shared code stops
 * working. The code is returned once to show on screen; only its hash is kept.
 */
export async function issueAppCode(actor: Actor, employeeId: string): Promise<string> {
  requireRole(actor, ["hr", "admin"]);
  const { token, hash } = newAppToken();
  await db.transaction(async (tx) => {
    const [e] = await tx.select().from(employees).where(eq(employees.id, employeeId));
    if (!e) throw new AdminError("Employee not found.");
    if (e.status === "terminated") throw new AdminError("This person has left; reactivate them first.");
    await tx.update(employees).set({ appTokenHash: hash }).where(eq(employees.id, employeeId));
    await audit(tx, actor, e.appTokenHash ? "employee.app_code.replace" : "employee.app_code.issue", "employee", employeeId, null, null);
  });
  return token;
}

/** Free the employee's registered phone so they can register a new one. */
export async function releasePhone(actor: Actor, employeeId: string, reason: string) {
  requireRole(actor, ["hr", "admin"]);
  const why = reason.trim();
  if (why.length < 3) throw new AdminError("Say why the phone is being switched.");
  await db.transaction(async (tx) => {
    const [binding] = await tx
      .select()
      .from(deviceBindings)
      .where(and(eq(deviceBindings.employeeId, employeeId), eq(deviceBindings.active, true)));
    if (!binding) throw new AdminError("This person has no registered phone.");
    await tx.update(deviceBindings).set({ active: false, revokedAt: new Date() }).where(eq(deviceBindings.id, binding.id));
    await audit(tx, actor, "device.release", "device_binding", binding.id, { deviceId: binding.deviceId, model: binding.model }, null, why);
  });
}

const EmailSchema = z.string().trim().toLowerCase().email("enter a valid email address").max(200);

/** Give a manager, HR or admin person a web sign-in. Returns the one-time temporary password. */
export async function createStaffSignIn(actor: Actor, employeeId: string, email: string) {
  requireRole(actor, ["hr", "admin"]);
  const address = parse(EmailSchema, email);
  const [e] = await db.select().from(employees).where(eq(employees.id, employeeId));
  if (!e) throw new AdminError("Employee not found.");
  if (e.status === "terminated") throw new AdminError("This person has left.");
  if (!(STAFF_ROLES as readonly string[]).includes(e.role))
    throw new AdminError("Only managers, HR and admins sign in to the web admin. Change the role first.");
  if (PRIVILEGED.has(e.role) && actor.role !== "admin") throw new AdminError("Only an admin can create HR or admin sign-ins.");
  try {
    const { temporaryPassword } = await createAccount(employeeId, address, actor.employeeId);
    return temporaryPassword;
  } catch (error) {
    if (isUniqueViolation(error)) throw new AdminError("This person already has a sign-in, or the email is used by someone else.");
    throw error;
  }
}

/** Turn a web sign-in off or back on. Turning it off signs the person out everywhere. */
export async function setSignInDisabled(actor: Actor, employeeId: string, disabled: boolean) {
  requireRole(actor, ["admin"]);
  if (employeeId === actor.employeeId) throw new AdminError("You cannot turn off your own sign-in.");
  await db.transaction(async (tx) => {
    const [account] = await tx.select().from(userAccounts).where(eq(userAccounts.employeeId, employeeId));
    if (!account) throw new AdminError("This person has no sign-in.");
    await tx
      .update(userAccounts)
      .set({ disabled, failedAttempts: 0, lockedUntil: null })
      .where(eq(userAccounts.id, account.id));
    if (disabled) await tx.delete(sessions).where(eq(sessions.accountId, account.id));
    await tx.insert(auditLog).values({
      actorId: actor.employeeId,
      action: disabled ? "account.disable" : "account.enable",
      entity: "user_account",
      entityId: account.id,
    });
  });
}
