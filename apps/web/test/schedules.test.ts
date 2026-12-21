/** Shifts and schedules as HR changes them, against a real PostgreSQL. */
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db/client";
import { branches, employees, legalEntities, shiftAssignments, shifts, timesheetLocks } from "@/db/schema";
import type { Actor } from "@/lib/admin";
import { addSchedule, createShift, endSchedule, previewFor, setShiftActive, shiftFromForm, updateShift } from "@/lib/schedules";

let hr: Actor;
let manager: Actor;
let branchId = "";
let otherBranchId = "";
let personId = "";
let officeId = "";

const block = (start: string, end: string, inFrom: string, inTo: string, outFrom: string, outTo: string) => ({
  start,
  end,
  checkInFrom: inFrom,
  checkInTo: inTo,
  checkOutFrom: outFrom,
  checkOutTo: outTo,
});
const office = {
  code: "office",
  name: "Office 08:00–17:00",
  workdayValue: 1,
  lateGraceMinutes: 15,
  earlyGraceMinutes: 15,
  missingPunchCredit: 0,
  segments: [block("08:00", "12:00", "06:00", "10:00", "10:30", "12:30"), block("13:00", "17:00", "12:31", "15:00", "15:01", "21:00")],
};
const MONFRI = [1, 2, 3, 4, 5];

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  await db.execute(
    sql`TRUNCATE sessions, user_accounts, punch_photos, punches, day_requests, device_bindings, shift_assignments, holidays, shifts, timesheet_locks, employees, positions, units, branches, legal_entities RESTART IDENTITY CASCADE`,
  );
  const [entity] = await db.insert(legalEntities).values({ name: "T", country: "VN", currency: "VND" }).returning();
  const policy = { geofences: [], wifiBssids: ["aa:bb:cc:dd:ee:ff"], locationRule: "any" as const, requireSelfie: false, minLiveness: 0.8, maxAccuracyMeters: 80 };
  const [b1] = await db.insert(branches).values({ legalEntityId: entity!.id, code: "HCM", name: "HCM", timeZone: "Asia/Ho_Chi_Minh", checkInPolicy: policy }).returning();
  const [b2] = await db.insert(branches).values({ legalEntityId: entity!.id, code: "PNH", name: "PNH", timeZone: "Asia/Phnom_Penh", checkInPolicy: policy }).returning();
  branchId = b1!.id;
  otherBranchId = b2!.id;
  const [h] = await db.insert(employees).values({ code: "HR", fullName: "HR", branchId, startDate: "2026-01-01", role: "hr" }).returning();
  const [m] = await db.insert(employees).values({ code: "MGR", fullName: "MGR", branchId, startDate: "2026-01-01", role: "manager" }).returning();
  const [p] = await db.insert(employees).values({ code: "P1", fullName: "Person", branchId, startDate: "2026-01-01" }).returning();
  hr = { employeeId: h!.id, role: "hr" };
  manager = { employeeId: m!.id, role: "manager" };
  personId = p!.id;
});

afterAll(async () => {
  await pool.end();
});

describe("shifts", () => {
  it("splits the day by block length and tidies the code", () => {
    const s = shiftFromForm({ ...office, segments: [block("08:00", "12:00", "06:00", "10:00", "10:30", "12:30"), block("13:00", "15:00", "12:31", "14:00", "14:01", "20:00")] });
    expect(s.code).toBe("OFFICE");
    expect(s.segments.map((x) => x.weight)).toEqual([4 / 6, 1 - 4 / 6]);
  });

  it("explains overlapping windows instead of saving an ambiguous shift", () => {
    expect(() =>
      shiftFromForm({ ...office, segments: [block("08:00", "12:00", "06:00", "10:00", "10:30", "13:30"), block("13:00", "17:00", "12:30", "15:00", "15:01", "21:00")] }),
    ).toThrow(/overlaps/);
    expect(() => shiftFromForm({ ...office, segments: [block("22:00", "06:00", "21:00", "23:00", "05:00", "08:00")] })).toThrow(/\+1/);
  });

  it("accepts a night shift written with +1", () => {
    const s = shiftFromForm({ ...office, code: "NIGHT", segments: [block("22:00", "06:00+1", "21:00", "23:00", "05:00+1", "08:00+1")] });
    expect(s.segments[0]!.weight).toBe(1);
  });

  it("creates shifts; managers cannot, and codes are unique", async () => {
    await expect(createShift(manager, office)).rejects.toThrow(/permission/);
    const row = await createShift(hr, office);
    officeId = row.id;
    await expect(createShift(hr, office)).rejects.toThrow(/already used/);
  });

  it("lets a used shift be renamed, but not re-timed", async () => {
    await addSchedule(hr, { title: "HCM week", appliesTo: `branch:${branchId}`, dateFrom: "2026-06-01", weekdays: MONFRI, shift: officeId });
    await updateShift(hr, officeId, { ...office, name: "Office day" }, "2026-12-21");
    expect((await db.select().from(shifts).where(eq(shifts.id, officeId)))[0]!.name).toBe("Office day");
    await expect(updateShift(hr, officeId, { ...office, lateGraceMinutes: 30 }, "2026-12-21")).rejects.toThrow(/already been worked/);
    // Before the first scheduled day it can still be re-timed.
    await updateShift(hr, officeId, { ...office, lateGraceMinutes: 10 }, "2026-05-01");
  });

  it("will not retire a shift that a running schedule still uses", async () => {
    await expect(setShiftActive(hr, officeId, false, "2026-12-21")).rejects.toThrow(/HCM week/);
  });
});

