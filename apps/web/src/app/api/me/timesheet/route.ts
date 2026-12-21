import { employeeFromRequest } from "@/lib/auth";
import { employeeMonth } from "@/lib/attendance";

/** The signed-in employee's own month, so they can spot a missing punch before the month is locked. */
export async function GET(request: Request) {
  const employee = await employeeFromRequest(request);
  if (!employee) return Response.json({ error: "Sign in again in the app." }, { status: 401 });
  const month = new URL(request.url).searchParams.get("month") ?? new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return Response.json({ error: "month must be YYYY-MM" }, { status: 400 });
  const result = await employeeMonth(employee, month);
  return Response.json({
    month,
    timeZone: result.timeZone,
    summary: result.summary,
    days: result.days.map((d) => ({
      date: d.date,
      shift: d.shiftCode,
      dayType: d.dayType,
      status: d.status,
      workdays: d.workdays,
      lateMinutes: d.lateMinutes,
      earlyMinutes: d.earlyMinutes,
      overtimeMinutes: d.overtimeMinutes,
      flags: d.flags,
    })),
  });
}
