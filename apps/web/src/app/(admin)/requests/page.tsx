import { addDays } from "@hr/core";
import { asc, ne } from "drizzle-orm";
import { db } from "@/db/client";
import { employees } from "@/db/schema";
import { AdminError } from "@/lib/admin";
import { checked, Notice, num, saveAndReturn, text } from "@/lib/form";
import { canDecide, decideRequest, describeRequest, KIND_LABEL, LEAVE_TYPES, listRequests, revokeRequest, sendRequest, todayFor } from "@/lib/requests";
import { requireStaff } from "@/lib/session";

export const dynamic = "force-dynamic";

async function decide(form: FormData) {
  "use server";
  const me = await requireStaff();
  const approve = text(form, "decision") === "approve";
  await saveAndReturn(
    "/requests",
    () => decideRequest({ employeeId: me.employeeId, role: me.role }, text(form, "requestId"), approve, text(form, "note")),
    approve ? "Approved. The timesheet now shows it." : "Turned down. The person sees your note in the app.",
  );
}

async function undo(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  await saveAndReturn("/requests", () => revokeRequest({ employeeId: me.employeeId, role: me.role }, text(form, "requestId"), text(form, "note")), "Undone.");
}

async function fileFor(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  const kind = text(form, "kind");
  const base = { kind, dateFrom: text(form, "dateFrom"), reason: text(form, "reason") };
  const input =
    kind === "leave"
      ? { ...base, dateTo: text(form, "dateTo") || undefined, leaveType: text(form, "leaveType"), part: text(form, "part") }
      : kind === "work_from_home"
        ? { ...base, dateTo: text(form, "dateTo") || undefined, part: text(form, "part") }
        : kind === "overtime"
          ? { ...base, minutes: num(form, "minutes") }
          : { ...base, time: text(form, "time"), direction: text(form, "direction") };
  const approveNow = checked(form, "approveNow");
  await saveAndReturn(
    "/requests",
    async () => {
      const actor = { employeeId: me.employeeId, role: me.role };
      if (approveNow && text(form, "employeeId") === me.employeeId)
        throw new AdminError("You cannot approve your own request. Untick \"Approve straight away\" to send it for a decision.");
      const sent = await sendRequest(text(form, "employeeId"), input, actor);
      if (approveNow) await decideRequest(actor, sent.request.id, true, "Filed and approved by HR");
    },
    approveNow ? "Sent and approved." : "Sent. It is waiting for a decision.",
  );
}

const STATUS_CHIP: Record<string, [string, string]> = {
  pending: ["warn", "Waiting"],
  approved: ["good", "Approved"],
  rejected: ["bad", "Turned down"],
  cancelled: ["quiet", "Withdrawn or undone"],
};

