/** Requests and approvals against a real PostgreSQL. */
import { compileShift } from "@hr/core";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db/client";
import { branches, dayRequests, employees, holidays, legalEntities, punches, requests, shiftAssignments, shifts, timesheetLocks } from "@/db/schema";
import type { Actor } from "@/lib/admin";
import { employeeMonth } from "@/lib/attendance";
import { cancelRequest, decideRequest, revokeRequest, sendRequest, workingDaysBetween } from "@/lib/requests";

const ids: Record<string, string> = {};
const as = (code: string, role = "employee"): Actor => ({ employeeId: ids[code]!, role });
// Monday 2027-03-01 at 10:00 in Ho Chi Minh City.
const NOW = new Date("2027-03-01T03:00:00Z");

const office = {
  code: "OFFICE",
  name: "Office",
  workdayValue: 1,
  lateGraceMinutes: 15,
  earlyGraceMinutes: 15,
  missingPunchCredit: 0,
  segments: [
    { start: "08:00", end: "12:00", checkInFrom: "06:00", checkInTo: "10:00", checkOutFrom: "10:30", checkOutTo: "12:30", weight: 0.5 },
    { start: "13:00", end: "17:00", checkInFrom: "12:31", checkInTo: "15:00", checkOutFrom: "15:01", checkOutTo: "21:00", weight: 0.5 },
  ],
};

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  await db.execute(
    sql`TRUNCATE sessions, user_accounts, punch_photos, day_requests, requests, punches, device_bindings, shift_assignments, holidays, shifts, timesheet_locks, employees, positions, units, branches, legal_entities RESTART IDENTITY CASCADE`,
  );
  compileShift(office);
  const policy = { geofences: [], wifiBssids: ["aa:bb:cc:dd:ee:ff"], locationRule: "any" as const, requireSelfie: false, minLiveness: 0.8, maxAccuracyMeters: 80 };
  const [vnE] = await db.insert(legalEntities).values({ name: "VN", country: "VN", currency: "VND" }).returning();
  const [khE] = await db.insert(legalEntities).values({ name: "KH", country: "KH", currency: "USD" }).returning();
  const [vn] = await db.insert(branches).values({ legalEntityId: vnE!.id, code: "HCM", name: "HCM", timeZone: "Asia/Ho_Chi_Minh", checkInPolicy: policy }).returning();
  const [kh] = await db.insert(branches).values({ legalEntityId: khE!.id, code: "PNH", name: "PNH", timeZone: "Asia/Phnom_Penh", checkInPolicy: policy }).returning();
  ids.VN = vn!.id;
  for (const [code, role, branch] of [
    ["HR", "hr", vn!.id],
    ["MGR", "manager", vn!.id],
    ["OTHERMGR", "manager", vn!.id],
    ["STAFF", "employee", vn!.id],
    ["KHSTAFF", "employee", kh!.id],
  ] as const) {
    const [e] = await db.insert(employees).values({ code, fullName: code, branchId: branch, startDate: "2026-01-01", role }).returning();
    ids[code] = e!.id;
  }
  await db.update(employees).set({ managerId: ids.MGR }).where(eq(employees.id, ids.STAFF!));
  const [s] = await db.insert(shifts).values({ code: "OFFICE", name: "Office", definition: office }).returning();
  await db.insert(shiftAssignments).values({ title: "All week", target: { kind: "company" }, dateFrom: "2026-01-01", dateTo: null, weekdays: [1, 2, 3, 4, 5], shiftId: s!.id });
  await db.insert(holidays).values({ name: "Holiday", dateFrom: "2027-03-10", dateTo: "2027-03-10", target: { kind: "branch", id: vn!.id }, paid: true });
});

afterAll(async () => {
  await pool.end();
});

