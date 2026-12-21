import { eachDate, addDays, type DayStatus } from "@hr/core";
import { ne } from "drizzle-orm";
import { db } from "@/db/client";
import { employees } from "@/db/schema";
import { employeeMonth } from "@/lib/attendance";
import { DAY_LABEL, DAY_SYMBOL } from "@/lib/labels";

export const dynamic = "force-dynamic";

export default async function TimesheetPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const { month: raw } = await searchParams;
  const month = raw && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : new Date().toISOString().slice(0, 7);
  const dates = eachDate(`${month}-01`, addDays(addDays(`${month}-28`, 4).slice(0, 7) + "-01", -1));
  const staff = await db.select().from(employees).where(ne(employees.status, "terminated")).orderBy(employees.code);
  const sheets = await Promise.all(staff.map((e) => employeeMonth(e, month)));

  return (
    <>
      <h2>Timesheet {month}</h2>
      <p className="sub">
        Standard workdays come from each person&apos;s own schedule and office holidays, not one fixed number for everyone.
      </p>
      <form className="inline" style={{ marginBottom: 12 }}>
        <input type="month" name="month" defaultValue={month} />
        <button>Show</button>
      </form>
      <div className="legend">
        {(Object.keys(DAY_SYMBOL) as DayStatus[]).map((s) => (
          <span key={s}>
            <b>{DAY_SYMBOL[s]}</b> {DAY_LABEL[s]}
          </span>
        ))}
      </div>
      <div className="panel">
        <table className="grid">
          <thead>
            <tr>
              <th>Employee</th>
              {dates.map((d) => (
                <th key={d} style={{ textAlign: "center" }}>{Number(d.slice(8))}</th>
              ))}
              <th>Workdays</th><th>Standard</th><th>Late</th><th>Missing</th><th>OT (h)</th><th>Night (h)</th>
            </tr>
          </thead>
          <tbody>
            {sheets.map((s) => {
              const byDate = new Map(s.days.map((d) => [d.date, d]));
              return (
                <tr key={s.employee.id}>
                  <td>{s.employee.code} · {s.employee.fullName}</td>
                  {dates.map((date) => {
                    const d = byDate.get(date);
                    return (
                      <td key={date} className={`cell ${d?.status ?? ""}`} title={d ? `${DAY_LABEL[d.status]}${d.flags.length ? ` · ${d.flags.join(", ")}` : ""}` : "Not employed"}>
                        {d ? DAY_SYMBOL[d.status] : ""}
                      </td>
                    );
                  })}
                  <td className="num">{s.summary.workdays}</td>
                  <td className="num">{s.summary.standardWorkdays}</td>
                  <td className="num">{s.summary.lateCount}</td>
                  <td className="num">{s.summary.missingPunchDays}</td>
                  <td className="num">{((s.summary.overtime.workday + s.summary.overtime.restDay + s.summary.overtime.holiday) / 60).toFixed(1)}</td>
                  <td className="num">{(s.summary.nightMinutes / 60).toFixed(1)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
