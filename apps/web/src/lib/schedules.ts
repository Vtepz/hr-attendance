/**
 * Shifts and schedules, as HR changes them in the web admin.
 *
 * Past days stay as they were: a shift whose times have already been worked cannot be
 * re-timed (make a new shift instead), a schedule that has started can only be ended,
 * not deleted, and nothing may change a month whose timesheet is locked.
 */
import {
  compileShift,
  findSameLevelConflicts,
  holidayOn,
  parseClock,
  resolveDay,
  ShiftValidationError,
  type ShiftInput,
  type Target,
  toLocalDate,
  addDays,
} from "@hr/core";
import { and, eq, gte, lte, or, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { auditLog, branches, employees, holidays, positions, shiftAssignments, shifts, timesheetLocks, units } from "@/db/schema";
import { type Actor, AdminError } from "./admin";
import { scopeOf } from "./attendance";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function requireEditor(actor: Actor) {
  if (actor.role !== "hr" && actor.role !== "admin") throw new AdminError("You do not have permission to change this.");
}

function firstIssue(error: z.ZodError): string {
  return error.issues[0]!.message;
}

/** Today in the company's main office time zone is close enough for "has this started" checks. */
export function todayLocal(now = new Date()): string {
  return toLocalDate(now, "Asia/Ho_Chi_Minh");
}

// ---------- shifts ----------

const clock = z.string().trim().regex(/^\d{1,2}:\d{2}(\+1)?$/, "times look like 08:00, or 06:00+1 for the next day");

const SegmentForm = z.object({
  start: clock,
  end: clock,
  checkInFrom: clock,
  checkInTo: clock,
  checkOutFrom: clock,
  checkOutTo: clock,
});

const ShiftForm = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9_-]{1,19}$/, "shift code: use 2–20 letters or digits, like OFFICE or NIGHT_A"),
  name: z.string().trim().min(2, "name the shift").max(80),
  workdayValue: z.number({ error: "workday value must be a number" }).min(0.1, "workday value must be at least 0.1").max(2, "workday value must be at most 2"),
  lateGraceMinutes: z.number({ error: "late grace must be a number" }).int().min(0, "grace cannot be negative").max(120, "late grace is at most 120 minutes"),
  earlyGraceMinutes: z.number({ error: "early grace must be a number" }).int().min(0, "grace cannot be negative").max(120, "early grace is at most 120 minutes"),
  missingPunchCredit: z.number({ error: "missing punch credit must be a number" }).min(0).max(1, "missing punch credit is between 0 and 1"),
  segments: z.array(SegmentForm).min(1, "a shift needs at least one block of work").max(3, "a shift has at most 3 blocks"),
});

/**
 * Turn the form into a shift definition. Each block's share of the day follows its length,
 * so a 4-hour morning and 4-hour afternoon are worth half a day each.
 */
export function shiftFromForm(input: unknown): ShiftInput {
  const parsed = ShiftForm.safeParse(input);
  if (!parsed.success) throw new AdminError(firstIssue(parsed.error));
  const f = parsed.data;
  const lengths = f.segments.map((s) => {
    try {
      return Math.max(0, parseClock(s.end) - parseClock(s.start));
    } catch {
      return 0;
    }
  });
  const total = lengths.reduce((a, b) => a + b, 0) || 1;
  let used = 0;
  const segments = f.segments.map((s, i) => {
    const weight = i === f.segments.length - 1 ? 1 - used : lengths[i]! / total;
    used += weight;
    return { ...s, weight };
  });
  const shift: ShiftInput = { ...f, segments };
  try {
    compileShift(shift);
  } catch (error) {
    if (error instanceof ShiftValidationError) throw new AdminError(`Check the times: ${error.problems.join("; ").replace(/segment/g, "block")}.`);
    throw error;
  }
  return shift;
}

/** The parts of a shift that decide how past days were counted. */
function timing(s: ShiftInput) {
  return JSON.stringify({
    segments: s.segments.map(({ start, end, checkInFrom, checkInTo, checkOutFrom, checkOutTo }) => [start, end, checkInFrom, checkInTo, checkOutFrom, checkOutTo]),
    workdayValue: s.workdayValue,
    lateGraceMinutes: s.lateGraceMinutes,
    earlyGraceMinutes: s.earlyGraceMinutes,
    missingPunchCredit: s.missingPunchCredit,
  });
}

async function shiftUsedSince(tx: Tx, shiftId: string, onOrBefore: string) {
  const [row] = await tx
    .select({ id: shiftAssignments.id })
    .from(shiftAssignments)
    .where(and(eq(shiftAssignments.shiftId, shiftId), lte(shiftAssignments.dateFrom, onOrBefore)))
    .limit(1);
  return Boolean(row);
}