describe("schedules", () => {
  it("warns about another schedule for the same people on the same days", async () => {
    const saved = await addSchedule(hr, { title: "HCM new week", appliesTo: `branch:${branchId}`, dateFrom: "2027-01-04", weekdays: [1, 2], shift: officeId });
    expect(saved.overlapsWith).toEqual(["HCM week"]);
    const other = await addSchedule(hr, { title: "PNH week", appliesTo: `branch:${otherBranchId}`, dateFrom: "2027-01-04", weekdays: MONFRI, shift: officeId });
    expect(other.overlapsWith).toEqual([]);
  });

  it("refuses bad input and locked months", async () => {
    await expect(addSchedule(hr, { title: "Xx", appliesTo: "company", dateFrom: "2027-01-04", weekdays: [], shift: officeId })).rejects.toThrow(/weekday/);
    await expect(addSchedule(hr, { title: "Xx", appliesTo: "branch:nope", dateFrom: "2027-01-04", weekdays: [1], shift: officeId })).rejects.toThrow(/who/);
    await expect(
      addSchedule(hr, { title: "Xx", appliesTo: "company", dateFrom: "2027-01-10", dateTo: "2027-01-01", weekdays: [1], shift: "off" }),
    ).rejects.toThrow(/on or after/);
    await db.insert(timesheetLocks).values({ branchId: otherBranchId, month: "2026-11", lockedBy: hr.employeeId });
    // The lock is for another office, so this office's change is fine...
    await addSchedule(hr, { title: "HCM Nov fix", appliesTo: `employee:${personId}`, dateFrom: "2026-11-02", dateTo: "2026-11-02", weekdays: [1], shift: "off" });
    // ...but a company-wide schedule reaching into November is not.
    await expect(addSchedule(hr, { title: "All", appliesTo: "company", dateFrom: "2026-11-01", weekdays: [6], shift: "off" })).rejects.toThrow(/2026-11 is locked/);
  });

  it("shows who works what, and why, for one person", async () => {
    const days = await previewFor(personId, "2026-11-02", 2);
    expect(days[0]).toMatchObject({ date: "2026-11-02", shift: null, because: "HCM Nov fix", overridden: ["HCM week"], holiday: null });
    expect(days[1]).toMatchObject({ shift: "Office 08:00–17:00", because: "HCM week" });
  });

  it("ends a started schedule, and removes one that has not started", async () => {
    const [started] = await db.select().from(shiftAssignments).where(eq(shiftAssignments.title, "HCM week"));
    await expect(endSchedule(hr, started!.id, "2026-01-01", "2026-12-21")).rejects.toThrow(/has started/);
    await endSchedule(hr, started!.id, "2027-01-03", "2026-12-21");
    expect((await db.select().from(shiftAssignments).where(eq(shiftAssignments.id, started!.id)))[0]!.dateTo).toBe("2027-01-03");

    const [future] = await db.select().from(shiftAssignments).where(eq(shiftAssignments.title, "PNH week"));
    await endSchedule(hr, future!.id, "2027-01-01", "2026-12-21");
    expect(await db.select().from(shiftAssignments).where(eq(shiftAssignments.id, future!.id))).toHaveLength(0);
  });
});
