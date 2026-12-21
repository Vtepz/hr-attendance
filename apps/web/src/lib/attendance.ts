import {
  compileShift,
  computeDay,
  type DayRequest,
  type DayResult,
  eachDate,
  type EmployeeScope,
  evaluatePunch,
  holidayOn,
  localMidnightUtc,
  NIGHT_KH,
  NIGHT_VN,
  type PunchAttempt,
  type PunchVerdict,
  resolveDay,
  type Shift,
  summarizeMonth,
  addDays,
  toLocalDate,
} from "@hr/core";
import { and, desc, eq, gte, inArray, isNotNull, lt, or } from "drizzle-orm";
import { db } from "@/db/client";
import {
  auditLog,
  branches,
  dayRequests,
  deviceBindings,
  employees,
  holidays,
  legalEntities,
  punchPhotos,
  punches,
  shiftAssignments,
  shifts,
  units,
} from "@/db/schema";

type EmployeeRow = typeof employees.$inferSelect;

/** Unit ids from the employee's unit up to the root, nearest first. */
async function unitPath(unitId: string | null): Promise<string[]> {
  if (!unitId) return [];
  const all = await db.select({ id: units.id, parentId: units.parentId }).from(units);
  const parent = new Map(all.map((u) => [u.id, u.parentId]));
  const path: string[] = [];
  for (let current: string | null | undefined = unitId; current && !path.includes(current); current = parent.get(current))
    path.push(current);
  return path;
}

export async function scopeOf(employee: EmployeeRow): Promise<EmployeeScope> {
  return {
    id: employee.id,
    positionId: employee.positionId,
    unitPath: await unitPath(employee.unitId),
    branchId: employee.branchId,
  };
}

/** Evaluate and store one punch. Rejected punches are stored too, so HR can see attempts. */
export async function recordPunch(
  employee: EmployeeRow,
  attempt: Omit<PunchAttempt, "employeeId">,
  ip: string | null,
  selfie?: Buffer,
): Promise<{ id: string; verdict: PunchVerdict }> {
  const [branch] = await db.select().from(branches).where(eq(branches.id, employee.branchId));
  if (!branch) throw new Error("Employee has no branch");
  const bindings = await db
    .select({ employeeId: deviceBindings.employeeId, deviceId: deviceBindings.deviceId, active: deviceBindings.active })
    .from(deviceBindings)
    .where(eq(deviceBindings.active, true));
  const [previous] = await db
    .select({ at: punches.at, latitude: punches.latitude, longitude: punches.longitude })
    .from(punches)
    .where(
      and(
        eq(punches.employeeId, employee.id),
        eq(punches.decision, "accept"),
        isNotNull(punches.latitude),
        lt(punches.at, attempt.at),
      ),
    )
    .orderBy(desc(punches.at))
    .limit(1);

  const verdict = evaluatePunch(
    { ...attempt, employeeId: employee.id },
    {
      policy: branch.checkInPolicy,
      bindings,
      previousPunch:
        previous && previous.latitude !== null && previous.longitude !== null
          ? { at: previous.at, latitude: previous.latitude, longitude: previous.longitude }
          : undefined,
    },
  );

  const row = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(punches)
      .values({
        employeeId: employee.id,
        at: attempt.at,
        method: attempt.method,
        deviceId: attempt.deviceId,
        latitude: attempt.latitude,
        longitude: attempt.longitude,
        accuracyMeters: attempt.accuracyMeters,
        wifiBssid: attempt.wifiBssid?.toLowerCase(),
        livenessScore: attempt.livenessScore,
        mockLocation: attempt.mockLocation ?? false,
        ip,
        decision: verdict.decision,
        fraudScore: verdict.score,
        fraudFlags: verdict.flags,
        matchedGeofence: verdict.matchedGeofence,
        distanceMeters: verdict.distanceMeters,
        review: verdict.decision === "review" ? "pending" : null,
        actorId: attempt.actorId,
        reason: attempt.reason,
      })
      .returning({ id: punches.id });
    if (selfie) await tx.insert(punchPhotos).values({ punchId: inserted!.id, jpeg: selfie });
    return inserted!;
  });
  return { id: row.id, verdict };
}

/** HR marks a punch under review as valid (counts) or a violation (never counts). */
export async function reviewPunch(punchId: string, reviewerId: string, outcome: "valid" | "violation", reason: string) {
  await db.transaction(async (tx) => {
    const [before] = await tx.select().from(punches).where(eq(punches.id, punchId));
    if (!before) throw new Error("Punch not found");
    await tx.update(punches).set({ review: outcome, reviewedBy: reviewerId }).where(eq(punches.id, punchId));
    await tx.insert(auditLog).values({
      actorId: reviewerId,
      action: `punch.review.${outcome}`,
      entity: "punch",
      entityId: punchId,
      before: { review: before.review },
      after: { review: outcome },
      reason,
    });
  });
}

