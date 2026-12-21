/**
 * End-to-end tests of the phone API and the database rules, against a real PostgreSQL.
 * Set DATABASE_URL to an empty test database; the tests migrate it and reset the tables.
 */
import { localMidnightUtc, parseClock, toLocalDate } from "@hr/core";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as bindDevice } from "@/app/api/devices/route";
import { GET as myTimesheet } from "@/app/api/me/timesheet/route";
import { POST as punch } from "@/app/api/punches/route";
import { db, pool } from "@/db/client";
import {
  auditLog,
  branches,
  dayRequests,
  deviceBindings,
  employees,
  legalEntities,
  punches,
  punchPhotos,
  shiftAssignments,
  shifts,
} from "@/db/schema";
import { reviewPunch } from "@/lib/attendance";
import { newAppToken } from "@/lib/auth";
import { proxy } from "@/proxy";

const TZ = "Asia/Ho_Chi_Minh";
const OFFICE = { lat: 10.7769, lng: 106.7009 };
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

function req(path: string, token: string | null, body?: unknown) {
  return new Request(`http://test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function punchBody(overrides: Record<string, unknown> = {}) {
  return {
    at: new Date().toISOString(),
    method: "mobile",
    deviceId: "phone-alpha",
    latitude: OFFICE.lat + 0.0002,
    longitude: OFFICE.lng + 0.0002,
    accuracyMeters: 10,
    ...overrides,
  };
}

async function post(token: string | null, body: unknown) {
  const res = await punch(req("/api/punches", token, body));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  await db.execute(
    sql`TRUNCATE sessions, user_accounts, punches, day_requests, device_bindings, shift_assignments, holidays, shifts, timesheet_locks, employees, positions, units, branches, legal_entities RESTART IDENTITY CASCADE`,
  );
  const [entity] = await db.insert(legalEntities).values({ name: "Test VN", country: "VN", currency: "VND" }).returning();
  const [branch] = await db
    .insert(branches)
    .values({
      legalEntityId: entity!.id,
      code: "T-VN",
      name: "Test office",
      timeZone: TZ,
      checkInPolicy: {
        geofences: [{ name: "Test office", latitude: OFFICE.lat, longitude: OFFICE.lng, radiusMeters: 100 }],
        wifiBssids: ["aa:bb:cc:dd:ee:01"],
        locationRule: "any",
        requireSelfie: false,
        minLiveness: 0.8,
        maxAccuracyMeters: 80,
      },
    })
    .returning();
  for (const code of ["ALPHA", "BETA", "GAMMA", "LEFT", "HR"]) {
    const { token, hash } = newAppToken();
    tokens[code] = token;
    const [e] = await db
      .insert(employees)
      .values({
        code,
        fullName: `${code} Test`,
        branchId: branch!.id,
        startDate: "2026-01-01",
        appTokenHash: hash,
        status: code === "LEFT" ? "terminated" : "active",
        role: code === "HR" ? "hr" : "employee",
      })
      .returning();
    ids[code] = e!.id;
  }
  await db.insert(deviceBindings).values({ employeeId: ids.ALPHA!, deviceId: "phone-alpha", model: "test" });
  const [shift] = await db
    .insert(shifts)
    .values({
      code: "OFFICE",
      name: "Office",
      definition: {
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
      },
    })
    .returning();
  await db.insert(shiftAssignments).values({
    title: "All week",
    target: { kind: "company" },
    dateFrom: "2026-01-01",
    dateTo: null,
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    shiftId: shift!.id,
  });
});

afterAll(async () => {
  await pool.end();
});

describe("POST /api/punches", () => {
  it("accepts a clean check-in at the office from the employee's own phone", async () => {
    const r = await post(tokens.ALPHA!, punchBody());
    expect(r.status).toBe(201);
    expect(r.json.decision).toBe("accept");
    expect(r.json.flags).toEqual([]);
  });

  it("refuses a check-in from another employee's phone and still stores the attempt", async () => {
    const r = await post(tokens.BETA!, punchBody());
    expect(r.json.decision).toBe("reject");
    expect(r.json.flags).toContain("DEVICE_BOUND_TO_OTHER_EMPLOYEE");
    const stored = await db.select().from(punches).where(eq(punches.id, r.json.id as string));
    expect(stored[0]!.decision).toBe("reject");
    expect(stored[0]!.employeeId).toBe(ids.BETA);
  });

  it("takes the employee from the token, never from the body", async () => {
    const r = await post(tokens.ALPHA!, { ...punchBody(), employeeId: ids.BETA });
    const stored = await db.select().from(punches).where(eq(punches.id, r.json.id as string));
    expect(stored[0]!.employeeId).toBe(ids.ALPHA);
  });

  it("refuses fake GPS", async () => {
    const r = await post(tokens.ALPHA!, punchBody({ mockLocation: true }));
    expect(r.json.decision).toBe("reject");
    expect(r.json.flags).toContain("MOCK_LOCATION");
  });

  it("sends a check-in far from the office to HR review", async () => {
    const r = await post(tokens.ALPHA!, punchBody({ latitude: 10.80, longitude: 106.75, at: new Date(Date.now() - 3 * 3600_000).toISOString() }));
    expect(r.json.decision).toBe("review");
    expect(r.json.flags).toContain("OUTSIDE_GEOFENCE");
  });

  it("rejects missing, wrong and terminated-employee tokens", async () => {
    expect((await post(null, punchBody())).status).toBe(401);
    expect((await post("not-a-real-token", punchBody())).status).toBe(401);
    expect((await post(tokens.LEFT!, punchBody())).status).toBe(401);
  });

  it("rejects bad data and a wrong phone clock", async () => {
    expect((await post(tokens.ALPHA!, { method: "mobile" })).status).toBe(400);
    expect((await post(tokens.ALPHA!, punchBody({ latitude: 200 }))).status).toBe(400);
    expect((await post(tokens.ALPHA!, punchBody({ at: new Date(Date.now() + 3600_000).toISOString() }))).status).toBe(400);
    expect((await post(tokens.ALPHA!, punchBody({ at: new Date(Date.now() - 4 * 86400_000).toISOString() }))).status).toBe(400);
  });

  it("accepts a check-in on office Wi-Fi even when GPS is outside the office area", async () => {
    const r = await post(tokens.ALPHA!, punchBody({ latitude: 10.80, longitude: 106.75, wifiBssid: "AA:BB:CC:DD:EE:01", at: new Date(Date.now() - 2 * 3600_000).toISOString() }));
    expect(r.json.decision).toBe("accept");
    const [stored] = await db.select().from(punches).where(eq(punches.id, r.json.id as string));
    expect(stored!.wifiBssid).toBe("aa:bb:cc:dd:ee:01");
  });

  it("stores a camera selfie with the check-in, apart from the punch row", async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]);
    const r = await post(tokens.ALPHA!, punchBody({ selfieJpegBase64: jpeg.toString("base64") }));
    expect(r.status).toBe(201);
    const [photo] = await db.select().from(punchPhotos).where(eq(punchPhotos.punchId, r.json.id as string));
    expect(photo!.jpeg.equals(jpeg)).toBe(true);
  });

  it("refuses a selfie that is not a JPEG photo, and one that is too large", async () => {
    expect((await post(tokens.ALPHA!, punchBody({ selfieJpegBase64: Buffer.alloc(3000, 1).toString("base64") }))).status).toBe(400);
    expect((await post(tokens.ALPHA!, punchBody({ selfieJpegBase64: "A".repeat(500_000) }))).status).toBe(400);
  });

  it("does not let a phone app create manual punches", async () => {
    expect((await post(tokens.ALPHA!, punchBody({ method: "manual" }))).status).toBe(400);
  });
});

describe("POST /api/devices", () => {
  it("refuses to register a phone that belongs to someone else", async () => {
    const res = await bindDevice(req("/api/devices", tokens.GAMMA!, { deviceId: "phone-alpha" }));
    expect(res.status).toBe(409);
  });

  it("registers a new phone once, and refuses a second phone for the same person", async () => {
    expect((await bindDevice(req("/api/devices", tokens.GAMMA!, { deviceId: "phone-gamma" }))).status).toBe(201);
    expect((await bindDevice(req("/api/devices", tokens.GAMMA!, { deviceId: "phone-gamma" }))).status).toBe(200);
    expect((await bindDevice(req("/api/devices", tokens.GAMMA!, { deviceId: "phone-gamma-2" }))).status).toBe(409);
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, "device.bind"));
    expect(audit.some((a) => a.actorId === ids.GAMMA)).toBe(true);
  });

  it("is enforced by the database even if the API is bypassed", async () => {
    await expect(db.insert(deviceBindings).values({ employeeId: ids.BETA!, deviceId: "phone-alpha" })).rejects.toThrow();
  });
});

describe("timesheet and review", () => {
  // A fixed past week day so the test does not depend on today's date.
  const day = "2026-12-14";
  const atClock = (clock: string) => new Date(localMidnightUtc(day, TZ).getTime() + parseClock(clock) * 60000);

  beforeAll(async () => {
    const base = { employeeId: ids.BETA!, method: "mobile" as const, fraudScore: 0, fraudFlags: [] };
    await db.insert(punches).values([
      { ...base, at: atClock("07:58"), decision: "accept" },
      { ...base, at: atClock("12:01"), decision: "accept" },
      { ...base, at: atClock("12:59"), decision: "accept" },
      // The last check-out was outside the office: it waits for HR.
      { ...base, at: atClock("17:03"), decision: "review", review: "pending", fraudScore: 50, fraudFlags: ["OUTSIDE_GEOFENCE"] },
    ]);
  });

  async function betaDay() {
    // The timesheet API reads the employee from the token, so call it as BETA.
    const res = await myTimesheet(req(`/api/me/timesheet?month=2026-12`, tokens.BETA!));
    const json = (await res.json()) as { days: Array<{ date: string; status: string; workdays: number }> };
    return json.days.find((d) => d.date === day)!;
  }

  it("does not count a check-in that is still under review", async () => {
    const d = await betaDay();
    expect(d.status).toBe("missing_punch");
    expect(d.workdays).toBe(0.5);
  });

  it("counts it once HR marks it valid, and logs who did it and why", async () => {
    const [pending] = await db
      .select()
      .from(punches)
      .where(and(eq(punches.review, "pending"), eq(punches.employeeId, ids.BETA!)));
    await reviewPunch(pending!.id, ids.HR!, "valid", "Client visit approved by manager");
    const d = await betaDay();
    expect(d.status).toBe("present");
    expect(d.workdays).toBe(1);
    const [log] = await db.select().from(auditLog).where(eq(auditLog.entityId, pending!.id));
    expect(log!.actorId).toBe(ids.HR);
    expect(log!.reason).toBe("Client visit approved by manager");
  });

  it("counts approved overtime only up to the punches", async () => {
    await db.insert(dayRequests).values({
      employeeId: ids.BETA!,
      date: day,
      detail: { kind: "overtime", id: "t-ot", approvedMinutes: 120 },
      status: "approved",
    });
    const res = await myTimesheet(req(`/api/me/timesheet?month=2026-12`, tokens.BETA!));
    const json = (await res.json()) as { days: Array<{ date: string; overtimeMinutes: number }> };
    // Checked out 17:03, so only 3 of the 120 approved minutes were worked.
    expect(json.days.find((d) => d.date === day)!.overtimeMinutes).toBe(3);
  });

  it("never shows future days as absent", async () => {
    const res = await myTimesheet(req(`/api/me/timesheet?month=2026-12`, tokens.BETA!));
    const json = (await res.json()) as { days: Array<{ date: string; status: string }> };
    const today = toLocalDate(new Date(), TZ);
    expect(json.days.filter((d) => d.date > today).every((d) => d.status === "upcoming")).toBe(true);
  });

  it("rejects a bad month and a missing token", async () => {
    expect((await myTimesheet(req(`/api/me/timesheet?month=2026-13`, tokens.BETA!))).status).toBe(400);
    expect((await myTimesheet(req(`/api/me/timesheet?month=2026-12`, null))).status).toBe(401);
  });
});

describe("database safety rules", () => {
  it("keeps the audit log append-only", async () => {
    await db.insert(auditLog).values({ action: "test", entity: "test" });
    await expect(db.execute(sql`UPDATE audit_log SET action = 'changed'`)).rejects.toThrow();
    await expect(db.execute(sql`DELETE FROM audit_log`)).rejects.toThrow();
    await expect(db.execute(sql`TRUNCATE audit_log`)).rejects.toThrow();
  });
});

describe("admin pages proxy", () => {
  const call = (path: string, cookie?: string) =>
    proxy(new NextRequest(`http://test${path}`, { headers: cookie ? { cookie } : {} }));

  it("sends visitors without a session to sign-in", () => {
    const res = call("/timesheet");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://test/login");
  });

  it("lets a request with a session cookie through to the server-side check", () => {
    expect(call("/timesheet", "hr_session=abc").headers.get("x-middleware-next")).toBe("1");
  });
});
