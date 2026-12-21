/**
 * Requests and approvals: leave, work from home, overtime and missed check-in fixes.
 *
 * - The employee's manager decides; HR and admins can decide any request. Nobody
 *   decides their own.
 * - Overtime is checked against the country's legal caps when it is sent and again
 *   when it is approved, with the hours left shown to both sides.
 * - Approving writes day records (or, for a missed check-in, a manual punch under the
 *   approver's name), so the timesheet changes only through an approved request.
 * - Nothing changes in a month whose timesheet is locked.
 */
import {
  addDays,
  checkOvertime,
  type CountryCode,
  compileShift,
  type DayRequest,
  eachDate,
  holidayOn,
  localMidnightUtc,
  overtimeRulesFor,
  parseClock,
  resolveDay,
  type Shift,
  scheduledMinutes,
  toLocalDate,
  weekday,
} from "@hr/core";
import { and, eq, gte, inArray, lt, lte, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db } from "@/db/client";
import {
  auditLog,
  branches,
  dayRequests,
  employees,
  holidays,
  legalEntities,
  punches,
  type RequestDetailJson,
  requests,
  shiftAssignments,
  shifts,
  timesheetLocks,
} from "@/db/schema";
import { type Actor, AdminError } from "./admin";
import { scopeOf } from "./attendance";

export class RequestError extends AdminError {}

type EmployeeRow = typeof employees.$inferSelect;
type RequestRow = typeof requests.$inferSelect;

export const LEAVE_TYPES = {
  annual: "Annual leave",
  sick: "Sick leave",
  personal: "Personal paid leave (wedding, bereavement)",
  unpaid: "Unpaid leave",
} as const;
export const KIND_LABEL = {
  leave: "Leave",
  work_from_home: "Work from home",
  overtime: "Overtime",
  correction: "Missed check-in or check-out",
} as const;

/** A missed check-in can be fixed for up to this many days back. */
export const CORRECTION_DAYS_BACK = 30;
/** Fixes per person per month; more than this usually means a real problem to talk about. */
export const CORRECTIONS_PER_MONTH = 4;
/** One leave or WFH request covers at most this many calendar days. */
export const MAX_SPAN_DAYS = 31;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use a date like 2027-01-04");
const part = z.enum(["full", "first_half", "second_half"]).default("full");
const reason = z.string().trim().min(3, "say briefly why").max(500);

export const RequestInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("leave"), dateFrom: isoDate, dateTo: isoDate.optional(), leaveType: z.enum(["annual", "sick", "personal", "unpaid"]), part, reason }),
  z.object({ kind: z.literal("work_from_home"), dateFrom: isoDate, dateTo: isoDate.optional(), part, reason }),
  z.object({
    kind: z.literal("overtime"),
    dateFrom: isoDate,
    minutes: z.number({ error: "say how many minutes" }).int().min(15, "overtime is at least 15 minutes").max(12 * 60, "that is more than 12 hours"),
    reason,
  }),
  z.object({
    kind: z.literal("correction"),
    dateFrom: isoDate,
    time: z.string().trim().regex(/^\d{1,2}:\d{2}(\+1)?$/, "write the time like 08:05"),
    direction: z.enum(["in", "out"]),
    reason,
  }),
]);
export type RequestInputT = z.infer<typeof RequestInput>;

// ---------- context ----------

interface Context {
  employee: EmployeeRow;
  timeZone: string;
  country: CountryCode;
  today: string;
}

async function contextOf(employeeId: string, now = new Date()): Promise<Context> {
  const [row] = await db
    .select({ e: employees, timeZone: branches.timeZone, country: legalEntities.country })
    .from(employees)
    .innerJoin(branches, eq(employees.branchId, branches.id))
    .innerJoin(legalEntities, eq(branches.legalEntityId, legalEntities.id))
    .where(eq(employees.id, employeeId));
  if (!row) throw new RequestError("Employee not found.");
  return { employee: row.e, timeZone: row.timeZone, country: row.country as CountryCode, today: toLocalDate(now, row.timeZone) };
}

export interface PlannedDay {
  date: string;
  shift: (Shift & { id: string }) | null;
  holiday: string | null;
}

