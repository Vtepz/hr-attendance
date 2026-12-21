import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { branches, deviceBindings, employees, positions, units } from "@/db/schema";

export const dynamic = "force-dynamic";

export default async function EmployeesPage() {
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
                <td>{e.fullName}</td>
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
    </>
  );
}
