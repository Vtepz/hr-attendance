import type { Target } from "@hr/core";
import { and, asc, gte, lte } from "drizzle-orm";
import { db } from "@/db/client";
import { branches, holidays } from "@/db/schema";
import { addHoliday, removeHoliday } from "@/lib/admin";
import { checked, Notice, saveAndReturn, text } from "@/lib/form";
import { requireStaff } from "@/lib/session";

export const dynamic = "force-dynamic";

async function add(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  const dateFrom = text(form, "dateFrom");
  const year = dateFrom.slice(0, 4) || text(form, "year");
  await saveAndReturn(
    `/settings/holidays?year=${encodeURIComponent(year)}`,
    () =>
      addHoliday(
        { employeeId: me.employeeId, role: me.role },
        { name: text(form, "name"), dateFrom, dateTo: text(form, "dateTo") || dateFrom, paid: checked(form, "paid"), scope: text(form, "scope") },
      ),
    "Holiday added. Timesheets that are not locked use it straight away.",
  );
}

async function remove(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  await saveAndReturn(
    `/settings/holidays?year=${encodeURIComponent(text(form, "year"))}`,
    () => removeHoliday({ employeeId: me.employeeId, role: me.role }, text(form, "holidayId")),
    "Holiday removed.",
  );
}

export default async function HolidaysPage({ searchParams }: { searchParams: Promise<{ year?: string; ok?: string; error?: string }> }) {
  const me = await requireStaff();
  const canEdit = me.role === "hr" || me.role === "admin";
  const params = await searchParams;
  const year = /^\d{4}$/.test(params.year ?? "") ? params.year! : String(new Date().getUTCFullYear());
  const offices = await db.select().from(branches).orderBy(asc(branches.code));
  const officeName = new Map(offices.map((b) => [b.id, b.name]));
  const rows = await db
    .select()
    .from(holidays)
    .where(and(lte(holidays.dateFrom, `${year}-12-31`), gte(holidays.dateTo, `${year}-01-01`)))
    .orderBy(asc(holidays.dateFrom));

  const scopeLabel = (t: Target) =>
    t.kind === "company" ? "All offices" : t.kind === "branch" ? (officeName.get(t.id) ?? "Unknown office") : "Specific people or teams";
  const companyWide = rows.some((h) => h.target.kind === "company");
  const missing = offices.filter((b) => !companyWide && !rows.some((h) => h.target.kind === "branch" && h.target.id === b.id));
  const narrow = rows.filter((h) => h.target.kind !== "company" && h.target.kind !== "branch");

  return (
    <>
      <h2>Holidays</h2>
      <p className="sub">
        Public holidays per office. A holiday is never counted as an absence, and working on one can be paid as holiday
        overtime. Add each country&apos;s holidays to its office, or to all offices when the whole company is off.
      </p>
      <Notice ok={params.ok} error={params.error} />
      <form className="inline" style={{ marginBottom: 16 }}>
        <label className="muted" htmlFor="year">Year</label>
        <input id="year" type="number" name="year" defaultValue={year} min={2000} max={2100} style={{ width: 100 }} />
        <button>Show</button>
      </form>
      {missing.length > 0 && (
        <p className="notice warn">
          No holidays yet in {year} for: {missing.map((b) => b.name).join(", ")}. Without them, staff there show as absent on
          public holidays.
        </p>
      )}
      {narrow.length > 0 && (
        <p className="notice warn">
          {narrow.length} holiday{narrow.length > 1 ? "s apply" : " applies"} only to specific people or teams. Public
          holidays usually belong to a whole office; check that this is intended.
        </p>
      )}
      <div className="panel" style={{ marginBottom: 18 }}>
        <table>
          <thead>
            <tr><th>Holiday</th><th>From</th><th>To</th><th>Applies to</th><th>Paid</th>{canEdit && <th />}</tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={6} className="muted">No holidays in {year}.</td></tr>
            )}
            {rows.map((h) => (
              <tr key={h.id}>
                <td>{h.name}</td>
                <td>{h.dateFrom}</td>
                <td>{h.dateTo}</td>
                <td>{scopeLabel(h.target)}</td>
                <td>{h.paid ? <span className="chip good">Paid</span> : <span className="chip quiet">Unpaid</span>}</td>
                {canEdit && (
                  <td>
                    <form action={remove} className="inline">
                      <input type="hidden" name="holidayId" value={h.id} />
                      <input type="hidden" name="year" value={year} />
                      <button className="danger">Remove</button>
                    </form>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canEdit && (
        <form action={add} className="section">
          <h3>Add a holiday</h3>
          <input type="hidden" name="year" value={year} />
          <div className="fields">
            <label>
              Name
              <input type="text" name="name" required maxLength={80} placeholder="Reunification Day" />
            </label>
            <label>
              First day
              <input type="date" name="dateFrom" required />
            </label>
            <label>
              Last day (leave empty for one day)
              <input type="date" name="dateTo" />
            </label>
            <label>
              Applies to
              <select name="scope" defaultValue={offices[0]?.id}>
                {offices.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
                <option value="company">All offices</option>
              </select>
            </label>
            <label className="check">
              <input type="checkbox" name="paid" defaultChecked /> Paid holiday
            </label>
          </div>
          <div className="actions">
            <button className="primary">Add holiday</button>
          </div>
        </form>
      )}
    </>
  );
}