/** The shift (if any) and holiday (if any) on each date, as the timesheet will see them. */
export async function plannedDays(employee: EmployeeRow, from: string, to: string): Promise<PlannedDay[]> {
  const scope = await scopeOf(employee);
  const [assignmentRows, shiftRows, holidayRows] = await Promise.all([
    db.select().from(shiftAssignments),
    db.select().from(shifts),
    db.select().from(holidays),
  ]);
  const compiled = new Map(shiftRows.map((s) => [s.id, { ...compileShift(s.definition), id: s.id }]));
  return eachDate(from, to).map((date) => {
    const r = resolveDay(scope, date, assignmentRows);
    return { date, shift: r.shiftId ? (compiled.get(r.shiftId) ?? null) : null, holiday: holidayOn(scope, date, holidayRows)?.name ?? null };
  });
}

const isWorkday = (d: PlannedDay) => d.shift !== null && d.holiday === null;

async function refuseLocked(branchId: string, from: string, to: string) {
  const months = [...new Set(eachDate(from, to).map((d) => d.slice(0, 7)))];
  const [lock] = await db
    .select({ month: timesheetLocks.month })
    .from(timesheetLocks)
    .where(and(eq(timesheetLocks.branchId, branchId), inArray(timesheetLocks.month, months)))
    .limit(1);
  if (lock) throw new RequestError(`The timesheet for ${lock.month} is locked, so it cannot change. Ask HR.`);
}

/** Monday to Friday days strictly between two dates: the notice the labour office counts. */
export function workingDaysBetween(from: string, to: string): number {
  if (to <= from) return 0;
  return eachDate(addDays(from, 1), addDays(to, -1)).filter((d) => weekday(d) >= 1 && weekday(d) <= 5).length;
}

async function overtimeSoFar(employeeId: string, date: string, excludeId?: string) {
  const rows = await db
    .select({ id: requests.id, dateFrom: requests.dateFrom, detail: requests.detail })
    .from(requests)
    .where(
      and(
        eq(requests.employeeId, employeeId),
        eq(requests.kind, "overtime"),
        eq(requests.status, "approved"),
        gte(requests.dateFrom, `${date.slice(0, 4)}-01-01`),
        lte(requests.dateFrom, `${date.slice(0, 4)}-12-31`),
      ),
    );
  const hours = (list: typeof rows) => list.filter((r) => r.id !== excludeId).reduce((sum, r) => sum + (r.detail.minutes ?? 0), 0) / 60;
  return { month: hours(rows.filter((r) => r.dateFrom.slice(0, 7) === date.slice(0, 7))), year: hours(rows) };
}

export interface OvertimeView {
  allowed: boolean;
  problems: string[];
  remaining: { month: number | null; year: number | null };
}

/** Check overtime against the country's caps, as of `today` (the day it would be approved). */
export async function checkOvertimeRequest(ctx: Context, date: string, minutes: number, excludeId?: string): Promise<OvertimeView> {
  const rules = overtimeRulesFor(ctx.country, date);
  if (!rules) return { allowed: true, problems: [], remaining: { month: null, year: null } };
  const [day] = await plannedDays(ctx.employee, date, date);
  const so = await overtimeSoFar(ctx.employee.id, date, excludeId);
  const result = checkOvertime({
    rules,
    normalHoursThatDay: day && isWorkday(day) ? scheduledMinutes(day.shift!) / 60 : 0,
    requestedHours: minutes / 60,
    monthHoursSoFar: so.month,
    yearHoursSoFar: so.year,
    extendedSector: false,
    workingDaysNotice: workingDaysBetween(ctx.today, date),
  });
  return result;
}

// ---------- sending ----------

/** Who decides: the manager, unless there is none (or they have left), then HR. */
async function approverFor(employee: EmployeeRow): Promise<string | null> {
  if (!employee.managerId) return null;
  const [m] = await db.select().from(employees).where(eq(employees.id, employee.managerId));
  return m && m.status !== "terminated" && m.id !== employee.id ? m.id : null;
}

export interface SentRequest {
  request: RequestRow;
  workdays: number;
  overtime?: OvertimeView;
}

/**
 * Send a request for an employee. `filedBy` is the employee themself (from the phone
 * app) or HR filing for them from the web admin.
 */