describe("leave", () => {
  it("counts only scheduled workdays, skipping weekends and holidays", async () => {
    // Mon 8 to Fri 12 March, with a holiday on Wednesday 10th.
    const sent = await sendRequest(ids.STAFF!, { kind: "leave", dateFrom: "2027-03-08", dateTo: "2027-03-14", leaveType: "annual", reason: "Family trip" }, as("STAFF"), NOW);
    expect(sent.workdays).toBe(4);
    expect(sent.request.approverId).toBe(ids.MGR);
    ids.LEAVE = sent.request.id;
  });

  it("refuses the same days twice, half days over several dates, and nothing-to-request dates", async () => {
    await expect(sendRequest(ids.STAFF!, { kind: "work_from_home", dateFrom: "2027-03-09", reason: "Plumber" }, as("STAFF"), NOW)).rejects.toThrow(/already/);
    await expect(
      sendRequest(ids.STAFF!, { kind: "leave", dateFrom: "2027-03-15", dateTo: "2027-03-16", part: "first_half", leaveType: "annual", reason: "Errands" }, as("STAFF"), NOW),
    ).rejects.toThrow(/one date/);
    await expect(sendRequest(ids.STAFF!, { kind: "leave", dateFrom: "2027-03-13", dateTo: "2027-03-14", leaveType: "annual", reason: "Weekend" }, as("STAFF"), NOW)).rejects.toThrow(/no scheduled work/);
  });

  it("only the manager or HR decides, never the person themself", async () => {
    await expect(decideRequest(as("STAFF"), ids.LEAVE!, true, "", NOW)).rejects.toThrow(/cannot decide/);
    await expect(decideRequest(as("OTHERMGR", "manager"), ids.LEAVE!, true, "", NOW)).rejects.toThrow(/cannot decide/);
    await expect(decideRequest(as("MGR", "manager"), ids.LEAVE!, false, "", NOW)).rejects.toThrow(/why/);
  });

  it("approval writes leave days that the timesheet shows", async () => {
    await decideRequest(as("MGR", "manager"), ids.LEAVE!, true, "Enjoy", NOW);
    const days = await db.select().from(dayRequests).where(eq(dayRequests.requestId, ids.LEAVE!));
    expect(days.map((d) => d.date).sort()).toEqual(["2027-03-08", "2027-03-09", "2027-03-11", "2027-03-12"]);
    const [staff] = await db.select().from(employees).where(eq(employees.id, ids.STAFF!));
    const month = await employeeMonth(staff!, "2027-03");
    expect(month.days.find((d) => d.date === "2027-03-08")!.status).toBe("leave");
    expect(month.days.find((d) => d.date === "2027-03-10")!.status).toBe("holiday");
    await expect(decideRequest(as("HR", "hr"), ids.LEAVE!, false, "Too late", NOW)).rejects.toThrow(/already been decided/);
  });

  it("HR can undo approved leave, and the days stop counting", async () => {
    await expect(revokeRequest(as("MGR", "manager"), ids.LEAVE!, "Came in")).rejects.toThrow(/Only HR/);
    await revokeRequest(as("HR", "hr"), ids.LEAVE!, "Came in after all");
    const active = await db.select().from(dayRequests).where(and(eq(dayRequests.requestId, ids.LEAVE!), eq(dayRequests.status, "approved")));
    expect(active).toHaveLength(0);
  });

  it("a half day covers one half of the shift, and sick leave in Vietnam is paid by social insurance", async () => {
    const sent = await sendRequest(ids.STAFF!, { kind: "leave", dateFrom: "2027-03-16", part: "second_half", leaveType: "sick", reason: "Doctor" }, as("STAFF"), NOW);
    await decideRequest(as("HR", "hr"), sent.request.id, true, "", NOW);
    const [day] = await db.select().from(dayRequests).where(eq(dayRequests.requestId, sent.request.id));
    expect(day!.detail).toMatchObject({ kind: "leave", segments: [1], payMode: "social_insurance" });
  });

  it("the employee can withdraw only while it is waiting", async () => {
    const sent = await sendRequest(ids.STAFF!, { kind: "work_from_home", dateFrom: "2027-03-17", reason: "Delivery" }, as("STAFF"), NOW);
    await expect(cancelRequest(ids.MGR!, sent.request.id)).rejects.toThrow(/not found/);
    await cancelRequest(ids.STAFF!, sent.request.id);
    await expect(cancelRequest(ids.STAFF!, sent.request.id)).rejects.toThrow(/still waiting/);
  });
});