export async function createShift(actor: Actor, input: unknown) {
  requireEditor(actor);
  const definition = shiftFromForm(input);
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.insert(shifts).values({ code: definition.code, name: definition.name, definition }).returning();
      await tx.insert(auditLog).values({ actorId: actor.employeeId, action: "shift.create", entity: "shift", entityId: row!.id, after: definition });
      return row!;
    });
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    if (e.code === "23505" || e.cause?.code === "23505") throw new AdminError(`The shift code ${definition.code} is already used.`);
    throw error;
  }
}

/**
 * Change a shift. Renaming is always fine; changing times or grace is refused once the
 * shift has been worked, because it would silently re-count past days.
 */
export async function updateShift(actor: Actor, shiftId: string, input: unknown, today = todayLocal()) {
  requireEditor(actor);
  const definition = shiftFromForm(input);
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(shifts).where(eq(shifts.id, shiftId));
    if (!before) throw new AdminError("Shift not found.");
    if (definition.code !== before.code) throw new AdminError("The shift code cannot change. Make a new shift instead.");
    if (timing(definition) !== timing(before.definition) && (await shiftUsedSince(tx, shiftId, today)))
      throw new AdminError(
        "This shift has already been worked, so its times cannot change without re-counting past days. Make a copy with the new times and schedule it from the date it starts.",
      );
    const [row] = await tx.update(shifts).set({ name: definition.name, definition }).where(eq(shifts.id, shiftId)).returning();
    await tx.insert(auditLog).values({ actorId: actor.employeeId, action: "shift.update", entity: "shift", entityId: shiftId, before: before.definition, after: definition });
    return row!;
  });
}

/** Retire a shift so it cannot be scheduled again. Refused while a schedule still uses it in the future. */
export async function setShiftActive(actor: Actor, shiftId: string, active: boolean, today = todayLocal()) {
  requireEditor(actor);
  await db.transaction(async (tx) => {
    const [before] = await tx.select().from(shifts).where(eq(shifts.id, shiftId));
    if (!before) throw new AdminError("Shift not found.");
    if (!active) {
      const [future] = await tx
        .select({ title: shiftAssignments.title })
        .from(shiftAssignments)
        .where(and(eq(shiftAssignments.shiftId, shiftId), or(isNull(shiftAssignments.dateTo), gte(shiftAssignments.dateTo, today))))
        .limit(1);
      if (future) throw new AdminError(`The schedule "${future.title}" still uses this shift. End that schedule first.`);
    }
    await tx.update(shifts).set({ active }).where(eq(shifts.id, shiftId));
    await tx.insert(auditLog).values({ actorId: actor.employeeId, action: active ? "shift.activate" : "shift.retire", entity: "shift", entityId: shiftId });
  });
}

// ---------- schedules ----------

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use a date like 2027-01-04");

const ScheduleForm = z
  .object({
    title: z.string().trim().min(2, "name the schedule, e.g. Vietnam office week").max(80),
    /** "company", or "branch:<id>", "unit:<id>", "position:<id>", "employee:<id>". */
    appliesTo: z.string().min(1, "choose who the schedule is for"),
    dateFrom: isoDate,
    dateTo: z
      .string()
      .optional()
      .transform((v) => (v ? v : null))
      .pipe(isoDate.nullable()),
    weekdays: z.array(z.number().int().min(0).max(6)).min(1, "choose at least one weekday"),
    /** A shift id, or "off" for scheduled days off. */
    shift: z.string().min(1, "choose a shift or day off"),
  })
  .refine((s) => !s.dateTo || s.dateTo >= s.dateFrom, { message: "the end date must be on or after the start date" });

async function resolveTarget(tx: Tx, appliesTo: string): Promise<Target> {
  if (appliesTo === "company") return { kind: "company" };
  const [kind, id] = appliesTo.split(":") as [string, string | undefined];
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw new AdminError("Choose who the schedule is for.");
  const table = { branch: branches, unit: units, position: positions, employee: employees }[kind];
  if (!table) throw new AdminError("Choose who the schedule is for.");
  const [row] = await tx.select({ id: table.id }).from(table).where(eq(table.id, id));
  if (!row) throw new AdminError("That office, team, position or person no longer exists.");
  return { kind, id } as Target;
}

/** Which offices a target can reach, for the locked-month check (null = every office). */
async function branchesOf(tx: Tx, target: Target): Promise<string[] | null> {
  if (target.kind === "branch") return [target.id];
  if (target.kind === "employee") {
    const [e] = await tx.select({ branchId: employees.branchId }).from(employees).where(eq(employees.id, target.id));
    return e ? [e.branchId] : [];
  }
  return null; // company, unit and position can span offices
}

async function refuseLocked(tx: Tx, target: Target, from: string, to: string | null) {
  const offices = await branchesOf(tx, target);
  const locks = await tx.select().from(timesheetLocks).where(gte(timesheetLocks.month, from.slice(0, 7)));
  const hit = locks.find(
    (l) => (!to || l.month <= to.slice(0, 7)) && (offices === null || offices.includes(l.branchId)),
  );
  if (hit) throw new AdminError(`The timesheet for ${hit.month} is locked, so schedules in that month cannot change.`);
}

