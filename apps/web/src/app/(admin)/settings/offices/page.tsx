import { asc } from "drizzle-orm";
import { db } from "@/db/client";
import { branches } from "@/db/schema";
import { updateCheckInPolicy } from "@/lib/admin";
import { checked, Notice, num, saveAndReturn, text } from "@/lib/form";
import { requireStaff } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Room for this many new office areas under the existing ones. */
const SPARE_AREAS = 2;

async function savePolicy(form: FormData) {
  "use server";
  const me = await requireStaff(["hr", "admin"]);
  const branchId = text(form, "branchId");
  const rows = Number(text(form, "areaRows")) || 0;
  const geofences: Array<{ name: string; latitude: number; longitude: number; radiusMeters: number }> = [];
  for (let i = 0; i < rows; i++) {
    const name = text(form, `area${i}_name`);
    const lat = text(form, `area${i}_lat`);
    const lng = text(form, `area${i}_lng`);
    const radius = text(form, `area${i}_radius`);
    if (!name && !lat && !lng && !radius) continue; // empty spare row
    geofences.push({ name, latitude: num(form, `area${i}_lat`), longitude: num(form, `area${i}_lng`), radiusMeters: num(form, `area${i}_radius`) });
  }
  const wifiBssids = text(form, "wifi")
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  await saveAndReturn(
    `/settings/offices?office=${branchId}`,
    () =>
      updateCheckInPolicy({ employeeId: me.employeeId, role: me.role }, branchId, {
        geofences,
        wifiBssids,
        locationRule: text(form, "locationRule"),
        requireSelfie: checked(form, "requireSelfie"),
        minLiveness: num(form, "minLiveness"),
        maxAccuracyMeters: num(form, "maxAccuracy"),
      }),
    "Check-in rules saved. Phones use them from their next check-in.",
  );
}

export default async function OfficesPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string; office?: string }> }) {
  const me = await requireStaff();
  const canEdit = me.role === "hr" || me.role === "admin";
  const { ok, error, office } = await searchParams;
  const offices = await db.select().from(branches).orderBy(asc(branches.code));

  return (
    <>
      <h2>Offices and check-in rules</h2>
      <p className="sub">
        Where each office&apos;s staff may check in. A check-in counts when the phone is inside an office area or on
        office Wi-Fi (or both, if you choose). Every change is saved in the audit log under your name.
      </p>
      {offices.map((b) => {
        const p = b.checkInPolicy;
        const areaRows = p.geofences.length + SPARE_AREAS;
        return (
          <form key={b.id} id={b.id} action={savePolicy} className="section">
            <h3>
              {b.name} <span className="chip quiet">{b.code}</span>
            </h3>
            <p className="sub">Time zone {b.timeZone}</p>
            {office === b.id && <Notice ok={ok} error={error} />}
            <input type="hidden" name="branchId" value={b.id} />
            <input type="hidden" name="areaRows" value={areaRows} />
            <fieldset disabled={!canEdit} style={{ border: 0, padding: 0, margin: 0 }}>
              <div className="stack">
                <label>Office areas (GPS)</label>
                <div className="panel">
                  <table className="areas">
                    <thead>
                      <tr><th>Name</th><th>Latitude</th><th>Longitude</th><th>Radius (m)</th></tr>
                    </thead>
                    <tbody>
                      {Array.from({ length: areaRows }, (_, i) => {
                        const g = p.geofences[i];
                        return (
                          <tr key={i}>
                            <td><input type="text" name={`area${i}_name`} defaultValue={g?.name ?? ""} placeholder={g ? "" : "New area"} aria-label="Area name" /></td>
                            <td><input type="number" step="any" name={`area${i}_lat`} defaultValue={g?.latitude ?? ""} aria-label="Latitude" /></td>
                            <td><input type="number" step="any" name={`area${i}_lng`} defaultValue={g?.longitude ?? ""} aria-label="Longitude" /></td>
                            <td><input type="number" step="1" name={`area${i}_radius`} defaultValue={g?.radiusMeters ?? ""} placeholder="150" aria-label="Radius in metres" /></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <span className="muted" style={{ fontSize: 12 }}>
                  Clear a row to remove that area. Tip: in Google Maps, right-click the office and click the numbers to copy them.
                </span>
                <label>
                  Office Wi-Fi addresses (BSSID), one per line
                  <textarea name="wifi" defaultValue={p.wifiBssids.join("\n")} placeholder="a4:2b:b0:11:22:33" />
                </label>
              </div>
              <div className="fields">
                <label>
                  A check-in counts when the phone is
                  <select name="locationRule" defaultValue={p.locationRule}>
                    <option value="any">In an office area OR on office Wi-Fi</option>
                    <option value="all">In an office area AND on office Wi-Fi</option>
                  </select>
                </label>
                <label>
                  Weakest GPS accepted (m)
                  <input type="number" name="maxAccuracy" min={10} max={500} defaultValue={p.maxAccuracyMeters} />
                </label>
                <label>
                  Minimum selfie liveness (0–1)
                  <input type="number" name="minLiveness" min={0} max={1} step="0.05" defaultValue={p.minLiveness} />
                </label>
                <label className="check">
                  <input type="checkbox" name="requireSelfie" defaultChecked={p.requireSelfie} /> Require a selfie at check-in
                </label>
              </div>
              {canEdit && (
                <div className="actions">
                  <button className="primary">Save {b.name}</button>
                </div>
              )}
            </fieldset>
          </form>
        );
      })}
      {!canEdit && <p className="sub">Only HR and admins can change these rules.</p>}
    </>
  );
}
