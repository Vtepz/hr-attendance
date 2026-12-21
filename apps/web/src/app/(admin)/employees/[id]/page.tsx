import { and, asc, desc, eq, or } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/db/client";
import { auditLog, branches, deviceBindings, employees, positions, units, userAccounts } from "@/db/schema";
import { Notice } from "@/lib/form";
import { requireStaff } from "@/lib/session";
import { freePhone, saveEmployee, toggleSignIn } from "./actions";
import { AppCodeForm, SignInForm } from "./secret-forms";

export const dynamic = "force-dynamic";

const ACTION_LABEL: Record<string, string> = {
  "employee.create": "Added",
  "employee.update": "Details changed",
  "employee.offboard": "Left: app code, phone and sign-in turned off",
  "employee.app_code.issue": "App code made",
  "employee.app_code.replace": "App code replaced",
  "device.bind": "Phone registered",
  "device.release": "Phone released",
  "account.create": "Web sign-in created",
  "account.disable": "Web sign-in turned off",
  "account.enable": "Web sign-in turned on",
  "login.success": "Signed in",
  "login.failed": "Wrong password",
  "login.locked": "Locked after wrong passwords",
  "password.change": "Password changed",
  "mfa.enable": "Two-step code turned on",
};

export default async function EmployeePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ ok?: string; error?: string }>;
}) {
  const me = await requireStaff();
  const canEdit = me.role === "hr" || me.role === "admin";
  const { id } = await params;
  const { ok, error } = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();

  const [e] = await db.select().from(employees).where(eq(employees.id, id));
  if (!e) notFound();
  const privileged = e.role === "hr" || e.role === "admin";
  const canEditThis = canEdit && (!privileged || me.role === "admin");
  const left = e.status === "terminated";

  const [offices, unitList, positionList, people, [phone], [account]] = await Promise.all([
    db.select().from(branches).orderBy(asc(branches.code)),
    db.select().from(units).orderBy(asc(units.name)),
    db.select().from(positions).orderBy(asc(positions.name)),
    db.select({ id: employees.id, fullName: employees.fullName, status: employees.status }).from(employees).orderBy(asc(employees.fullName)),
    db.select().from(deviceBindings).where(and(eq(deviceBindings.employeeId, id), eq(deviceBindings.active, true))),
    db.select().from(userAccounts).where(eq(userAccounts.employeeId, id)),
  ]);
  const history = await db
    .select({ at: auditLog.at, action: auditLog.action, reason: auditLog.reason, by: employees.fullName })
    .from(auditLog)
    .leftJoin(employees, eq(auditLog.actorId, employees.id))
    .where(
      or(
        and(eq(auditLog.entity, "employee"), eq(auditLog.entityId, id)),
        account ? and(eq(auditLog.entity, "user_account"), eq(auditLog.entityId, account.id)) : undefined,
      ),
    )
    .orderBy(desc(auditLog.at))
    .limit(30);
  const staffRole = e.role === "manager" || e.role === "hr" || e.role === "admin";

  return (
    <>
      <p className="sub" style={{ marginBottom: 6 }}>
        <Link href="/employees">← Employees and phones</Link>
      </p>
      <h2>
        {e.fullName} <span className="chip quiet">{e.code}</span> {left && <span className="chip bad">Left</span>}
      </h2>
      <p className="sub">Started {e.startDate}{e.endDate ? `, last day ${e.endDate}` : ""}</p>
      <Notice ok={ok} error={error} />

      <form action={saveEmployee} className="section">
        <h3>Details</h3>
        {canEdit && !canEditThis && <p className="sub">Only an admin can change an HR or admin person.</p>}
        <input type="hidden" name="employeeId" value={e.id} />
        <fieldset disabled={!canEditThis} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="fields">
            <label>
              Full name
              <input type="text" name="fullName" defaultValue={e.fullName} required maxLength={120} />
            </label>
            <label>
              Office
              <select name="branchId" defaultValue={e.branchId}>
                {offices.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </label>
            <label>
              Team
              <select name="unitId" defaultValue={e.unitId ?? ""}>
                <option value="">None</option>
                {unitList.map((u) => (
                  <option key={u.id} value={u.id}>{u.name}</option>
                ))}
              </select>
            </label>
            <label>
              Position
              <select name="positionId" defaultValue={e.positionId ?? ""}>
                <option value="">None</option>
                {positionList.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
            <label>
              Manager
              <select name="managerId" defaultValue={e.managerId ?? ""}>
                <option value="">None</option>
                {people
                  .filter((p) => p.id !== e.id && (p.status !== "terminated" || p.id === e.managerId))
                  .map((p) => (
                    <option key={p.id} value={p.id}>{p.fullName}</option>
                  ))}
              </select>
            </label>
            <label>
              Role
              <select name="role" defaultValue={e.role}>
                <option value="employee">Employee</option>
                <option value="manager">Manager</option>
                {(me.role === "admin" || e.role === "hr") && <option value="hr">HR</option>}
                {(me.role === "admin" || e.role === "admin") && <option value="admin">Admin</option>}
              </select>
            </label>
            <label>
              Status
              <select name="status" defaultValue={e.status}>
                <option value="probation">Probation</option>
                <option value="active">Active</option>
                <option value="on_leave">On long leave</option>
                <option value="terminated">Left the company</option>
              </select>
            </label>
            <label>
              Last working day (needed when they leave)
              <input type="date" name="endDate" defaultValue={e.endDate ?? ""} />
            </label>
          </div>
          {canEditThis && (
            <div className="actions">
              <button className="primary">Save details</button>
              <span className="muted" style={{ fontSize: 12 }}>
                Choosing &quot;Left the company&quot; also turns off their app code, phone and web sign-in.
              </span>
            </div>
          )}
        </fieldset>
      </form>

      <div className="section">
        <h3>Phone check-in</h3>
        <p className="sub">
          Each person checks in from one registered phone, and a phone can belong to only one person.
        </p>
        <p style={{ fontSize: 14 }}>
          Registered phone:{" "}
          {phone ? <span className="chip good">{phone.model ?? "Phone"} since {phone.createdAt.toISOString().slice(0, 10)}</span> : <span className="chip quiet">None</span>}
          {"  "}App code:{" "}
          {e.appTokenHash ? <span className="chip good">Set up</span> : <span className="chip quiet">Not yet</span>}
        </p>
        {canEdit && !left && (
          <>
            {phone && (
              <form action={freePhone} className="inline" style={{ margin: "12px 0" }}>
                <input type="hidden" name="employeeId" value={e.id} />
                <input type="text" name="reason" placeholder="Why (e.g. lost phone, new phone)" required minLength={3} style={{ width: 280 }} />
                <button className="danger">Release this phone</button>
              </form>
            )}
            <AppCodeForm employeeId={e.id} hasCode={Boolean(e.appTokenHash)} />
          </>
        )}
      </div>

      {staffRole && (
        <div className="section">
          <h3>Web admin sign-in</h3>
          {account ? (
            <>
              <p style={{ fontSize: 14 }}>
                {account.email}{" "}
                {account.disabled ? <span className="chip bad">Off</span> : <span className="chip good">On</span>}{" "}
                {account.totpEnabled ? <span className="chip info">Two-step code on</span> : <span className="chip quiet">No two-step code yet</span>}{" "}
                <span className="muted">
                  Last sign-in {account.lastLoginAt ? account.lastLoginAt.toISOString().slice(0, 16).replace("T", " ") + " UTC" : "never"}
                </span>
              </p>
              {me.role === "admin" && e.id !== me.employeeId && !left && (
                <form action={toggleSignIn} className="inline">
                  <input type="hidden" name="employeeId" value={e.id} />
                  <input type="hidden" name="disable" value={account.disabled ? "0" : "1"} />
                  <button className={account.disabled ? "" : "danger"}>{account.disabled ? "Turn sign-in back on" : "Turn sign-in off"}</button>
                </form>
              )}
            </>
          ) : canEditThis && !left ? (
            <SignInForm employeeId={e.id} />
          ) : (
            <p className="sub">No web sign-in.</p>
          )}
        </div>
      )}

      <div className="section">
        <h3>History</h3>
        <p className="sub">Changes to this person, from the audit log, newest first.</p>
        {history.length === 0 ? (
          <p className="muted">Nothing recorded yet.</p>
        ) : (
          <table>
            <tbody>
              {history.map((h, i) => (
                <tr key={i}>
                  <td className="muted">{h.at.toISOString().slice(0, 16).replace("T", " ")} UTC</td>
                  <td>{ACTION_LABEL[h.action] ?? h.action}</td>
                  <td className="muted">{h.by ?? ""}</td>
                  <td className="muted">{h.reason ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