export interface SavedSchedule {
  id: string;
  /** Other schedules for the same people on the same days. The newest wins, but HR should know. */
  overlapsWith: string[];
}

export async function addSchedule(actor: Actor, input: unknown): Promise<SavedSchedule> {
  requireEditor(actor);
  const parsed = ScheduleForm.safeParse(input);
  if (!parsed.success) throw new AdminError(firstIssue(parsed.error));
  const s = parsed.data;
  return db.transaction(async (tx) => {
    const target = await resolveTarget(tx, s.appliesTo);
    let shiftId: string | null = null;
    if (s.shift !== "off") {
      const [shift] = await tx.select().from(shifts).where(eq(shifts.id, s.shift));
      if (!shift) throw new AdminError("Shift not found.");
      if (!shift.active) throw new AdminError("That shift is retired. Choose another one.");
      shiftId = shift.id;
    }
    await refuseLocked(tx, target, s.dateFrom, s.dateTo);
    const weekdays = [...new Set(s.weekdays)].sort();
    const [row] = await tx
      .insert(shiftAssignments)
      .values({ title: s.title, target, dateFrom: s.dateFrom, dateTo: s.dateTo, weekdays, shiftId, createdBy: actor.employeeId })
      .returning();
    await tx.insert(auditLog).values({ actorId: actor.employeeId, action: "schedule.add", entity: "shift_assignment", entityId: row!.id, after: row });

    const all = await tx.select().from(shiftAssignments);
    const overlapsWith = findSameLevelConflicts(all)
      .filter(([a, b]) => a === row!.id || b === row!.id)
      .map(([a, b]) => all.find((x) => x.id === (a === row!.id ? b : a))!.title);
    return { id: row!.id, overlapsWith };
  });
}

/**
 * Stop a schedule after a date. A schedule that has not started yet can be removed
 * outright; one that has started keeps its past days.
 */
export async function endSchedule(actor: Actor, scheduleId: string, lastDay: string, today = todayLocal()) {
  requireEditor(actor);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(lastDay)) throw new AdminError("Choose the last day of the schedule.");
  await db.transaction(async (tx) => {
    const [before] = await tx.select().from(shiftAssignments).where(eq(shiftAssignments.id, scheduleId));
    if (!before) throw new AdminError("Schedule not found.");
    if (lastDay < before.dateFrom) {
      if (before.dateFrom <= today) throw new AdminError("This schedule has started. Choose a last day on or after its start.");
      await refuseLocked(tx, before.target, before.dateFrom, before.dateTo);
      await tx.delete(shiftAssignments).where(eq(shiftAssignments.id, scheduleId));
      await tx.insert(auditLog).values({ actorId: actor.employeeId, action: "schedule.remove", entity: "shift_assignment", entityId: scheduleId, before });
      return;
    }
    if (before.dateTo && lastDay >= before.dateTo) throw new AdminError(`This schedule already ends on ${before.dateTo}.`);
    await refuseLocked(tx, before.target, addDays(lastDay, 1), before.dateTo);
    await tx.update(shiftAssignments).set({ dateTo: lastDay }).where(eq(shiftAssignments.id, scheduleId));
    await tx.insert(auditLog).values({
      actorId: actor.employeeId,
      action: "schedule.end",
      entity: "shift_assignment",
      entityId: scheduleId,
      before: { dateTo: before.dateTo },
      after: { dateTo: lastDay },
    });
  });
}

// ---------- preview ----------

export interface PreviewDay {
  date: string;
  shift: string | null;
  because: string | null;
  overridden: string[];
  /** A holiday on this date replaces the shift. */
  holiday: string | null;
}

/** What one person works on each of the next days, and which schedule decided it. */
export async function previewFor(employeeId: string, from: string, days: number): Promise<PreviewDay[]> {
  const [e] = await db.select().from(employees).where(eq(employees.id, employeeId));
  if (!e) return [];
  const scope = await scopeOf(e);
  const [assignmentRows, shiftRows, holidayRows] = await Promise.all([
    db.select().from(shiftAssignments),
    db.select().from(shifts),
    db.select().from(holidays),
  ]);
  const shiftName = new Map(shiftRows.map((s) => [s.id, s.name]));
  const title = new Map(assignmentRows.map((a) => [a.id, a.title]));
  return Array.from({ length: days }, (_, i) => {
    const date = addDays(from, i);
    const r = resolveDay(scope, date, assignmentRows);
    return {
      date,
      shift: r.shiftId ? (shiftName.get(r.shiftId) ?? "?") : null,
      because: r.assignmentId ? (title.get(r.assignmentId) ?? null) : null,
      overridden: r.overridden.map((id) => title.get(id) ?? id),
      holiday: holidayOn(scope, date, holidayRows)?.name ?? null,
    };
  });
}
