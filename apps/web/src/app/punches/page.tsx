import { desc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { branches, employees, punches } from "@/db/schema";
import { reviewPunch } from "@/lib/attendance";
import { decisionChip, FLAG_LABEL } from "@/lib/labels";

export const dynamic = "force-dynamic";

async function review(formData: FormData) {
  "use server";
  const punchId = String(formData.get("punchId"));
  const outcome = formData.get("outcome") === "valid" ? "valid" : "violation";
  const reason = String(formData.get("reason") ?? "").trim();
  if (!reason) throw new Error("A reason is required");
  const code = process.env.ADMIN_EMPLOYEE_CODE;
  if (!code) throw new Error("Set ADMIN_EMPLOYEE_CODE to the employee code of the HR reviewer");
  const [reviewer] = await db.select().from(employees).where(eq(employees.code, code));
  if (!reviewer) throw new Error("ADMIN_EMPLOYEE_CODE does not match an employee");
  await reviewPunch(punchId, reviewer.id, outcome, reason);
  revalidatePath("/punches");
}

export default async function PunchesPage() {
  const rows = await db
    .select({ p: punches, name: employees.fullName, code: employees.code, timeZone: branches.timeZone })
    .from(punches)
    .innerJoin(employees, eq(punches.employeeId, employees.id))
    .innerJoin(branches, eq(employees.branchId, branches.id))
    .orderBy(desc(punches.at))
    .limit(300);
  const pending = rows.filter((r) => r.p.decision === "review" && r.p.review === "pending");
  const refused = rows.filter((r) => r.p.decision === "reject");

  return (
    <>
      <h2>Check-ins and review</h2>
      <p className="sub">
        Every check-in is kept with the reason it was accepted, sent to review or refused. Only accepted and reviewed-valid
        check-ins count in the timesheet.
      </p>
      <div className="cards">
        <div className="card"><div className="n">{pending.length}</div><div className="l">Waiting for HR review</div></div>
        <div className="card"><div className="n">{refused.length}</div><div className="l">Refused (latest 300)</div></div>
      </div>
      <div className="panel">
        <table>
          <thead>
            <tr><th>Local time</th><th>Employee</th><th>Method</th><th>Result</th><th>Why</th><th>Place</th><th>Review</th></tr>
          </thead>
          <tbody>
            {rows.map(({ p, name, code, timeZone }) => {
              const chip = decisionChip(p.decision, p.review);
              return (
                <tr key={p.id}>
                  <td>{p.at.toLocaleString("en-GB", { timeZone, dateStyle: "short", timeStyle: "short" })}</td>
                  <td>{code} · {name}</td>
                  <td>{p.method}</td>
                  <td><span className={`chip ${chip.cls}`}>{chip.text}</span></td>
                  <td className="flags">{p.fraudFlags.map((f) => FLAG_LABEL[f]).join(", ") || "All checks passed"}</td>
                  <td>{p.matchedGeofence ?? (p.distanceMeters !== null ? `${p.distanceMeters} m from office` : p.wifiBssid ? "Office Wi-Fi" : "")}</td>
                  <td>
                    {p.decision === "review" && p.review === "pending" ? (
                      <form action={review} className="inline">
                        <input type="hidden" name="punchId" value={p.id} />
                        <input type="text" name="reason" placeholder="Reason" required />
                        <button className="primary" name="outcome" value="valid">Valid</button>
                        <button className="danger" name="outcome" value="violation">Violation</button>
                      </form>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