export interface EmployeeMonth {
  employee: EmployeeRow;
  timeZone: string;
  days: Array<DayResult & { shiftCode: string | null }>;
  summary: ReturnType<typeof summarizeMonth>;
}

/** Compute an employee's timesheet for a month ("YYYY-MM") from the stored data. */
export async function employeeMonth(employee: EmployeeRow, month: string): Promise<EmployeeMonth> {
  const [branch] = await db
    .select({ timeZone: branches.timeZone, country: legalEntities.country })
    .from(branches)
    .innerJoin(legalEntities, eq(branches.legalEntityId, legalEntities.id))
    .where(eq(branches.id, employee.branchId));
  if (!branch) throw new Error("Employee has no branch");

  const first = `${month}-01`;
  const nextMonth = addDays(`${month}-28`, 4).slice(0, 7) + "-01";
  const last = addDays(nextMonth, -1);
  const dates = eachDate(first, last).filter(
    (d) => d >= employee.startDate && (!employee.endDate || d <= employee.endDate),
  );

  const scope = await scopeOf(employee);
  const [assignmentRows, shiftRows, holidayRows, punchRows, requestRows] = await Promise.all([
    db.select().from(shiftAssignments),
    db.select().from(shifts),
    db.select().from(holidays),
    db
      .select({ at: punches.at })
      .from(punches)
      .where(
        and(
          eq(punches.employeeId, employee.id),
          // A night shift's check-out falls on the next day, so read one day past the month.
          gte(punches.at, localMidnightUtc(first, branch.timeZone)),
          lt(punches.at, localMidnightUtc(addDays(nextMonth, 1), branch.timeZone)),
          or(eq(punches.decision, "accept"), and(eq(punches.decision, "review"), eq(punches.review, "valid"))),
        ),
      ),
    db
      .select()
      .from(dayRequests)
      .where(and(eq(dayRequests.employeeId, employee.id), eq(dayRequests.status, "approved"), inArray(dayRequests.date, dates.length ? dates : [first]))),
  ]);

  const compiled = new Map<string, Shift & { id: string }>();
  for (const s of shiftRows) compiled.set(s.id, { ...compileShift(s.definition), id: s.id });
  const assignments = assignmentRows.map((a) => ({ ...a, shiftId: a.shiftId }));
  const holidayList = holidayRows.map((h) => ({ ...h }));
  const today = toLocalDate(new Date(), branch.timeZone);
  const night = branch.country === "KH" ? NIGHT_KH : NIGHT_VN;

  // A punch belongs to the shift whose windows contain it; give each day the punches from its own
  // midnight to the next day's noon, and let the engine's windows pick the right ones.
  const days = dates.map((date) => {
    const resolved = resolveDay(scope, date, assignments);
    const shift = resolved.shiftId ? (compiled.get(resolved.shiftId) ?? null) : null;
    const from = localMidnightUtc(date, branch.timeZone).getTime() - 4 * 3600_000;
    const to = localMidnightUtc(addDays(date, 1), branch.timeZone).getTime() + 12 * 3600_000;
    const dayPunches = punchRows.map((p) => p.at).filter((t) => t.getTime() >= from && t.getTime() < to);
    const requests: DayRequest[] = requestRows.filter((r) => r.date === date).map((r) => r.detail);
    const result = computeDay({
      date,
      timeZone: branch.timeZone,
      shift,
      holiday: holidayOn(scope, date, holidayList),
      punches: dayPunches,
      requests,
      night,
    });
    // Days that have not happened yet are never "absent" (HappyTime counted them, which made its absence alerts noisy).
    // Approved leave or work from home ahead is shown as planned, so people can see it coming.
    const planned = result.status === "leave" || result.status === "partial_leave" || result.status === "remote";
    const notYet = date > today || (date === today && result.status === "absent");
    if (notYet && result.dayType === "workday" && !planned)
      return { ...result, status: "upcoming" as const, workdays: 0, flags: [], shiftCode: shift?.code ?? null };
    return { ...result, shiftCode: shift?.code ?? null };
  });

  const summary = summarizeMonth(days, (d) => {
    const shiftCode = (d as (typeof days)[number]).shiftCode;
    if (d.dayType === "rest_day") return 0;
    const shift = [...compiled.values()].find((s) => s.code === shiftCode);
    return shift?.workdayValue ?? 0;
  });
  return { employee, timeZone: branch.timeZone, days, summary };
}
