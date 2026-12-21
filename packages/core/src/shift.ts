import { formatClock, parseClock } from "./time.ts";

/**
 * One worked block of a shift, e.g. the morning half of an office day.
 * All times are clock strings relative to the shift's start date
 * ("HH:MM", or "HH:MM+1" for the next day), so night shifts are explicit.
 */
export interface ShiftSegmentInput {
  start: string;
  end: string;
  /** When a check-in for this segment is accepted. */
  checkInFrom: string;
  checkInTo: string;
  /** When a check-out for this segment is accepted. */
  checkOutFrom: string;
  checkOutTo: string;
  /** Share of the shift's workday value this segment is worth (all segments sum to 1). */
  weight: number;
}

export interface ShiftInput {
  code: string;
  name: string;
  segments: ShiftSegmentInput[];
  /** Workdays this shift is worth when fully attended (1 for a full day, 0.5 for a half day). */
  workdayValue: number;
  /** Minutes after the segment start before a check-in counts as late. */
  lateGraceMinutes: number;
  /** Minutes before the segment end before a check-out counts as early. */
  earlyGraceMinutes: number;
  /**
   * Share of a segment's value kept when only one of its two punches exists.
   * HappyTime uses 0 silently; here it is explicit and the day is flagged
   * MISSING_PUNCH so the employee can file a correction before the month closes.
   */
  missingPunchCredit: number;
}

export interface ShiftSegment {
  start: number;
  end: number;
  checkInFrom: number;
  checkInTo: number;
  checkOutFrom: number;
  checkOutTo: number;
  weight: number;
}

export interface Shift extends Omit<ShiftInput, "segments"> {
  segments: ShiftSegment[];
}

export class ShiftValidationError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid shift: ${problems.join("; ")}`);
    this.name = "ShiftValidationError";
  }
}

/**
 * Parse and validate a shift. Rejects the window overlaps that make a punch
 * ambiguous (in HappyTime a 12:30 punch could be both the morning check-out
 * and the afternoon check-in).
 */
export function compileShift(input: ShiftInput): Shift {
  const problems: string[] = [];
  const segments: ShiftSegment[] = [];

  input.segments.forEach((raw, index) => {
    const label = `segment ${index + 1}`;
    try {
      const seg: ShiftSegment = {
        start: parseClock(raw.start),
        end: parseClock(raw.end),
        checkInFrom: parseClock(raw.checkInFrom),
        checkInTo: parseClock(raw.checkInTo),
        checkOutFrom: parseClock(raw.checkOutFrom),
        checkOutTo: parseClock(raw.checkOutTo),
        weight: raw.weight,
      };
      if (seg.end <= seg.start) problems.push(`${label}: end must be after start (use +1 for the next day)`);
      if (seg.checkInFrom > seg.start || seg.checkInTo < seg.start)
        problems.push(`${label}: the check-in window must contain the start time`);
      if (seg.checkOutFrom > seg.end || seg.checkOutTo < seg.end)
        problems.push(`${label}: the check-out window must contain the end time`);
      if (seg.checkInTo >= seg.checkOutFrom)
        problems.push(`${label}: the check-in window must close before the check-out window opens`);
      if (!(seg.weight > 0)) problems.push(`${label}: weight must be above 0`);
      segments.push(seg);
    } catch (error) {
      problems.push(`${label}: ${(error as Error).message}`);
    }
  });

  if (input.segments.length === 0) problems.push("a shift needs at least one segment");
  if (segments.length === input.segments.length && segments.length > 0) {
    const total = segments.reduce((sum, s) => sum + s.weight, 0);
    if (Math.abs(total - 1) > 1e-9) problems.push(`segment weights must add up to 1 (they add up to ${total})`);
    for (let i = 1; i < segments.length; i++) {
      const prev = segments[i - 1]!;
      const next = segments[i]!;
      if (next.start < prev.end) problems.push(`segment ${i + 1} starts before segment ${i} ends`);
      if (next.checkInFrom <= prev.checkOutTo)
        problems.push(
          `segment ${i} check-out window (until ${formatClock(prev.checkOutTo)}) overlaps segment ${i + 1} check-in window (from ${formatClock(next.checkInFrom)})`,
        );
    }
  }
  if (!(input.workdayValue > 0)) problems.push("workday value must be above 0");
  if (input.lateGraceMinutes < 0 || input.earlyGraceMinutes < 0) problems.push("grace minutes cannot be negative");
  if (input.missingPunchCredit < 0 || input.missingPunchCredit > 1)
    problems.push("missing punch credit must be between 0 and 1");

  if (problems.length > 0) throw new ShiftValidationError(problems);
  return { ...input, segments };
}

/** Scheduled working minutes of a shift. */
export function scheduledMinutes(shift: Shift): number {
  return shift.segments.reduce((sum, s) => sum + (s.end - s.start), 0);
}
