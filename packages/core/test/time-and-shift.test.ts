import { describe, expect, it } from "vitest";
import {
  compileShift,
  eachDate,
  localMidnightUtc,
  minutesFromLocalMidnight,
  parseClock,
  ShiftValidationError,
  toLocalDate,
  weekday,
} from "../src/index.ts";
import { officeInput, TZ_HCM, TZ_KL } from "./fixtures.ts";

describe("time helpers", () => {
  it("finds local midnight in UTC for Vietnam (UTC+7) and Malaysia (UTC+8)", () => {
    expect(localMidnightUtc("2026-12-21", TZ_HCM).toISOString()).toBe("2026-12-20T17:00:00.000Z");
    expect(localMidnightUtc("2026-12-21", TZ_KL).toISOString()).toBe("2026-12-20T16:00:00.000Z");
  });

  it("gives the same instant different local dates and clock minutes per branch", () => {
    const instant = new Date("2026-12-20T16:30:00Z");
    expect(toLocalDate(instant, TZ_KL)).toBe("2026-12-21");
    expect(toLocalDate(instant, TZ_HCM)).toBe("2026-12-20");
    expect(minutesFromLocalMidnight("2026-12-21", TZ_KL, instant)).toBe(30);
  });

  it("handles a daylight-saving zone", () => {
    // Europe/Berlin moves to summer time on 2026-03-29.
    expect(localMidnightUtc("2026-03-29", "Europe/Berlin").toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(localMidnightUtc("2026-03-30", "Europe/Berlin").toISOString()).toBe("2026-03-29T22:00:00.000Z");
  });

  it("parses next-day clock times", () => {
    expect(parseClock("08:30")).toBe(510);
    expect(parseClock("06:00+1")).toBe(1800);
    expect(() => parseClock("25:00")).toThrow();
  });

  it("lists dates and weekdays", () => {
    expect(eachDate("2026-12-30", "2027-01-02")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(weekday("2026-12-21")).toBe(1);
  });
});

describe("compileShift", () => {
  it("accepts a valid office shift", () => {
    const shift = compileShift(officeInput);
    expect(shift.segments).toHaveLength(2);
    expect(shift.segments[0]!.start).toBe(480);
  });

  it("rejects the overlapping windows HappyTime allows (morning check-out until 12:59, afternoon check-in from 12:00)", () => {
    const bad = structuredClone(officeInput);
    bad.segments[0]!.checkOutTo = "12:59";
    bad.segments[1]!.checkInFrom = "12:00";
    expect(() => compileShift(bad)).toThrow(ShiftValidationError);
    try {
      compileShift(bad);
    } catch (error) {
      expect((error as ShiftValidationError).problems.join(" ")).toContain("overlaps");
    }
  });

  it("requires weights that add up to 1 and windows around start and end", () => {
    const bad = structuredClone(officeInput);
    bad.segments[0]!.weight = 0.7;
    bad.segments[1]!.checkInFrom = "13:30";
    const problems = (() => {
      try {
        compileShift(bad);
        return [];
      } catch (error) {
        return (error as ShiftValidationError).problems;
      }
    })();
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining("weights must add up to 1"),
        expect.stringContaining("check-in window must contain the start time"),
      ]),
    );
  });

  it("requires +1 for a shift that ends the next day", () => {
    expect(() =>
      compileShift({
        ...officeInput,
        segments: [
          { start: "22:00", end: "06:00", checkInFrom: "21:00", checkInTo: "23:00", checkOutFrom: "05:00", checkOutTo: "08:00", weight: 1 },
        ],
      }),
    ).toThrow(/end must be after start/);
  });
});
