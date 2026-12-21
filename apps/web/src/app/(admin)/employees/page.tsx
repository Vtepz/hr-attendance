import { and, asc, eq } from "drizzle-orm";
import Link from "next/link";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { branches, deviceBindings, employees, positions, units } from "@/db/schema";
import { AdminError, createEmployee } from "@/lib/admin";
import { Notice, text } from "@/lib/form";
import { requireStaff } from "@/lib/session";

export const dynamic = "force-dynamic";

async function add(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  let created: { id: string } | null = null;
  let error = "";
  try {
    created = await createEmployee(
      { employeeId: me.employeeId, role: me.role },
      {
        code: text(form, "code"),
        fullName: text(form, "fullName"),
        branchId: text(form, "branchId"),
        unitId: text(form, "unitId"),
        positionId: text(form, "positionId"),
        managerId: text(form, "managerId"),
        role: text(form, "role"),
        status: text(form, "status"),
        startDate: text(form, "startDate"),
      },
    );
  } catch (e) {
    if (!(e instanceof AdminError)) throw e;
    error = e.message;
  }
  // Straight to the new person, where HR can give them a phone app code.
  redirect(created ? `/employees/${created.id}?ok=${encodeURIComponent("Employee added. Give them a phone app code below.")}` : `/employees?error=${encodeURIComponent(error)}`);
}

export default async function EmployeesPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const me = await requireStaff();
  const canEdit = me.role === "hr" || me.role === "admin";
  const { ok, error } = await searchParams;
  const offices = await db.select().from(branches).orderBy(asc(branches.code));
  const unitList = await db.select().from(units).orderBy(asc(units.name));
  const positionList = await db.select().from(positions).orderBy(asc(positions.name));
  const rows = await db
    .select({
      e: employees,
      branch: branches.name,
      unit: units.name,
      position: positions.name,
      phone: deviceBindings.model,
    })
    .from(employees)
    .innerJoin(branches, eq(employees.branchId, branches.id))
    .leftJoin(units, eq(employees.unitId, units.id))
    .leftJoin(positions, eq(employees.positionId, positions.id))
    .leftJoin(deviceBindings, and(eq(deviceBindings.employeeId, employees.id), eq(deviceBindings.active, true)))
    .orderBy(employees.code);

  const mismatched = rows.filter((r) => r.unit && r.branch && !r.unit.toLowerCase().includes(r.branch.split(" ")[0]!.toLowerCase()));

  return (
    <>
      <h2>Employees and phones</h2>
      <p className="sub">
        One registered phone per person; the database refuses a phone that already belongs to someone else. Personal
        contact details stay in the HR profile and are not listed here.
      </p>
      <Notice ok={ok} error={error} />
      {mismatched.length > 0 && (
        <p className="sub">
          <span className="chip warn">Check</span> {mismatched.length} people have a unit name that does not match their
          office. Make sure office and unit are both right, because the office decides time zone and holidays.
        </p>
      )}
      <div className="panel">
        <table>
          <thead>
            <tr><th>Code</th><th>Name</th><th>Office</th><th>Unit</th><th>Position</th><th>Role</th><th>Status</th><th>Phone</th><th>App sign-in</th></tr>
          </thead>
          <tbody>
            {rows.map(({ e, branch, unit, position, phone }) => (
              <tr key={e.id}>
                <td>{e.code}</td>
                <td><Link href={`/employees/${e.id}`}>{e.fullName}</Link></td>
                <td>{branch}</td>
                <td>{unit ?? ""}</td>
                <td>{position ?? ""}</td>
                <td>{e.role}</td>
                <td>{e.status}</td>
                <td>{phone ? <span className="chip good">{phone}</span> : <span className="chip quiet">None</span>}</td>
                <td>{e.appTokenHash ? <span className="chip good">Set up</span> : <span className="chip quiet">Not yet</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canEdit && (
        <form action={add} className="section" style={{ marginTop: 18 }}>
          <h3>Add an employee</h3>
          <p className="sub">The office decides their time zone, holidays and check-in rules.</p>
          <div className="fields">
            <label>
              Employee code
              <input type="text" name="code" required placeholder="VN014" maxLength={20} />
            </label>
            <label>
              Full name
              <input type="text" name="fullName" required maxLength={120} />
            </label>
            <label>
              Office
              <select name="branchId" required>
                {offices.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </label>
            <label>
              Team
              <select name="unitId" defaultValue="">
                <option value="">None</option>
                {unitList.map((u) => (
                  <option key={u.id} value={u.id}>{u.name}</option>
                ))}
              </select>
            </label>
            <label>
              Position
              <select name="positionId" defaultValue="">
                <option value="">None</option>
                {positionList.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
            <label>
              Manager
              <select name="managerId" defaultValue="">
                <option value="">None</option>
                {rows
                  .filter((r) => r.e.status !== "terminated")
                  .map(({ e }) => (
                    <option key={e.id} value={e.id}>{e.fullName}</option>
                  ))}
              </select>
            </label>
            <label>
              Role
              <select name="role" defaultValue="employee">
                <option value="employee">Employee</option>
                <option value="manager">Manager</option>
                {me.role === "admin" && <option value="hr">HR</option>}
                {me.role === "admin" && <option value="admin">Admin</option>}
              </select>
            </label>
            <label>
              Status
              <select name="status" defaultValue="probation">
                <option value="probation">Probation</option>
                <option value="active">Active</option>
              </select>
            </label>
            <label>
              Start date
              <input type="date" name="startDate" required />
            </label>
          </div>
          <div className="actions">
            <button className="primary">Add employee</button>
          </div>
        </form>
      )}
    </>
  );
}