export async function sendRequest(employeeId: string, input: unknown, filedBy: Actor, now = new Date()): Promise<SentRequest> {
  const parsed = RequestInput.safeParse(input);
  if (!parsed.success) throw new RequestError(parsed.error.issues[0]!.message);
  const r = parsed.data;
  if (filedBy.employeeId !== employeeId && filedBy.role !== "hr" && filedBy.role !== "admin")
    throw new RequestError("Only HR can send a request for someone else.");

  const ctx = await contextOf(employeeId, now);
  if (ctx.employee.status === "terminated") throw new RequestError("This person has left.");
  const dateTo = "dateTo" in r && r.dateTo ? r.dateTo : r.dateFrom;
  if (dateTo < r.dateFrom) throw new RequestError("The last day must be on or after the first day.");
  if (eachDate(r.dateFrom, dateTo).length > MAX_SPAN_DAYS) throw new RequestError(`One request covers at most ${MAX_SPAN_DAYS} days. Send another for the rest.`);
  if (r.dateFrom < ctx.employee.startDate) throw new RequestError("That date is before the start date.");
  await refuseLocked(ctx.employee.branchId, r.dateFrom, dateTo);

  const days = await plannedDays(ctx.employee, r.dateFrom, dateTo);
  const workdays = days.filter(isWorkday);
  const detail: RequestDetailJson = {};
  let overtime: OvertimeView | undefined;

  if (r.kind === "leave" || r.kind === "work_from_home") {
    if (workdays.length === 0) throw new RequestError("There is no scheduled work on those dates, so nothing to request.");
    if (r.part !== "full") {
      if (dateTo !== r.dateFrom) throw new RequestError("A half day is for one date only.");
      if (workdays[0]!.shift!.segments.length < 2) throw new RequestError("That day's shift has no break, so it cannot be split into halves.");
    }
    // The same day cannot be asked for twice.
    const clash = await db
      .select({ dateFrom: requests.dateFrom })
      .from(requests)
      .where(
        and(
          eq(requests.employeeId, employeeId),
          inArray(requests.kind, ["leave", "work_from_home"]),
          inArray(requests.status, ["pending", "approved"]),
          lte(requests.dateFrom, dateTo),
          gte(requests.dateTo, r.dateFrom),
        ),
      )
      .limit(1);
    if (clash[0]) throw new RequestError("There is already a leave or work-from-home request on those dates.");
    detail.part = r.part;
    if (r.kind === "leave") detail.leaveType = r.leaveType;
  } else if (r.kind === "overtime") {
    overtime = await checkOvertimeRequest(ctx, r.dateFrom, r.minutes);
    if (!overtime.allowed) throw new RequestError(`This overtime is not allowed: ${overtime.problems.join("; ")}.`);
    detail.minutes = r.minutes;
  } else {
    if (r.dateFrom > ctx.today) throw new RequestError("A missed check-in can only be fixed for today or earlier.");
    if (r.dateFrom < addDays(ctx.today, -CORRECTION_DAYS_BACK)) throw new RequestError(`Fixes are possible for the last ${CORRECTION_DAYS_BACK} days. Ask HR for older ones.`);
    try {
      if (parseClock(r.time) >= 1440) throw new Error();
    } catch {
      throw new RequestError("Write the time like 08:05, between 00:00 and 23:59.");
    }
    if (filedBy.employeeId === employeeId) {
      const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(requests)
        .where(
          and(
            eq(requests.employeeId, employeeId),
            eq(requests.kind, "correction"),
            ne(requests.status, "cancelled"),
            gte(requests.dateFrom, `${r.dateFrom.slice(0, 7)}-01`),
            lt(requests.dateFrom, addDays(`${r.dateFrom.slice(0, 7)}-28`, 4).slice(0, 7) + "-01"),
          ),
        ) as [{ n: number }];
      if (n >= CORRECTIONS_PER_MONTH) throw new RequestError(`You have already sent ${CORRECTIONS_PER_MONTH} fixes this month. Please talk to HR.`);
    }
    detail.time = r.time;
    detail.direction = r.direction;
  }

  const approverId = await approverFor(ctx.employee);
  const request = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(requests)
      .values({ employeeId, kind: r.kind, dateFrom: r.dateFrom, dateTo, detail, reason: r.reason, approverId, createdBy: filedBy.employeeId })
      .returning();
    await tx.insert(auditLog).values({ actorId: filedBy.employeeId, action: "request.send", entity: "request", entityId: row!.id, after: row });
    return row!;
  });
  return { request, workdays: workdays.length, overtime };
}

