import { compileShift, localMidnightUtc, parseClock, type ShiftInput } from "../src/index.ts";

export const TZ_HCM = "Asia/Ho_Chi_Minh";
export const TZ_KL = "Asia/Kuala_Lumpur";

/** Office day like the one seen in HappyTime, but with check windows that cannot overlap. */
export const officeInput: ShiftInput = {
  code: "OFFICE",
  name: "Office 08:00–17:00",
  workdayValue: 1,
  lateGraceMinutes: 15,
  earlyGraceMinutes: 15,
  missingPunchCredit: 0,
  segments: [
    { start: "08:00", end: "12:00", checkInFrom: "06:00", checkInTo: "10:00", checkOutFrom: "10:30", checkOutTo: "12:30", weight: 0.5 },
    { start: "13:00", end: "17:00", checkInFrom: "12:31", checkInTo: "15:00", checkOutFrom: "15:01", checkOutTo: "21:00", weight: 0.5 },
  ],
};
export const office = compileShift(officeInput);

export const nightShift = compileShift({
  code: "NIGHT",
  name: "Night 22:00–06:00",
  workdayValue: 1,
  lateGraceMinutes: 5,
  earlyGraceMinutes: 5,
  missingPunchCredit: 0,
  segments: [
    { start: "22:00", end: "06:00+1", checkInFrom: "20:00", checkInTo: "23:59", checkOutFrom: "03:00+1", checkOutTo: "09:00+1", weight: 1 },
  ],
});

/** A punch at local clock time on a date, e.g. at("2026-12-21", "08:05"). Accepts "+1". */
export function at(date: string, clock: string, tz = TZ_HCM): Date {
  return new Date(localMidnightUtc(date, tz).getTime() + parseClock(clock) * 60000);
}
