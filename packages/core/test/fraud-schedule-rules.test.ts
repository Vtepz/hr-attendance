import { describe, expect, it } from "vitest";
import {
  type BranchCheckInPolicy,
  canBindDevice,
  checkOvertime,
  evaluatePunch,
  findSameLevelConflicts,
  holidayOn,
  overtimeRulesFor,
  resolveDay,
  type EmployeeScope,
  type ShiftAssignment,
} from "../src/index.ts";

const HCM_OFFICE = { name: "HCM office", latitude: 10.7769, longitude: 106.7009, radiusMeters: 100 };
const policy: BranchCheckInPolicy = {
  geofences: [HCM_OFFICE],
  wifiBssids: ["aa:bb:cc:dd:ee:ff"],
  locationRule: "any",
  requireSelfie: true,
  minLiveness: 0.8,
  maxAccuracyMeters: 80,
};
const bindings = [
  { employeeId: "e1", deviceId: "phone-1", active: true },
  { employeeId: "e2", deviceId: "phone-2", active: true },
];
const now = new Date("2026-12-21T01:00:00Z");
const good = {
  employeeId: "e1",
  at: now,
  method: "mobile" as const,
  deviceId: "phone-1",
  latitude: 10.7772,
  longitude: 106.7011,
  accuracyMeters: 15,
  livenessScore: 0.95,
};

describe("evaluatePunch", () => {
  it("accepts a clean punch inside the office geofence", () => {
    const v = evaluatePunch(good, { policy, bindings });
    expect(v.decision).toBe("accept");
    expect(v.flags).toEqual([]);
    expect(v.matchedGeofence).toBe("HCM office");
  });

  it("rejects a punch from a phone registered to someone else (the shared-phone problem)", () => {
    const v = evaluatePunch({ ...good, employeeId: "e2" }, { policy, bindings });
    expect(v.decision).toBe("reject");
    expect(v.flags).toContain("DEVICE_BOUND_TO_OTHER_EMPLOYEE");
  });

  it("rejects mock GPS", () => {
    expect(evaluatePunch({ ...good, mockLocation: true }, { policy, bindings }).decision).toBe("reject");
  });

  it("sends a punch outside the geofence to review, but accepts it on office Wi-Fi", () => {
    const away = { ...good, latitude: 10.79, longitude: 106.72 };
    expect(evaluatePunch(away, { policy, bindings }).decision).toBe("review");
    expect(evaluatePunch({ ...away, wifiBssid: "AA:BB:CC:DD:EE:FF" }, { policy, bindings }).decision).toBe("accept");
  });

  it("requires both geofence and Wi-Fi when the branch says so", () => {
    const strict = { ...policy, locationRule: "all" as const };
    expect(evaluatePunch(good, { policy: strict, bindings }).flags).toContain("NOT_ON_OFFICE_WIFI");
  });

  it("catches impossible travel between punches", () => {
    const v = evaluatePunch(good, {
      policy,
      bindings,
      // Phnom Penh 30 minutes earlier: about 200 km away.
      previousPunch: { at: new Date(now.getTime() - 30 * 60000), latitude: 11.5564, longitude: 104.9282 },
    });
    expect(v.flags).toContain("IMPOSSIBLE_TRAVEL");
  });

  it("checks selfie liveness", () => {
    expect(evaluatePunch({ ...good, livenessScore: 0.3 }, { policy, bindings }).flags).toContain("LIVENESS_FAILED");
    const { livenessScore: _, ...noSelfie } = good;
    expect(evaluatePunch(noSelfie, { policy, bindings }).flags).toContain("SELFIE_MISSING");
    // A camera selfie without a liveness score is enough; HR sees the photo when a check-in is flagged.
    expect(evaluatePunch({ ...noSelfie, selfieTaken: true }, { policy, bindings }).flags).toEqual([]);
  });

  it("refuses manual punches without a named actor and a reason", () => {
    expect(evaluatePunch({ employeeId: "e1", at: now, method: "manual" }, { policy, bindings }).decision).toBe("reject");
    expect(
      evaluatePunch({ employeeId: "e1", at: now, method: "manual", actorId: "hr1", reason: "Phone broken" }, { policy, bindings })
        .decision,
    ).toBe("accept");
  });

  it("refuses to bind a phone that already belongs to another employee", () => {
    expect(canBindDevice(bindings, "e3", "phone-1").ok).toBe(false);
    expect(canBindDevice(bindings, "e1", "phone-1").ok).toBe(true);
  });
});

