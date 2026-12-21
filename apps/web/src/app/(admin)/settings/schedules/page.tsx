import { findSameLevelConflicts, type Target, weekday } from "@hr/core";
import { asc, ne } from "drizzle-orm";
import Link from "next/link";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { branches, employees, positions, shiftAssignments, shifts, units } from "@/db/schema";
import { AdminError } from "@/lib/admin";
import { Notice, saveAndReturn, text } from "@/lib/form";
import { addSchedule, endSchedule, previewFor, todayLocal } from "@/lib/schedules";
import { requireStaff } from "@/lib/session";

export const dynamic = "force-dynamic";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ORDER = [1, 2, 3, 4, 5, 6, 0];

async function add(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  let note: string;
  try {
    const saved = await addSchedule(
      { employeeId: me.employeeId, role: me.role },
      {
        title: text(form, "title"),
        appliesTo: text(form, "appliesTo"),
        dateFrom: text(form, "dateFrom"),
        dateTo: text(form, "dateTo"),
        weekdays: form.getAll("weekdays").map(Number),
        shift: text(form, "shift"),
      },
    );
    note = saved.overlapsWith.length
      ? `warn=${encodeURIComponent(`Saved, but it covers the same people and days as: ${saved.overlapsWith.join(", ")}. The newest schedule wins on those days. End the older one if that is not what you want.`)}`
      : `ok=${encodeURIComponent("Schedule added.")}`;
  } catch (error) {
    if (!(error instanceof AdminError)) throw error;
    note = `error=${encodeURIComponent(error.message)}`;
  }
  redirect(`/settings/schedules?${note}`);
}

async function end(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  await saveAndReturn(
    "/settings/schedules",
    () => endSchedule({ employeeId: me.employeeId, role: me.role }, text(form, "scheduleId"), text(form, "lastDay")),
    "Schedule changed.",
  );
}

