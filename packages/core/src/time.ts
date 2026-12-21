/**
 * Time helpers. Every instant is stored in UTC; every rule (shift windows,
 * night hours, which day a punch belongs to) is evaluated in the branch's
 * IANA time zone. No external date library is needed: Intl gives offsets.
 */

/** A calendar date in a branch's local time, "YYYY-MM-DD". */
export type LocalDate = string;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseLocalDate(date: LocalDate): { y: number; m: number; d: number } {
  const match = DATE_RE.exec(date);
  if (!match) throw new Error(`Invalid date "${date}", expected YYYY-MM-DD`);
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

/** Offset of `timeZone` from UTC at `instant`, in minutes (UTC+7 → 420). */
export function tzOffsetMinutes(timeZone: string, instant: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60000);
}

/** The UTC instant of local midnight that starts `date` in `timeZone`. */
export function localMidnightUtc(date: LocalDate, timeZone: string): Date {
  const { y, m, d } = parseLocalDate(date);
  const naive = Date.UTC(y, m - 1, d);
  // Two passes settle the offset even on a daylight-saving change day.
  let guess = naive - tzOffsetMinutes(timeZone, new Date(naive)) * 60000;
  guess = naive - tzOffsetMinutes(timeZone, new Date(guess)) * 60000;
  return new Date(guess);
}

/** Minutes from local midnight of `date` to `instant` (can be negative or > 1440). */
export function minutesFromLocalMidnight(date: LocalDate, timeZone: string, instant: Date): number {
  return Math.floor((instant.getTime() - localMidnightUtc(date, timeZone).getTime()) / 60000);
}

/** The local calendar date of `instant` in `timeZone`. */
export function toLocalDate(instant: Date, timeZone: string): LocalDate {
  const shifted = new Date(instant.getTime() + tzOffsetMinutes(timeZone, instant) * 60000);
  return shifted.toISOString().slice(0, 10);
}

export function addDays(date: LocalDate, days: number): LocalDate {
  const { y, m, d } = parseLocalDate(date);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday. */
export function weekday(date: LocalDate): number {
  const { y, m, d } = parseLocalDate(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Every date from `from` to `to`, both included. */
export function eachDate(from: LocalDate, to: LocalDate): LocalDate[] {
  const out: LocalDate[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) out.push(day);
  return out;
}

/**
 * Parse a clock time into minutes from the shift date's midnight.
 * "08:30" → 510, "06:00+1" → 1800 (06:00 on the next day, for night shifts).
 */
export function parseClock(value: string): number {
  const match = /^(\d{1,2}):(\d{2})(\+1)?$/.exec(value.trim());
  if (!match) throw new Error(`Invalid time "${value}", expected HH:MM or HH:MM+1`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) throw new Error(`Invalid time "${value}"`);
  return hours * 60 + minutes + (match[3] ? 1440 : 0);
}

export function formatClock(minutes: number): string {
  const day = Math.floor(minutes / 1440);
  const inDay = ((minutes % 1440) + 1440) % 1440;
  const hh = String(Math.floor(inDay / 60)).padStart(2, "0");
  const mm = String(inDay % 60).padStart(2, "0");
  return `${hh}:${mm}${day >= 1 ? "+1" : ""}`;
}

/** Length of the overlap between [a1, a2) and [b1, b2). */
export function overlap(a1: number, a2: number, b1: number, b2: number): number {
  return Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
}