/** The employee withdraws a request that nobody has decided yet. */
export async function cancelRequest(employeeId: string, requestId: string) {
  await db.transaction(async (tx) => {
    const [r] = await tx.select().from(requests).where(eq(requests.id, requestId));
    if (!r || r.employeeId !== employeeId) throw new RequestError("Request not found.");
    if (r.status !== "pending") throw new RequestError("Only a request that is still waiting can be withdrawn. Ask HR to undo a decided one.");
    await tx.update(requests).set({ status: "cancelled" }).where(eq(requests.id, requestId));
    await tx.insert(auditLog).values({ actorId: employeeId, action: "request.cancel", entity: "request", entityId: requestId });
  });
}

// ---------- deciding ----------

/** Whether this person may decide on this request. */
export function canDecide(actor: Actor, r: Pick<RequestRow, "employeeId" | "approverId">, employeeManagerId: string | null): boolean {
  if (actor.employeeId === r.employeeId) return false;
  if (actor.role === "hr" || actor.role === "admin") return true;
  return actor.role === "manager" && (r.approverId === actor.employeeId || employeeManagerId === actor.employeeId);
}

function segmentsFor(partValue: RequestDetailJson["part"], shift: Shift): number[] | "all" {
  if (!partValue || partValue === "full") return "all";
  const half = partValue === "first_half" ? 0 : shift.segments.length - 1;
  return [half];
}

function payModeFor(leaveType: RequestDetailJson["leaveType"], country: CountryCode) {
  if (leaveType === "unpaid") return "unpaid" as const;
  // In Vietnam sick days are paid by social insurance, not the employer.
  if (leaveType === "sick" && country === "VN") return "social_insurance" as const;
  return "paid" as const;
}

export async function decideRequest(actor: Actor, requestId: string, approve: boolean, note: string, now = new Date()) {
  const [r] = await db.select().from(requests).where(eq(requests.id, requestId));
  if (!r) throw new RequestError("Request not found.");
  const ctx = await contextOf(r.employeeId, now);
  if (!canDecide(actor, r, ctx.employee.managerId)) throw new RequestError("You cannot decide on this request.");
  if (r.status !== "pending") throw new RequestError("This request has already been decided or withdrawn.");
  if (!approve && note.trim().length < 3) throw new RequestError("Say why it is turned down, so the person knows what to do.");
  await refuseLocked(ctx.employee.branchId, r.dateFrom, r.dateTo);

  const days = await plannedDays(ctx.employee, r.dateFrom, r.dateTo);
  if (approve && r.kind === "overtime") {
    const check = await checkOvertimeRequest(ctx, r.dateFrom, r.detail.minutes ?? 0, r.id);
    if (!check.allowed) throw new RequestError(`It can no longer be approved: ${check.problems.join("; ")}.`);
  }

  await db.transaction(async (tx) => {
    // Re-check inside the transaction so two people deciding at once cannot both win.
    const [fresh] = await tx.select({ status: requests.status }).from(requests).where(eq(requests.id, r.id)).for("update");
    if (fresh!.status !== "pending") throw new RequestError("This request has already been decided or withdrawn.");
    let punchId: string | null = null;

    if (approve) {
      if (r.kind === "leave" || r.kind === "work_from_home") {
        const values = days.filter(isWorkday).map((d) => {
          const segments = segmentsFor(r.detail.part, d.shift!);
          const detail: DayRequest =
            r.kind === "leave"
              ? { kind: "leave", id: r.id, reasonCode: r.detail.leaveType ?? "annual", payMode: payModeFor(r.detail.leaveType, ctx.country), segments }
              : { kind: "work_from_home", id: r.id, segments };
          return { employeeId: r.employeeId, requestId: r.id, date: d.date, detail, status: "approved" as const, approvedBy: actor.employeeId };
        });
        if (values.length) await tx.insert(dayRequests).values(values);
      } else if (r.kind === "overtime") {
        const detail: DayRequest = { kind: "overtime", id: r.id, approvedMinutes: r.detail.minutes ?? 0 };
        await tx.insert(dayRequests).values({ employeeId: r.employeeId, requestId: r.id, date: r.dateFrom, detail, status: "approved", approvedBy: actor.employeeId });
      } else {
        const at = new Date(localMidnightUtc(r.dateFrom, ctx.timeZone).getTime() + parseClock(r.detail.time ?? "00:00") * 60000);
        const [p] = await tx
          .insert(punches)
          .values({
            employeeId: r.employeeId,
            at,
            method: "manual",
            decision: "accept",
            fraudScore: 0,
            fraudFlags: [],
            actorId: actor.employeeId,
            reason: `Approved fix (${r.detail.direction === "in" ? "check-in" : "check-out"}): ${r.reason}`,
          })
          .returning();
        punchId = p!.id;
      }
    }
    await tx
      .update(requests)
      .set({ status: approve ? "approved" : "rejected", decidedBy: actor.employeeId, decidedAt: now, decisionNote: note.trim() || null, punchId })
      .where(eq(requests.id, r.id));
    await tx.insert(auditLog).values({
      actorId: actor.employeeId,
      action: approve ? "request.approve" : "request.reject",
      entity: "request",
      entityId: r.id,
      after: { punchId },
      reason: note.trim() || null,
    });
  });
}