export default async function RequestsPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const me = await requireStaff();
  const actor = { employeeId: me.employeeId, role: me.role };
  const isHr = me.role === "hr" || me.role === "admin";
  const params = await searchParams;
  const today = await todayFor(me.employeeId);

  const all = await listRequests({ from: addDays(today, -60), limit: 300 });
  // Managers see their own team's requests; HR and admins see everyone's.
  const visible = isHr ? all : all.filter((r) => r.managerId === me.employeeId || r.approverId === me.employeeId);
  const waiting = visible.filter((r) => r.status === "pending" && canDecide(actor, r, r.managerId));
  const others = visible.filter((r) => r.status === "pending" && !canDecide(actor, r, r.managerId));
  const decided = visible.filter((r) => r.status !== "pending");
  const people = isHr ? await db.select().from(employees).where(ne(employees.status, "terminated")).orderBy(asc(employees.fullName)) : [];

  return (
    <>
      <h2>Requests</h2>
      <p className="sub">
        Leave, work from home, overtime and missed check-in fixes. Each person&apos;s manager decides, and HR can decide
        any request. Approved requests change the timesheet; nothing else does.
      </p>
      <Notice ok={params.ok} error={params.error} />

      <div className="cards">
        <div className="card"><div className="n">{waiting.length}</div><div className="l">Waiting for you</div></div>
        <div className="card"><div className="n">{decided.filter((r) => r.status === "approved").length}</div><div className="l">Approved, last 60 days</div></div>
      </div>

      <div className="section">
        <h3>Waiting for you</h3>
        {waiting.length === 0 ? (
          <p className="muted">Nothing to decide.</p>
        ) : (
          <table className="wrap">
            <thead>
              <tr><th>Person</th><th>Request</th><th>Reason</th><th>Sent</th><th>Decision</th></tr>
            </thead>
            <tbody>
              {waiting.map((r) => (
                <tr key={r.id}>
                  <td>{r.employeeName} <span className="muted">{r.employeeCode}</span></td>
                  <td><strong>{KIND_LABEL[r.kind]}</strong><br />{describeRequest(r)}</td>
                  <td>{r.reason}</td>
                  <td className="muted">{r.createdAt.toISOString().slice(0, 10)}</td>
                  <td>
                    <form action={decide} className="inline">
                      <input type="hidden" name="requestId" value={r.id} />
                      <input type="text" name="note" placeholder="Note (needed to turn down)" style={{ width: 190 }} />
                      <button className="primary" name="decision" value="approve">Approve</button>
                      <button className="danger" name="decision" value="reject">Turn down</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {others.length > 0 && (
        <div className="section">
          <h3>Waiting for someone else</h3>
          <table className="wrap">
            <tbody>
              {others.map((r) => (
                <tr key={r.id}>
                  <td>{r.employeeName}</td>
                  <td>{describeRequest(r)}</td>
                  <td className="muted">{r.employeeId === me.employeeId ? "Your own request: your manager or HR decides" : "Another manager decides"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="section">
        <h3>Decided in the last 60 days</h3>
        {decided.length === 0 ? (
          <p className="muted">Nothing yet.</p>
        ) : (
          <table className="wrap">
            <thead>
              <tr><th>Person</th><th>Request</th><th>Status</th><th>Decided by</th><th>Note</th>{isHr && <th />}</tr>
            </thead>
            <tbody>
              {decided.map((r) => {
                const [cls, label] = STATUS_CHIP[r.status]!;
                return (
                  <tr key={r.id}>
                    <td>{r.employeeName}</td>
                    <td>{describeRequest(r)}</td>
                    <td><span className={`chip ${cls}`}>{label}</span></td>
                    <td className="muted">{r.deciderName ?? ""}</td>
                    <td className="muted">{r.decisionNote ?? ""}</td>
                    {isHr && (
                      <td>
                        {r.status === "approved" && r.kind !== "correction" && (
                          <form action={undo} className="inline">
                            <input type="hidden" name="requestId" value={r.id} />
                            <input type="text" name="note" placeholder="Why" required minLength={3} style={{ width: 140 }} />
                            <button className="danger">Undo</button>
                          </form>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {isHr && (
        <form action={fileFor} className="section">
          <h3>Send a request for someone</h3>
          <p className="sub">For people who cannot use the app, or a fix HR has checked. Only the fields for the chosen kind are used.</p>
          <div className="fields">
            <label>
              Person
              <select name="employeeId" required>
                {people.map((p) => <option key={p.id} value={p.id}>{p.fullName} ({p.code})</option>)}
              </select>
            </label>
            <label>
              Kind
              <select name="kind" defaultValue="leave">
                {Object.entries(KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <label>
              Date (first day)
              <input type="date" name="dateFrom" required defaultValue={today} />
            </label>
            <label>
              Last day (leave or WFH)
              <input type="date" name="dateTo" />
            </label>
            <label>
              Leave type
              <select name="leaveType" defaultValue="annual">
                {Object.entries(LEAVE_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <label>
              Whole or half day
              <select name="part" defaultValue="full">
                <option value="full">Whole day</option>
                <option value="first_half">First half</option>
                <option value="second_half">Second half</option>
              </select>
            </label>
            <label>
              Overtime minutes
              <input type="number" name="minutes" min={15} max={720} step={15} placeholder="120" />
            </label>
            <label>
              Fix: time
              <input type="text" name="time" placeholder="08:05" />
            </label>
            <label>
              Fix: which punch
              <select name="direction" defaultValue="in">
                <option value="in">Check-in</option>
                <option value="out">Check-out</option>
              </select>
            </label>
            <label>
              Reason
              <input type="text" name="reason" required minLength={3} maxLength={500} />
            </label>
            <label className="check">
              <input type="checkbox" name="approveNow" /> Approve straight away
            </label>
          </div>
          <div className="actions">
            <button className="primary">Send request</button>
          </div>
        </form>
      )}
    </>
  );
}
