import type { Shift } from "./shift.ts";
import type { Holiday } from "./schedule.ts";
import { type LocalDate, minutesFromLocalMidnight, overlap } from "./time.ts";

/** How an approved absence affects pay. Mirrors the reason "pay modes" seen in HappyTime. */
export type PayMode = "paid" | "unpaid" | "social_insurance";

export type DayRequest =
  | {
      kind: "leave";
      id: string;
      reasonCode: string;
      payMode: PayMode;
      /** Segment indexes covered (0-based), or "all". Half-day leave = one segment. */
      segments: number[] | "all";
    }
  | { kind: "work_from_home"; id: string; segments: number[] | "all" }
  | { kind: "overtime"; id: string; approvedMinutes: number };

export interface NightWindow {
  /** Clock minutes the night period starts (22:00 → 1320). */
  start: number;
  /** Clock minutes it ends on the next day (06:00 → 360). */
  end: number;
}

/** Vietnam: 22:00–06:00 (Labor Code 2019, art. 106). Cambodia: 22:00–05:00. */
export const NIGHT_VN: NightWindow = { start: 22 * 60, end: 6 * 60 };
export const NIGHT_KH: NightWindow = { start: 22 * 60, end: 5 * 60 };

export interface DayInput {
  date: LocalDate;
  timeZone: string;
  /** The resolved shift, or null for a rest day. */
  shift: Shift | null;
  holiday: Holiday | null;
  /** Accepted punch instants (rejected punches never reach the timesheet). */
  punches: Date[];
  /** Approved requests that apply to this date. */
  requests: DayRequest[];
  night: NightWindow;
}

export type SegmentStatus = "present" | "missing_check_in" | "missing_check_out" | "absent" | "leave" | "remote";

export interface SegmentResult {
  index: number;
  status: SegmentStatus;
  checkIn: number | null;
  checkOut: number | null;
  lateMinutes: number;
  earlyMinutes: number;
  workedMinutes: number;
  /** Workdays earned by this segment. */
  credit: number;
  leave?: { reasonCode: string; payMode: PayMode };
}

export type DayType = "workday" | "rest_day" | "holiday";

export type DayStatus =
  | "present"
  | "late_or_early"
  | "missing_punch"
  | "absent"
  | "leave"
  | "partial_leave"
  | "remote"
  | "rest_day"
  | "holiday"
  /** A scheduled day that has not happened yet (or today before the first check-in). */
  | "upcoming";

export interface DayResult {
  date: LocalDate;
  dayType: DayType;
  status: DayStatus;
  /** Workdays earned (paid leave and paid holidays included). */
  workdays: number;
  /** Paid-leave and paid-holiday share of `workdays`, for payroll. */
  paidAbsenceWorkdays: number;
  unpaidLeaveWorkdays: number;
  socialInsuranceLeaveWorkdays: number;
  workedMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  /** Overtime actually paid: the smaller of the approved minutes and the punched minutes. */
  overtimeMinutes: number;
  /** Worked minutes (normal + OT) inside the night window. */
  nightMinutes: number;
  /** Things the employee or HR should look at before the month is locked. */
  flags: string[];
  segments: SegmentResult[];
}

function covers(segments: number[] | "all", index: number): boolean {
  return segments === "all" || segments.includes(index);
}

function nightMinutesIn(from: number, to: number, night: NightWindow): number {
  let total = 0;
  // Night periods that can touch a shift day: the one starting the evening before, today's, and tomorrow's.
  for (const dayOffset of [-1440, 0, 1440]) {
    const start = night.start + dayOffset;
    const end = night.end + 1440 + dayOffset;
    total += overlap(from, to, start, end);
  }
  return total;
}

/**
 * Compute one employee-day from the schedule, accepted punches and approved requests.
 * Pure and deterministic, so it is easy to test and to re-run when a request is approved late.
 */