/** HR undoes an approved leave, WFH or overtime request (for example, the person came in after all). */
export async function revokeRequest(actor: Actor, requestId: string, note: string) {
  if (actor.role !== "hr" && actor.role !== "admin") throw new RequestError("Only HR can undo a decided request.");
  if (note.trim().length < 3) throw new RequestError("Say why it is being undone.");
  const [r] = await db.select().from(requests).where(eq(requests.id, requestId));
  if (!r) throw new RequestError("Request not found.");
  if (r.status !== "approved") throw new RequestError("Only an approved request can be undone.");
  if (r.kind === "correction") throw new RequestError("A fixed check-in cannot be undone here; mark it on the Check-ins page instead.");
  const ctx = await contextOf(r.employeeId);
  await refuseLocked(ctx.employee.branchId, r.dateFrom, r.dateTo);
  await db.transaction(async (tx) => {
    await tx.update(dayRequests).set({ status: "cancelled" }).where(eq(dayRequests.requestId, r.id));
    await tx.update(requests).set({ status: "cancelled" }).where(eq(requests.id, r.id));
    await tx.insert(auditLog).values({ actorId: actor.employeeId, action: "request.revoke", entity: "request", entityId: r.id, reason: note.trim() });
  });
}

// ---------- reading ----------

export interface RequestView extends RequestRow {
  employeeName: string;
  employeeCode: string;
  managerId: string | null;
  deciderName: string | null;
}

/** Today in the employee's own office time zone. */
export async function todayFor(employeeId: string, now = new Date()) {
  return (await contextOf(employeeId, now)).today;
}

export async function listRequests(filter: { employeeId?: string; status?: RequestRow["status"][]; from?: string; limit?: number }) {
  const conditions = [];
  if (filter.employeeId) conditions.push(eq(requests.employeeId, filter.employeeId));
  if (filter.status) conditions.push(inArray(requests.status, filter.status));
  if (filter.from) conditions.push(or(gte(requests.dateTo, filter.from), eq(requests.status, "pending"))!);
  const decider = alias(employees, "decider");
  const rows = await db
    .select({ r: requests, name: employees.fullName, code: employees.code, managerId: employees.managerId, deciderName: decider.fullName })
    .from(requests)
    .innerJoin(employees, eq(requests.employeeId, employees.id))
    .leftJoin(decider, eq(requests.decidedBy, decider.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(sql`${requests.createdAt} desc`)
    .limit(filter.limit ?? 200);
  return rows.map(({ r, name, code, managerId, deciderName }) => ({ ...r, employeeName: name, employeeCode: code, managerId, deciderName }) as RequestView);
}

/** A one-line summary people understand, e.g. "Annual leave, 2 workdays" or "Overtime 90 min". */
export function describeRequest(r: Pick<RequestRow, "kind" | "detail" | "dateFrom" | "dateTo">): string {
  const half = r.detail.part === "first_half" ? " (first half)" : r.detail.part === "second_half" ? " (second half)" : "";
  const dates = r.dateFrom === r.dateTo ? r.dateFrom : `${r.dateFrom} to ${r.dateTo}`;
  switch (r.kind) {
    case "leave":
      return `${LEAVE_TYPES[r.detail.leaveType ?? "annual"]}${half}, ${dates}`;
    case "work_from_home":
      return `Work from home${half}, ${dates}`;
    case "overtime":
      return `Overtime ${r.detail.minutes} min on ${dates}`;
    case "correction":
      return `Missed ${r.detail.direction === "in" ? "check-in" : "check-out"} at ${r.detail.time} on ${dates}`;
  }
}
