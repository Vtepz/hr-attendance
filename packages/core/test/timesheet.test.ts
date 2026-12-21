import { describe, expect, it } from "vitest";
import { computeDay, type DayInput, NIGHT_VN, summarizeMonth } from "../src/index.ts";
import { at, nightShift, office, TZ_HCM } from "./fixtures.ts";

const D = "2026-12-21";
const base: DayInput = { date: D, timeZone: TZ_HCM, shift: office, holiday: null, punches: [], requests: [], night: NIGHT_VN };

describe("computeDay", () => {
  it("counts a full on-time day", () => {
    const r = computeDay({ ...base, punches: [at(D, "07:55"), at(D, "12:01"), at(D, "12:58"), at(D, "17:05")] });
    expect(r.status).toBe("present");
    expect(r.workdays).toBe(1);
    expect(r.workedMinutes).toBe(480);
    expect(r.lateMinutes).toBe(0);
    expect(r.flags).toEqual([]);
  });

  it("does not mark late inside the grace period, and counts all minutes once past it", () => {
    const inGrace = computeDay({ ...base, punches: [at(D, "08:10"), at(D, "12:00"), at(D, "13:00"), at(D, "17:00")] });
    expect(inGrace.lateMinutes).toBe(0);
    const late = computeDay({ ...base, punches: [at(D, "08:20"), at(D, "12:00"), at(D, "13:00"), at(D, "16:40")] });
    expect(late.status).toBe("late_or_early");
    expect(late.lateMinutes).toBe(20);
    expect(late.earlyMinutes).toBe(20);
    expect(late.workdays).toBe(1);
  });

  it("flags a missing punch instead of silently showing the day as present", () => {
    const r = computeDay({ ...base, punches: [at(D, "07:58"), at(D, "12:02"), at(D, "13:00")] });
    expect(r.status).toBe("missing_punch");
    expect(r.workdays).toBe(0.5);
    expect(r.segments[1]!.status).toBe("missing_check_out");
    expect(r.flags).toContain("MISSING_PUNCH_SEGMENT_2");
  });

  it("marks a day with no punches as absent", () => {
    const r = computeDay(base);
    expect(r.status).toBe("absent");
    expect(r.workdays).toBe(0);
  });

  it("pays half-day paid leave and keeps the worked half", () => {
    const r = computeDay({
      ...base,
      punches: [at(D, "12:45"), at(D, "17:00")],
      requests: [{ kind: "leave", id: "L1", reasonCode: "ANNUAL", payMode: "paid", segments: [0] }],
    });
    expect(r.status).toBe("partial_leave");
    expect(r.workdays).toBe(1);
    expect(r.paidAbsenceWorkdays).toBe(0.5);
  });

  it("does not pay unpaid leave or social-insurance leave", () => {
    const unpaid = computeDay({
      ...base,
      requests: [{ kind: "leave", id: "L2", reasonCode: "UNPAID", payMode: "unpaid", segments: "all" }],
    });
    expect(unpaid.status).toBe("leave");
    expect(unpaid.workdays).toBe(0);
    expect(unpaid.unpaidLeaveWorkdays).toBe(1);
    const sick = computeDay({
      ...base,
      punches: [at(D, "08:00"), at(D, "17:00")],
      requests: [{ kind: "leave", id: "L3", reasonCode: "SICK", payMode: "social_insurance", segments: "all" }],
    });
    expect(sick.workdays).toBe(0);
    expect(sick.socialInsuranceLeaveWorkdays).toBe(1);
  });

  it("pays only approved overtime, capped by the punches", () => {
    const punches = [at(D, "08:00"), at(D, "12:00"), at(D, "13:00"), at(D, "19:30")];
    const noApproval = computeDay({ ...base, punches });
    expect(noApproval.overtimeMinutes).toBe(0);
    expect(noApproval.flags).toContain("STAYED_LATE_WITHOUT_APPROVED_OT");
    const approved = computeDay({ ...base, punches, requests: [{ kind: "overtime", id: "O1", approvedMinutes: 120 }] });
    expect(approved.overtimeMinutes).toBe(120);
    const moreThanWorked = computeDay({ ...base, punches, requests: [{ kind: "overtime", id: "O2", approvedMinutes: 240 }] });
    expect(moreThanWorked.overtimeMinutes).toBe(150);
  });

  it("counts night minutes for overtime that runs past 22:00", () => {
    const r = computeDay({
      ...base,
      punches: [at(D, "08:00"), at(D, "12:00"), at(D, "13:00"), at(D, "23:00")],
      requests: [{ kind: "overtime", id: "O3", approvedMinutes: 360 }],
    });
    expect(r.overtimeMinutes).toBe(360);
    expect(r.nightMinutes).toBe(60);
  });

  it("handles a night shift that ends the next morning", () => {
    const r = computeDay({ ...base, shift: nightShift, punches: [at(D, "21:50"), at(D, "06:02+1")] });
    expect(r.status).toBe("present");
    expect(r.workdays).toBe(1);
    expect(r.workedMinutes).toBe(480);
    expect(r.nightMinutes).toBe(480);
  });

  it("pays a holiday and treats work on it as holiday overtime only when approved", () => {
    const holiday = { id: "H1", name: "Christmas", dateFrom: D, dateTo: D, target: { kind: "branch" as const, id: "vn" }, paid: true };
    const off = computeDay({ ...base, holiday });
    expect(off.dayType).toBe("holiday");
    expect(off.workdays).toBe(1);
    const worked = computeDay({
      ...base,
      holiday,
      punches: [at(D, "09:00"), at(D, "13:00")],
      requests: [{ kind: "overtime", id: "O4", approvedMinutes: 300 }],
    });
    expect(worked.overtimeMinutes).toBe(240);
  });

  it("flags work on a rest day without approval", () => {
    const r = computeDay({ ...base, shift: null, punches: [at(D, "09:00"), at(D, "11:00")] });
    expect(r.dayType).toBe("rest_day");
    expect(r.overtimeMinutes).toBe(0);
    expect(r.flags).toContain("WORKED_WITHOUT_APPROVED_OT");
  });

  it("ignores next-morning punches on a rest day", () => {
    const r = computeDay({ ...base, shift: null, punches: [at(D, "09:00"), at(D, "08:00+1")] });
    expect(r.flags).toEqual(["SINGLE_PUNCH_ON_DAY_OFF"]);
  });

  it("never lets one punch count as both a check-in and a check-out", () => {
    const r = computeDay({ ...base, punches: [at(D, "10:45")] });
    const used = r.segments.filter((s) => s.checkIn !== null || s.checkOut !== null);
    expect(used).toHaveLength(1);
  });
});

describe("summarizeMonth", () => {
  it("rolls days up, with standard workdays taken from the schedule", () => {
    const days = [
      computeDay({ ...base, date: "2026-12-21", punches: [at("2026-12-21", "08:00"), at("2026-12-21", "12:00"), at("2026-12-21", "13:00"), at("2026-12-21", "17:00")] }),
      computeDay({ ...base, date: "2026-12-22", punches: [at("2026-12-22", "08:30"), at("2026-12-22", "12:00"), at("2026-12-22", "13:00"), at("2026-12-22", "17:00")] }),
      computeDay({ ...base, date: "2026-12-23" }),
      computeDay({ ...base, date: "2026-12-27", shift: null }),
    ];
    const sum = summarizeMonth(days, (d) => (d.dayType === "rest_day" ? 0 : 1));
    expect(sum.workdays).toBe(2);
    expect(sum.standardWorkdays).toBe(3);
    expect(sum.lateCount).toBe(1);
    expect(sum.absentDays).toBe(1);
  });
});