export function computeDay(input: DayInput): DayResult {
  const { shift, holiday } = input;
  const minutes = input.punches
    .map((p) => minutesFromLocalMidnight(input.date, input.timeZone, p))
    .sort((a, b) => a - b);
  const leaves = input.requests.filter((r) => r.kind === "leave");
  const remote = input.requests.filter((r) => r.kind === "work_from_home");
  const approvedOt = input.requests
    .filter((r) => r.kind === "overtime")
    .reduce((sum, r) => sum + r.approvedMinutes, 0);

  const flags: string[] = [];
  const result: DayResult = {
    date: input.date,
    dayType: holiday ? "holiday" : shift ? "workday" : "rest_day",
    status: holiday ? "holiday" : "rest_day",
    workdays: 0,
    paidAbsenceWorkdays: 0,
    unpaidLeaveWorkdays: 0,
    socialInsuranceLeaveWorkdays: 0,
    workedMinutes: 0,
    lateMinutes: 0,
    earlyMinutes: 0,
    overtimeMinutes: 0,
    nightMinutes: 0,
    flags,
    segments: [],
  };

  // Holiday or rest day: no normal shift. Work only counts as approved overtime.
  if (holiday || !shift) {
    // Without a shift there are no windows, so only punches on this calendar day count.
    const sameDay = minutes.filter((m) => m >= 0 && m < 1440);
    minutes.length = 0;
    minutes.push(...sameDay);
    if (holiday?.paid && shift) {
      result.workdays = shift.workdayValue;
      result.paidAbsenceWorkdays = shift.workdayValue;
    }
    if (minutes.length >= 2) {
      const first = minutes[0]!;
      const last = minutes[minutes.length - 1]!;
      const ot = Math.min(last - first, approvedOt);
      result.overtimeMinutes = ot;
      result.workedMinutes = ot;
      result.nightMinutes = nightMinutesIn(first, first + ot, input.night);
      if (approvedOt === 0) flags.push("WORKED_WITHOUT_APPROVED_OT");
    } else if (minutes.length === 1) {
      flags.push("SINGLE_PUNCH_ON_DAY_OFF");
    }
    return result;
  }

  const used = new Set<number>();
  shift.segments.forEach((seg, index) => {
    const value = seg.weight * shift.workdayValue;
    const leave = leaves.find((l) => covers(l.segments, index));
    if (leave) {
      result.segments.push({
        index,
        status: "leave",
        checkIn: null,
        checkOut: null,
        lateMinutes: 0,
        earlyMinutes: 0,
        workedMinutes: 0,
        credit: leave.payMode === "paid" ? value : 0,
        leave: { reasonCode: leave.reasonCode, payMode: leave.payMode },
      });
      if (leave.payMode === "paid") result.paidAbsenceWorkdays += value;
      if (leave.payMode === "unpaid") result.unpaidLeaveWorkdays += value;
      if (leave.payMode === "social_insurance") result.socialInsuranceLeaveWorkdays += value;
      return;
    }
    if (remote.some((r) => covers(r.segments, index))) {
      result.segments.push({
        index,
        status: "remote",
        checkIn: null,
        checkOut: null,
        lateMinutes: 0,
        earlyMinutes: 0,
        workedMinutes: seg.end - seg.start,
        credit: value,
      });
      return;
    }

    const inIdx = minutes.findIndex((m, i) => !used.has(i) && m >= seg.checkInFrom && m <= seg.checkInTo);
    if (inIdx >= 0) used.add(inIdx);
    let outIdx = -1;
    for (let i = minutes.length - 1; i >= 0; i--) {
      const m = minutes[i]!;
      if (!used.has(i) && m >= seg.checkOutFrom && m <= seg.checkOutTo) {
        outIdx = i;
        break;
      }
    }
    // Approved overtime extends the last segment's check-out window, so a 23:00
    // check-out after approved OT is not mistaken for a forgotten one.
    if (outIdx < 0 && index === shift.segments.length - 1 && approvedOt > 0) {
      for (let i = minutes.length - 1; i >= 0; i--) {
        const m = minutes[i]!;
        if (!used.has(i) && m > seg.checkOutTo && m <= seg.end + approvedOt + 60) {
          outIdx = i;
          break;
        }
      }
    }
    if (outIdx >= 0) used.add(outIdx);
    const checkIn = inIdx >= 0 ? minutes[inIdx]! : null;
    const checkOut = outIdx >= 0 ? minutes[outIdx]! : null;

    let status: SegmentStatus;
    let credit = 0;
    let late = 0;
    let early = 0;
    let worked = 0;
    if (checkIn !== null && checkOut !== null) {
      status = "present";
      credit = value;
      late = checkIn - seg.start > shift.lateGraceMinutes ? checkIn - seg.start : 0;
      early = seg.end - checkOut > shift.earlyGraceMinutes ? seg.end - checkOut : 0;
      worked = Math.max(0, Math.min(checkOut, seg.end) - Math.max(checkIn, seg.start));
    } else if (checkIn !== null || checkOut !== null) {
      status = checkIn === null ? "missing_check_in" : "missing_check_out";
      credit = value * shift.missingPunchCredit;
      flags.push(`MISSING_PUNCH_SEGMENT_${index + 1}`);
    } else {
      status = "absent";
    }
    result.segments.push({
      index,
      status,
      checkIn,
      checkOut,
      lateMinutes: late,
      earlyMinutes: early,
      workedMinutes: worked,
      credit,
    });
  });

  for (const s of result.segments) {
    result.workdays += s.credit;
    result.workedMinutes += s.workedMinutes;
    result.lateMinutes += s.lateMinutes;
    result.earlyMinutes += s.earlyMinutes;
    if (s.status === "present") {
      const seg = shift.segments[s.index]!;
      result.nightMinutes += nightMinutesIn(Math.max(s.checkIn!, seg.start), Math.min(s.checkOut!, seg.end), input.night);
    }
  }

  // Overtime after the shift: only approved minutes, never more than the punches show.
  const lastSeg = shift.segments[shift.segments.length - 1]!;
  const lastResult = result.segments[result.segments.length - 1]!;
  const lastPunch = minutes[minutes.length - 1];
  if (lastPunch !== undefined && lastPunch > lastSeg.end && lastResult.status === "present") {
    const punchedAfter = lastPunch - lastSeg.end;
    const ot = Math.min(punchedAfter, approvedOt);
    result.overtimeMinutes = ot;
    result.nightMinutes += nightMinutesIn(lastSeg.end, lastSeg.end + ot, input.night);
    if (punchedAfter >= 30 && approvedOt === 0) flags.push("STAYED_LATE_WITHOUT_APPROVED_OT");
  } else if (approvedOt > 0) {
    flags.push("APPROVED_OT_NOT_WORKED");
  }

  const statuses = result.segments.map((s) => s.status);
  if (statuses.every((s) => s === "leave")) result.status = "leave";
  else if (statuses.every((s) => s === "remote")) result.status = "remote";
  else if (statuses.every((s) => s === "absent")) result.status = "absent";
  else if (statuses.some((s) => s === "missing_check_in" || s === "missing_check_out")) result.status = "missing_punch";
  else if (statuses.includes("absent")) result.status = "missing_punch";
  else if (statuses.includes("leave")) result.status = "partial_leave";
  else if (result.lateMinutes > 0 || result.earlyMinutes > 0) result.status = "late_or_early";
  else result.status = "present";

  if (statuses.includes("absent") && statuses.some((s) => s !== "absent")) flags.push("ABSENT_PART_OF_DAY");
  result.workdays = round(result.workdays);
  result.paidAbsenceWorkdays = round(result.paidAbsenceWorkdays);
  result.unpaidLeaveWorkdays = round(result.unpaidLeaveWorkdays);
  result.socialInsuranceLeaveWorkdays = round(result.socialInsuranceLeaveWorkdays);
  return result;
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export interface MonthSummary {
  workdays: number;
  standardWorkdays: number;
  workedMinutes: number;
  lateCount: number;
  lateMinutes: number;
  earlyMinutes: number;
  missingPunchDays: number;
  absentDays: number;
  overtime: { workday: number; restDay: number; holiday: number };
  nightMinutes: number;
  paidAbsenceWorkdays: number;
  unpaidLeaveWorkdays: number;
  socialInsuranceLeaveWorkdays: number;
}

/**
 * Roll a month of days up for payroll. The standard workday count comes from the
 * employee's own schedule (scheduled shifts, holidays included), not a fixed 25 for everyone.
 */
export function summarizeMonth(days: DayResult[], scheduledShiftValue: (d: DayResult) => number): MonthSummary {
  const sum: MonthSummary = {
    workdays: 0,
    standardWorkdays: 0,
    workedMinutes: 0,
    lateCount: 0,
    lateMinutes: 0,
    earlyMinutes: 0,
    missingPunchDays: 0,
    absentDays: 0,
    overtime: { workday: 0, restDay: 0, holiday: 0 },
    nightMinutes: 0,
    paidAbsenceWorkdays: 0,
    unpaidLeaveWorkdays: 0,
    socialInsuranceLeaveWorkdays: 0,
  };
  for (const d of days) {
    sum.workdays += d.workdays;
    sum.standardWorkdays += scheduledShiftValue(d);
    sum.workedMinutes += d.workedMinutes;
    if (d.lateMinutes > 0) sum.lateCount += 1;
    sum.lateMinutes += d.lateMinutes;
    sum.earlyMinutes += d.earlyMinutes;
    if (d.status === "missing_punch") sum.missingPunchDays += 1;
    if (d.status === "absent") sum.absentDays += 1;
    if (d.dayType === "workday") sum.overtime.workday += d.overtimeMinutes;
    if (d.dayType === "rest_day") sum.overtime.restDay += d.overtimeMinutes;
    if (d.dayType === "holiday") sum.overtime.holiday += d.overtimeMinutes;
    sum.nightMinutes += d.nightMinutes;
    sum.paidAbsenceWorkdays += d.paidAbsenceWorkdays;
    sum.unpaidLeaveWorkdays += d.unpaidLeaveWorkdays;
    sum.socialInsuranceLeaveWorkdays += d.socialInsuranceLeaveWorkdays;
  }
  sum.workdays = round(sum.workdays);
  sum.standardWorkdays = round(sum.standardWorkdays);
  return sum;
}
