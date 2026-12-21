/**
 * Demo data with made-up people, for trying the system locally.
 * Run: npm run db:seed -w apps/web   (prints one demo app token per employee)
 */
import { compileShift, localMidnightUtc, parseClock, type ShiftInput } from "@hr/core";
import { db, pool } from "./client";
import {
  branches,
  dayRequests,
  deviceBindings,
  employees,
  holidays,
  legalEntities,
  positions,
  punches,
  shiftAssignments,
  shifts,
  units,
} from "./schema";
import { newAppToken } from "../lib/auth";
import { createAccount } from "../lib/accounts";

const office: ShiftInput = {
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
const saturdayHalf: ShiftInput = {
  code: "SAT_AM",
  name: "Saturday 08:00–12:00",
  workdayValue: 0.5,
  lateGraceMinutes: 15,
  earlyGraceMinutes: 15,
  missingPunchCredit: 0,
  segments: [
    { start: "08:00", end: "12:00", checkInFrom: "06:00", checkInTo: "10:00", checkOutFrom: "10:30", checkOutTo: "15:00", weight: 1 },
  ],
};
compileShift(office);
compileShift(saturdayHalf);

const policy = (lat: number, lng: number, name: string, radius: number, bssids: string[]) => ({
  geofences: [{ name, latitude: lat, longitude: lng, radiusMeters: radius }],
  wifiBssids: bssids,
  locationRule: "any" as const,
  requireSelfie: false, // turn on once the app ships selfie liveness
  minLiveness: 0.8,
  maxAccuracyMeters: 80,
});

async function main() {
  const [vnCo] = await db.insert(legalEntities).values({ name: "Demo Vietnam Co.", country: "VN", currency: "VND" }).returning();
  const [khCo] = await db.insert(legalEntities).values({ name: "Demo Cambodia Co.", country: "KH", currency: "USD" }).returning();
  const [vn, kh] = await db
    .insert(branches)
    .values([
      { legalEntityId: vnCo!.id, code: "VN-HCM", name: "Vietnam Office", timeZone: "Asia/Ho_Chi_Minh", checkInPolicy: policy(10.7769, 106.7009, "HCM office", 100, ["aa:bb:cc:dd:ee:01"]) },
      { legalEntityId: khCo!.id, code: "KH-PNH", name: "Cambodia Office", timeZone: "Asia/Phnom_Penh", checkInPolicy: policy(11.5564, 104.9282, "Phnom Penh office", 200, []) },
    ])
    .returning();
  const [company] = await db.insert(units).values({ code: "CO", name: "Company" }).returning();
  const [ops, sales] = await db
    .insert(units)
    .values([
      { code: "OPS", name: "Operations", parentId: company!.id },
      { code: "SALES", name: "Sales", parentId: company!.id },
    ])
    .returning();
  const [mgr, exec] = await db
    .insert(positions)
    .values([
      { code: "MGR", name: "Office Manager" },
      { code: "EXEC", name: "Executive" },
    ])
    .returning();

  const people = [
    { code: "VN001", fullName: "An Demo", branchId: vn!.id, unitId: ops!.id, positionId: mgr!.id, role: "hr" as const },
    { code: "VN002", fullName: "Binh Demo", branchId: vn!.id, unitId: sales!.id, positionId: exec!.id, role: "employee" as const },
    { code: "VN003", fullName: "Chi Demo", branchId: vn!.id, unitId: sales!.id, positionId: exec!.id, role: "employee" as const },
    { code: "KH001", fullName: "Dara Demo", branchId: kh!.id, unitId: ops!.id, positionId: exec!.id, role: "employee" as const },
  ];
  const tokens: Record<string, string> = {};
  const staff = await db
    .insert(employees)
    .values(
      people.map((p) => {
        const { token, hash } = newAppToken();
        tokens[p.code] = token;
        return { ...p, startDate: "2026-01-01", appTokenHash: hash };
      }),
    )
    .returning();
  const byCode = Object.fromEntries(staff.map((s) => [s.code, s]));

  await db.insert(deviceBindings).values([
    { employeeId: byCode.VN001!.id, deviceId: "demo-phone-an", model: "iPhone 15" },
    { employeeId: byCode.VN002!.id, deviceId: "demo-phone-binh", model: "Galaxy A55" },
    { employeeId: byCode.KH001!.id, deviceId: "demo-phone-dara", model: "iPhone 13" },
  ]);

  const [officeShift, satShift] = await db
    .insert(shifts)
    .values([
      { code: office.code, name: office.name, definition: office },
      { code: saturdayHalf.code, name: saturdayHalf.name, definition: saturdayHalf },
    ])
    .returning();
  await db.insert(shiftAssignments).values([
    { title: "Vietnam office week", target: { kind: "branch", id: vn!.id }, dateFrom: "2026-01-01", dateTo: null, weekdays: [1, 2, 3, 4, 5, 6], shiftId: officeShift!.id },
    { title: "Cambodia office week", target: { kind: "branch", id: kh!.id }, dateFrom: "2026-01-01", dateTo: null, weekdays: [1, 2, 3, 4, 5], shiftId: officeShift!.id },
    { title: "Cambodia Saturday mornings", target: { kind: "branch", id: kh!.id }, dateFrom: "2026-01-01", dateTo: null, weekdays: [6], shiftId: satShift!.id },
  ]);
  await db.insert(holidays).values([
    { name: "Christmas (company day off)", dateFrom: "2026-12-25", dateTo: "2026-12-25", target: { kind: "company" }, paid: true },
    { name: "International New Year", dateFrom: "2027-01-01", dateTo: "2027-01-01", target: { kind: "branch", id: vn!.id }, paid: true },
    { name: "International New Year", dateFrom: "2027-01-01", dateTo: "2027-01-01", target: { kind: "branch", id: kh!.id }, paid: true },
  ]);

  // A few days of demo punches in December 2026.
  const at = (date: string, clock: string, tz: string) => new Date(localMidnightUtc(date, tz).getTime() + parseClock(clock) * 60000);
  const good = (code: string, date: string, clock: string, tz: string, lat: number, lng: number) => ({
    employeeId: byCode[code]!.id,
    at: at(date, clock, tz),
    method: "mobile" as const,
    deviceId: `demo-phone-${byCode[code]!.fullName.split(" ")[0]!.toLowerCase()}`,
    latitude: lat,
    longitude: lng,
    accuracyMeters: 12,
    livenessScore: 0.97,
    decision: "accept" as const,
    fraudScore: 0,
    fraudFlags: [],
  });
  const HCM = [10.7770, 106.7010] as const;
  const PNH = [11.5565, 104.9283] as const;
  const rows = [];
  for (const date of ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"]) {
    for (const clock of ["07:55", "12:02", "12:55", "17:04"]) rows.push(good("VN001", date, clock, "Asia/Ho_Chi_Minh", ...HCM));
    for (const clock of [date === "2026-12-16" ? "08:32" : "08:05", "12:00", "13:00", "17:00"])
      rows.push(good("VN002", date, clock, "Asia/Ho_Chi_Minh", ...HCM));
    for (const clock of date === "2026-12-17" ? ["07:58", "12:01", "13:02"] : ["07:58", "12:01", "13:02", "17:10"])
      rows.push(good("KH001", date, clock, "Asia/Phnom_Penh", ...PNH));
  }
  // A refused attempt: Chi tried to check in on Binh's phone.
  rows.push({
    ...good("VN003", "2026-12-15", "08:01", "Asia/Ho_Chi_Minh", ...HCM),
    deviceId: "demo-phone-binh",
    decision: "reject" as const,
    fraudScore: 100,
    fraudFlags: ["DEVICE_BOUND_TO_OTHER_EMPLOYEE" as const],
  });
  await db.insert(punches).values(rows);
  await db.insert(dayRequests).values({
    employeeId: byCode.VN001!.id,
    date: "2026-12-18",
    detail: { kind: "overtime", id: "demo-ot", approvedMinutes: 60 },
    status: "approved",
  });

  const hr = await createAccount(byCode.VN001!.id, "an.demo@example.com", null);
  console.log("Demo data loaded.");
  console.log(`Admin sign-in: an.demo@example.com / ${hr.temporaryPassword} (temporary; you will set your own and an authenticator code)`);
  console.log("Mobile app tokens (shown once):");
  for (const [code, token] of Object.entries(tokens)) console.log(`  ${code}: ${token}`);
}

await main();
await pool.end();