describe("overtime", () => {
  it("checks the Vietnam daily cap (12 h with the 8 h shift)", async () => {
    await expect(sendRequest(ids.STAFF!, { kind: "overtime", dateFrom: "2027-03-02", minutes: 300, reason: "Month end" }, as("STAFF"), NOW)).rejects.toThrow(/13 h in one day/);
    const ok = await sendRequest(ids.STAFF!, { kind: "overtime", dateFrom: "2027-03-02", minutes: 240, reason: "Month end" }, as("STAFF"), NOW);
    expect(ok.overtime!.remaining.month).toBe(36);
    await decideRequest(as("MGR", "manager"), ok.request.id, true, "", NOW);
    const [day] = await db.select().from(dayRequests).where(eq(dayRequests.requestId, ok.request.id));
    expect(day!.detail).toEqual({ kind: "overtime", id: ok.request.id, approvedMinutes: 240 });
  });

  it("counts approved overtime toward the 40 h monthly cap", async () => {
    // A rest day, so the 12 h daily cap leaves room: 4 + 12 + 12 + 12 = 40 h, then 1 more hour is too many.
    for (const date of ["2027-03-06", "2027-03-07", "2027-03-13"]) {
      const r = await sendRequest(ids.STAFF!, { kind: "overtime", dateFrom: date, minutes: 720, reason: "Stocktake" }, as("STAFF"), NOW);
      await decideRequest(as("HR", "hr"), r.request.id, true, "", NOW);
    }
    await expect(sendRequest(ids.STAFF!, { kind: "overtime", dateFrom: "2027-03-14", minutes: 60, reason: "More" }, as("STAFF"), NOW)).rejects.toThrow(/41 h of overtime this month/);
  });

  it("needs 3 working days' notice in Cambodia", async () => {
    expect(workingDaysBetween("2027-03-01", "2027-03-04")).toBe(2);
    await expect(sendRequest(ids.KHSTAFF!, { kind: "overtime", dateFrom: "2027-03-04", minutes: 60, reason: "Event" }, as("KHSTAFF"), NOW)).rejects.toThrow(/3 working days/);
    await expect(sendRequest(ids.KHSTAFF!, { kind: "overtime", dateFrom: "2027-03-05", minutes: 60, reason: "Event" }, as("KHSTAFF"), NOW)).resolves.toBeTruthy();
  });
});

describe("missed check-in fixes", () => {
  it("approving creates a manual check-in under the approver's name, and the day counts", async () => {
    // Out on Friday 26 Feb was recorded; the morning check-in was missed.
    const day = "2027-02-26";
    await db.insert(punches).values({ employeeId: ids.STAFF!, at: new Date("2027-02-26T10:00:00Z"), method: "mobile", decision: "accept", fraudScore: 0, fraudFlags: [] });
    const sent = await sendRequest(ids.STAFF!, { kind: "correction", dateFrom: day, time: "08:02", direction: "in", reason: "Phone battery died" }, as("STAFF"), NOW);
    await decideRequest(as("MGR", "manager"), sent.request.id, true, "", NOW);
    const [r] = await db.select().from(requests).where(eq(requests.id, sent.request.id));
    const [p] = await db.select().from(punches).where(eq(punches.id, r!.punchId!));
    expect(p).toMatchObject({ method: "manual", actorId: ids.MGR, decision: "accept" });
    expect(p!.at.toISOString()).toBe("2027-02-26T01:02:00.000Z");
    expect(p!.reason).toMatch(/battery/);
  });

  it("refuses future dates, very old dates and too many fixes a month", async () => {
    await expect(sendRequest(ids.STAFF!, { kind: "correction", dateFrom: "2027-03-02", time: "08:00", direction: "in", reason: "x x" }, as("STAFF"), NOW)).rejects.toThrow(/today or earlier/);
    await expect(sendRequest(ids.STAFF!, { kind: "correction", dateFrom: "2027-01-05", time: "08:00", direction: "in", reason: "x x" }, as("STAFF"), NOW)).rejects.toThrow(/last 30 days/);
    for (const d of ["2027-02-22", "2027-02-23", "2027-02-24"])
      await sendRequest(ids.STAFF!, { kind: "correction", dateFrom: d, time: "17:00", direction: "out", reason: "Forgot" }, as("STAFF"), NOW);
    await expect(sendRequest(ids.STAFF!, { kind: "correction", dateFrom: "2027-02-25", time: "17:00", direction: "out", reason: "Forgot" }, as("STAFF"), NOW)).rejects.toThrow(/4 fixes/);
    // HR can still file one for them.
    await expect(sendRequest(ids.STAFF!, { kind: "correction", dateFrom: "2027-02-25", time: "17:00", direction: "out", reason: "Checked CCTV" }, as("HR", "hr"), NOW)).resolves.toBeTruthy();
  });
});

describe("locked months and filing for others", () => {
  it("nothing changes in a locked month", async () => {
    const sent = await sendRequest(ids.STAFF!, { kind: "work_from_home", dateFrom: "2027-04-05", reason: "Renovation" }, as("STAFF"), NOW);
    await db.insert(timesheetLocks).values({ branchId: ids.VN!, month: "2027-04", lockedBy: ids.HR! });
    await expect(decideRequest(as("MGR", "manager"), sent.request.id, true, "", NOW)).rejects.toThrow(/locked/);
    await expect(sendRequest(ids.STAFF!, { kind: "work_from_home", dateFrom: "2027-04-06", reason: "Renovation" }, as("STAFF"), NOW)).rejects.toThrow(/locked/);
  });

  it("only HR can send a request for someone else", async () => {
    await expect(sendRequest(ids.STAFF!, { kind: "work_from_home", dateFrom: "2027-03-18", reason: "Sick child" }, as("MGR", "manager"), NOW)).rejects.toThrow(/Only HR/);
  });
});