export default async function SchedulesPage({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; error?: string; warn?: string; ended?: string; person?: string }>;
}) {
  const me = await requireStaff();
  const canEdit = me.role === "hr" || me.role === "admin";
  const params = await searchParams;
  const today = todayLocal();

  const [rows, shiftRows, offices, unitList, positionList, people] = await Promise.all([
    db.select().from(shiftAssignments).orderBy(asc(shiftAssignments.dateFrom)),
    db.select().from(shifts).orderBy(asc(shifts.code)),
    db.select().from(branches).orderBy(asc(branches.code)),
    db.select().from(units).orderBy(asc(units.name)),
    db.select().from(positions).orderBy(asc(positions.name)),
    db.select().from(employees).where(ne(employees.status, "terminated")).orderBy(asc(employees.fullName)),
  ]);
  const shiftName = new Map(shiftRows.map((s) => [s.id, s.name]));
  const names = new Map<string, string>([
    ...offices.map((b) => [b.id, b.name] as const),
    ...unitList.map((u) => [u.id, u.name] as const),
    ...positionList.map((p) => [p.id, p.name] as const),
    ...people.map((p) => [p.id, p.fullName] as const),
  ]);
  const who = (t: Target) =>
    t.kind === "company"
      ? "Everyone"
      : `${{ branch: "Office", unit: "Team", position: "Position", employee: "Person" }[t.kind]}: ${names.get(t.id) ?? "removed"}`;

  const showEnded = params.ended === "1";
  const visible = rows.filter((r) => showEnded || !r.dateTo || r.dateTo >= today);
  const current = rows.filter((r) => !r.dateTo || r.dateTo >= today);
  const conflicts = findSameLevelConflicts(current);
  const conflicted = new Set(conflicts.flat());

  const personId = params.person ?? people[0]?.id;
  const preview = personId ? await previewFor(personId, today, 14) : [];

  return (
    <>
      <h2>Schedules</h2>
      <p className="sub">
        Who works which <Link href="/settings/shifts">shift</Link>, on which days. When several schedules match a
        person, the most specific wins: a person beats a position, a team, an office and then everyone. Between two
        at the same level, the newer one wins.
      </p>
      <Notice ok={params.ok} error={params.error} warn={params.warn} />
      {conflicts.length > 0 && (
        <p className="notice warn">
          {conflicts.length} pair{conflicts.length > 1 ? "s" : ""} of current schedules cover the same people on the
          same days (marked below). The newer one wins; end the older one if that is not intended.
        </p>
      )}
      <div className="panel" style={{ marginBottom: 8 }}>
        <table className="wrap">
          <thead>
            <tr><th>Schedule</th><th>For</th><th>From</th><th>Until</th><th>Days</th><th>Works</th>{canEdit && <th>Change</th>}</tr>
          </thead>
          <tbody>
            {visible.length === 0 && (
              <tr><td colSpan={7} className="muted">No schedules yet. Without one, every day is a day off.</td></tr>
            )}
            {visible.map((r) => (
              <tr key={r.id}>
                <td>
                  {r.title} {conflicted.has(r.id) && <span className="chip warn">Overlaps</span>}
                </td>
                <td>{who(r.target)}</td>
                <td>{r.dateFrom}</td>
                <td>{r.dateTo ?? <span className="muted">No end</span>}</td>
                <td>{ORDER.filter((d) => r.weekdays.includes(d)).map((d) => DAYS[d]).join(" ")}</td>
                <td>{r.shiftId ? shiftName.get(r.shiftId) : <span className="chip quiet">Day off</span>}</td>
                {canEdit && (
                  <td>
                    {(!r.dateTo || r.dateTo >= today) && (
                      <form action={end} className="inline">
                        <input type="hidden" name="scheduleId" value={r.id} />
                        <input type="date" name="lastDay" required aria-label="Last day" defaultValue={r.dateFrom > today ? "" : today} style={{ width: 140 }} />
                        <button>{r.dateFrom > today ? "End or remove" : "End"}</button>
                      </form>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sub">
        <Link href={showEnded ? "/settings/schedules" : "/settings/schedules?ended=1"}>{showEnded ? "Hide ended schedules" : "Show ended schedules"}</Link>
        {canEdit && " · A schedule that has not started yet is removed when you pick a day before its start."}
      </p>

      {canEdit && (
        <form action={add} className="section">
          <h3>Add a schedule</h3>
          <div className="fields">
            <label>
              Name
              <input type="text" name="title" required maxLength={80} placeholder="Vietnam office week" />
            </label>
            <label>
              For
              <select name="appliesTo" required defaultValue={offices[0] ? `branch:${offices[0].id}` : "company"}>
                <option value="company">Everyone</option>
                <optgroup label="Office">
                  {offices.map((b) => <option key={b.id} value={`branch:${b.id}`}>{b.name}</option>)}
                </optgroup>
                {unitList.length > 0 && (
                  <optgroup label="Team">
                    {unitList.map((u) => <option key={u.id} value={`unit:${u.id}`}>{u.name}</option>)}
                  </optgroup>
                )}
                {positionList.length > 0 && (
                  <optgroup label="Position">
                    {positionList.map((p) => <option key={p.id} value={`position:${p.id}`}>{p.name}</option>)}
                  </optgroup>
                )}
                <optgroup label="Person">
                  {people.map((p) => <option key={p.id} value={`employee:${p.id}`}>{p.fullName} ({p.code})</option>)}
                </optgroup>
              </select>
            </label>
            <label>
              Works
              <select name="shift" required>
                {shiftRows.filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                <option value="off">Day off</option>
              </select>
            </label>
            <label>
              From
              <input type="date" name="dateFrom" required defaultValue={today} />
            </label>
            <label>
              Until (leave empty for no end)
              <input type="date" name="dateTo" />
            </label>
          </div>
          <div className="actions" style={{ marginBottom: 14 }}>
            {ORDER.map((d) => (
              <label key={d} className="check">
                <input type="checkbox" name="weekdays" value={d} defaultChecked={d >= 1 && d <= 5} /> {DAYS[d]}
              </label>
            ))}
          </div>
          <div className="actions">
            <button className="primary">Add schedule</button>
          </div>
        </form>
      )}

      <div className="section">
        <h3>Check one person&apos;s next two weeks</h3>
        <form className="inline" style={{ marginBottom: 12 }}>
          <select name="person" defaultValue={personId} aria-label="Person">
            {people.map((p) => <option key={p.id} value={p.id}>{p.fullName} ({p.code})</option>)}
          </select>
          <button>Show</button>
        </form>
        <table>
          <thead>
            <tr><th>Date</th><th>Works</th><th>Because of</th><th>Also matched (overridden)</th></tr>
          </thead>
          <tbody>
            {preview.map((d) => (
              <tr key={d.date}>
                <td>{DAYS[weekday(d.date)]} {d.date}</td>
                <td>
                  {d.holiday ? (
                    <><span className="chip info">Holiday: {d.holiday}</span>{d.shift && <span className="muted"> (instead of {d.shift})</span>}</>
                  ) : (
                    (d.shift ?? <span className="chip quiet">Day off</span>)
                  )}
                </td>
                <td>{d.because ?? <span className="muted">No schedule</span>}</td>
                <td className="muted">{d.overridden.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted" style={{ fontSize: 12 }}>
          Holidays come from the <Link href="/settings/holidays">Holidays</Link> page and replace the shift on that day.
        </p>
      </div>
    </>
  );
}
