import { desc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { branches, employees, punchPhotos, punches } from "@/db/schema";
import { reviewPunch } from "@/lib/attendance";
import { decisionChip, FLAG_LABEL } from "@/lib/labels";
import { requireStaff } from "@/lib/session";

export const dynamic = "force-dynamic";

async function review(formData: FormData) {
  "use server";
  const punchId = String(formData.get("punchId"));
  const outcome = formData.get("outcome") === "valid" ? "valid" : "violation";
  const reason = String(formData.get("reason") ?? "").trim();
  if (!reason) throw new Error("A reason is required");
  // Only HR and admins decide, and the decision is logged under their own name.
  const me = await requireStaff(["hr", "admin"]);
  await reviewPunch(punchId, me.employeeId, outcome, reason);
  revalidatePath("/punches");
}

export default async function PunchesPage() {
  const me = await requireStaff();
  const canReview = me.role === "hr" || me.role === "admin";
  const rows = await db
    .select({ p: punches, name: employees.fullName, code: employees.code, timeZone: branches.timeZone, photo: punchPhotos.punchId })
    .from(punches)
    .leftJoin(punchPhotos, eq(punchPhotos.punchId, punches.id))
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
            <tr><th>Local time</th><th>Employee</th><th>Method</th><th>Result</th><th>Why</th><th>Place</th><th>Selfie</th><th>Review</th></tr>
          </thead>
          <tbody>
            {rows.map(({ p, name, code, timeZone, photo }) => {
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
                    {photo ? (
                      <a href={`/api/punch-photos/${p.id}`} target="_blank" rel="noreferrer">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={`/api/punch-photos/${p.id}`} alt={`Selfie of ${name}`} width={40} height={40} style={{ objectFit: "cover", borderRadius: 6 }} loading="lazy" />
                      </a>
                    ) : null}
                  </td>
                  <td>
                    {canReview && p.decision === "review" && p.review === "pending" ? (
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