describe("resolveDay", () => {
  const emp: EmployeeScope = { id: "e1", positionId: "p-sales", unitPath: ["u-sales", "u-company"], branchId: "kh" };
  const mk = (id: string, target: ShiftAssignment["target"], shiftId: string | null, created = "2026-12-01"): ShiftAssignment => ({
    id,
    target,
    dateFrom: "2026-12-01",
    dateTo: "2026-12-31",
    weekdays: [1, 2, 3, 4, 5, 6],
    shiftId,
    createdAt: new Date(created),
  });

  it("lets the most specific rule win and reports the ones it overrode", () => {
    const r = resolveDay(emp, "2026-12-21", [
      mk("company", { kind: "company" }, "OFFICE"),
      mk("branch", { kind: "branch", id: "kh" }, "KH_OFFICE"),
      mk("unit", { kind: "unit", id: "u-sales" }, "SALES"),
    ]);
    expect(r.shiftId).toBe("SALES");
    expect(r.overridden).toEqual(["branch", "company"]);
  });

  it("prefers the nearer unit over a parent unit, and the newer rule at the same level", () => {
    expect(
      resolveDay(emp, "2026-12-21", [
        mk("parent", { kind: "unit", id: "u-company" }, "A"),
        mk("child", { kind: "unit", id: "u-sales" }, "B"),
      ]).shiftId,
    ).toBe("B");
    expect(
      resolveDay(emp, "2026-12-21", [
        mk("old", { kind: "branch", id: "kh" }, "A", "2026-11-01"),
        mk("new", { kind: "branch", id: "kh" }, "B", "2026-12-01"),
      ]).shiftId,
    ).toBe("B");
  });

  it("returns a rest day when nothing matches (Sunday)", () => {
    expect(resolveDay(emp, "2026-12-27", [mk("company", { kind: "company" }, "OFFICE")]).shiftId).toBeNull();
  });

  it("reports same-level overlaps so admins fix them when saving", () => {
    expect(
      findSameLevelConflicts([
        mk("a", { kind: "branch", id: "kh" }, "A"),
        mk("b", { kind: "branch", id: "kh" }, "B"),
        mk("c", { kind: "branch", id: "vn" }, "C"),
      ]),
    ).toEqual([["a", "b"]]);
  });

  it("gives branch holidays to every employee of the branch, including new hires", () => {
    const holidays = [
      { id: "h1", name: "King's Coronation Day", dateFrom: "2026-10-29", dateTo: "2026-10-29", target: { kind: "branch" as const, id: "kh" }, paid: true },
    ];
    const newHire = { ...emp, id: "e99" };
    expect(holidayOn(newHire, "2026-10-29", holidays)?.name).toBe("King's Coronation Day");
    expect(holidayOn({ ...emp, branchId: "vn" }, "2026-10-29", holidays)).toBeNull();
  });
});

describe("checkOvertime", () => {
  const vn = overtimeRulesFor("VN", "2026-12-21")!;
  it("allows overtime within the Vietnamese caps and shows what is left", () => {
    const r = checkOvertime({ rules: vn, normalHoursThatDay: 8, requestedHours: 2, monthHoursSoFar: 10, yearHoursSoFar: 100, extendedSector: false, workingDaysNotice: 0 });
    expect(r.allowed).toBe(true);
    expect(r.remaining).toEqual({ month: 28, year: 98 });
  });

  it("blocks overtime past 40 h a month, 12 h a day or 200 h a year", () => {
    const r = checkOvertime({ rules: vn, normalHoursThatDay: 8, requestedHours: 5, monthHoursSoFar: 38, yearHoursSoFar: 198, extendedSector: false, workingDaysNotice: 0 });
    expect(r.allowed).toBe(false);
    expect(r.problems).toHaveLength(3);
  });

  it("uses the 300 h cap for permitted sectors", () => {
    const r = checkOvertime({ rules: vn, normalHoursThatDay: 8, requestedHours: 2, monthHoursSoFar: 0, yearHoursSoFar: 250, extendedSector: true, workingDaysNotice: 0 });
    expect(r.allowed).toBe(true);
  });

  it("enforces Cambodia's 3-working-day filing notice", () => {
    const kh = overtimeRulesFor("KH", "2026-12-21")!;
    const r = checkOvertime({ rules: kh, normalHoursThatDay: 8, requestedHours: 2, monthHoursSoFar: 0, yearHoursSoFar: 0, extendedSector: false, workingDaysNotice: 1 });
    expect(r.allowed).toBe(false);
    expect(r.problems[0]).toContain("3 working days");
  });
});
