import type { ShiftInput } from "@hr/core";
import { asc } from "drizzle-orm";
import Link from "next/link";
import { db } from "@/db/client";
import { shifts } from "@/db/schema";
import { Notice, num, saveAndReturn, text } from "@/lib/form";
import { createShift, setShiftActive, updateShift } from "@/lib/schedules";
import { requireStaff } from "@/lib/session";

export const dynamic = "force-dynamic";

const BLOCKS = 3;
const FIELDS = ["start", "end", "checkInFrom", "checkInTo", "checkOutFrom", "checkOutTo"] as const;

function formToShift(form: FormData) {
  const segments = [];
  for (let i = 0; i < BLOCKS; i++) {
    const values = Object.fromEntries(FIELDS.map((f) => [f, text(form, `b${i}_${f}`)]));
    if (FIELDS.every((f) => !values[f])) continue; // unused block
    segments.push(values);
  }
  return {
    code: text(form, "code"),
    name: text(form, "name"),
    workdayValue: num(form, "workdayValue"),
    lateGraceMinutes: num(form, "lateGraceMinutes"),
    earlyGraceMinutes: num(form, "earlyGraceMinutes"),
    missingPunchCredit: num(form, "missingPunchCredit"),
    segments,
  };
}

async function save(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  const actor = { employeeId: me.employeeId, role: me.role };
  const id = text(form, "shiftId");
  await saveAndReturn(
    id ? `/settings/shifts?edit=${id}` : "/settings/shifts",
    () => (id ? updateShift(actor, id, formToShift(form)) : createShift(actor, formToShift(form))),
    id ? "Shift saved." : "Shift added. Now put it on a schedule.",
  );
}

async function toggle(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  const active = text(form, "active") === "1";
  await saveAndReturn(
    "/settings/shifts",
    () => setShiftActive({ employeeId: me.employeeId, role: me.role }, text(form, "shiftId"), active),
    active ? "Shift can be scheduled again." : "Shift retired. Past days keep it.",
  );
}

const describe = (s: ShiftInput) => s.segments.map((b) => `${b.start}–${b.end}`).join(", ");

export default async function ShiftsPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string; edit?: string; copy?: string }> }) {
  const me = await requireStaff();
  const canEdit = me.role === "hr" || me.role === "admin";
  const params = await searchParams;
  const rows = await db.select().from(shifts).orderBy(asc(shifts.code));
  const editing = rows.find((r) => r.id === params.edit);
  const copying = rows.find((r) => r.id === params.copy);
  const base = editing?.definition ?? copying?.definition;
  const start: ShiftInput = base
    ? { ...base, code: copying ? `${base.code}_2`.slice(0, 20) : base.code, name: copying ? `${base.name} (new times)` : base.name }
    : { code: "", name: "", workdayValue: 1, lateGraceMinutes: 15, earlyGraceMinutes: 15, missingPunchCredit: 0, segments: [] };

  return (
    <>
      <h2>Shifts</h2>
      <p className="sub">
        A shift is a pattern of work, with the times a check-in or check-out is accepted. Put shifts on a{" "}
        <Link href="/settings/schedules">schedule</Link> to say who works them and when.
      </p>
      <Notice ok={params.ok} error={params.error} />
      <div className="panel" style={{ marginBottom: 18 }}>
        <table>
          <thead>
            <tr><th>Code</th><th>Name</th><th>Hours</th><th>Worth</th><th>Late / early grace</th><th>Status</th>{canEdit && <th />}</tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.code}</td>
                <td>{r.name}</td>
                <td>{describe(r.definition)}</td>
                <td>{r.definition.workdayValue} day</td>
                <td>{r.definition.lateGraceMinutes} / {r.definition.earlyGraceMinutes} min</td>
                <td>{r.active ? <span className="chip good">In use</span> : <span className="chip quiet">Retired</span>}</td>
                {canEdit && (
                  <td>
                    <div className="actions">
                      <Link href={`/settings/shifts?edit=${r.id}#form`}>Edit</Link>
                      <Link href={`/settings/shifts?copy=${r.id}#form`}>Copy</Link>
                      <form action={toggle}>
                        <input type="hidden" name="shiftId" value={r.id} />
                        <input type="hidden" name="active" value={r.active ? "0" : "1"} />
                        <button className={r.active ? "danger" : ""}>{r.active ? "Retire" : "Use again"}</button>
                      </form>
                    </div>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {canEdit && (
        <form id="form" action={save} className="section" key={editing?.id ?? copying?.id ?? "new"}>
          <h3>{editing ? `Edit ${editing.code}` : copying ? `New shift copied from ${copying.code}` : "Add a shift"}</h3>
          <p className="sub">
            Write times as 08:00. For a night shift, add +1 to times on the next day, like 06:00+1. Once a shift has been
            worked its times are locked; copy it to make one with new times.
          </p>
          {editing && <input type="hidden" name="shiftId" value={editing.id} />}
          <div className="fields">
            <label>
              Code
              <input type="text" name="code" required defaultValue={start.code} readOnly={Boolean(editing)} placeholder="OFFICE" maxLength={20} />
            </label>
            <label>
              Name
              <input type="text" name="name" required defaultValue={start.name} placeholder="Office 08:00–17:00" maxLength={80} />
            </label>
            <label>
              Worth (workdays)
              <input type="number" name="workdayValue" step="0.05" min={0.1} max={2} defaultValue={start.workdayValue} />
            </label>
            <label>
              Late after (minutes)
              <input type="number" name="lateGraceMinutes" min={0} max={120} defaultValue={start.lateGraceMinutes} />
            </label>
            <label>
              Early before (minutes)
              <input type="number" name="earlyGraceMinutes" min={0} max={120} defaultValue={start.earlyGraceMinutes} />
            </label>
            <label>
              Credit for a block with one punch (0–1)
              <input type="number" name="missingPunchCredit" step="0.25" min={0} max={1} defaultValue={start.missingPunchCredit} />
            </label>
          </div>
          <div className="panel" style={{ marginBottom: 14 }}>
            <table className="areas">
              <thead>
                <tr>
                  <th>Block</th><th>Starts</th><th>Ends</th><th>Check-in from</th><th>Check-in until</th><th>Check-out from</th><th>Check-out until</th>
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: BLOCKS }, (_, i) => {
                  const b = start.segments[i];
                  return (
                    <tr key={i}>
                      <td className="muted">{i === 0 ? "Morning / main" : i === 1 ? "After break" : "Third (optional)"}</td>
                      {FIELDS.map((f) => (
                        <td key={f}>
                          <input type="text" name={`b${i}_${f}`} defaultValue={b?.[f] ?? ""} aria-label={`Block ${i + 1} ${f}`} placeholder={i === 0 ? { start: "08:00", end: "12:00", checkInFrom: "06:00", checkInTo: "10:00", checkOutFrom: "10:30", checkOutTo: "12:30" }[f] : ""} style={{ width: 92 }} />
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>
            Each block&apos;s check-in window must close before its check-out window opens, and one block&apos;s check-out
            window must close before the next block&apos;s check-in window opens, so no punch can count twice.
          </p>
          <div className="actions">
            <button className="primary">{editing ? "Save shift" : "Add shift"}</button>
            {(editing || copying) && <Link href="/settings/shifts">Cancel</Link>}
          </div>
        </form>
      )}
    </>
  );
}
