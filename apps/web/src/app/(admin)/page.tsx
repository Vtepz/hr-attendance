import { toLocalDate } from "@hr/core";
import { ne } from "drizzle-orm";
import { db } from "@/db/client";
import { branches, employees } from "@/db/schema";
import { employeeMonth } from "@/lib/attendance";
import { DAY_LABEL, DAY_SYMBOL } from "@/lib/labels";

export const dynamic = "force-dynamic";

export default async function TodayPage() {
  const staff = await db.select().from(employees).where(ne(employees.status, "terminated")).orderBy(employees.code);
  const branchRows = await db.select().from(branches);
  const branchById = new Map(branchRows.map((b) => [b.id, b]));
  const now = new Date();

  const rows = await Promise.all(
    staff.map(async (e) => {
      const tz = branchById.get(e.branchId)!.timeZone;
      const today = toLocalDate(now, tz);
      const month = await employeeMonth(e, today.slice(0, 7));
      return { e, branch: branchById.get(e.branchId)!, today, day: month.days.find((d) => d.date === today) };
    }),
  );

  const count = (pred: (r: (typeof rows)[number]) => boolean) => rows.filter(pred).length;
  const scheduled = rows.filter((r) => r.day && r.day.dayType === "workday");
  return (
    <>
      <h2>Today</h2>
      <p className="sub">Each office is shown in its own local date and time zone.</p>
      <div className="cards">
        <div className="card"><div className="n">{scheduled.length}</div><div className="l">Scheduled to work</div></div>
        <div className="card"><div className="n">{count((r) => r.day?.status === "present")}</div><div className="l">Present on time</div></div>
        <div className="card"><div className="n">{count((r) => r.day?.status === "late_or_early")}</div><div className="l">Late</div></div>
        <div className="card"><div className="n">{count((r) => r.day?.status === "missing_punch")}</div><div className="l">Missing a punch</div></div>
        <div className="card"><div className="n">{count((r) => r.day?.status === "leave" || r.day?.status === "partial_leave")}</div><div className="l">On leave</div></div>
      </div>
      <div className="panel">
        <table>
          <thead>
            <tr><th>Code</th><th>Name</th><th>Office</th><th>Local date</th><th>Shift</th><th>Status</th><th>Late (min)</th><th>Notes</th></tr>
          </thead>
          <tbody>
            {rows.map(({ e, branch, today, day }) => (
              <tr key={e.id}>
                <td>{e.code}</td>
                <td>{e.fullName}</td>
                <td>{branch.name}</td>
                <td>{today}</td>
                <td>{day?.shiftCode ?? "Day off"}</td>
                <td>{day ? `${DAY_SYMBOL[day.status]} ${DAY_LABEL[day.status]}` : "Not started yet"}</td>
                <td className="num">{day?.lateMinutes || ""}</td>
                <td className="flags">{day?.flags.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
