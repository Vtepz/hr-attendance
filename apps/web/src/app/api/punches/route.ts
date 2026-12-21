import { z } from "zod";
import { employeeFromRequest } from "@/lib/auth";
import { recordPunch } from "@/lib/attendance";

const PunchBody = z.object({
  /** Device clock time; the server also stores when it received the punch. */
  at: z.iso.datetime({ offset: true }),
  method: z.enum(["mobile", "kiosk"]),
  deviceId: z.string().min(4).max(200),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  accuracyMeters: z.number().min(0).optional(),
  mockLocation: z.boolean().optional(),
  wifiBssid: z
    .string()
    .regex(/^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/)
    .optional(),
  livenessScore: z.number().min(0).max(1).optional(),
});

/** Allowed gap between the phone's clock and the server's (offline punches are sent later, up to 72 h). */
const MAX_FUTURE_MS = 2 * 60_000;
const MAX_PAST_MS = 72 * 3600_000;

export async function POST(request: Request) {
  const employee = await employeeFromRequest(request);
  if (!employee) return Response.json({ error: "Sign in again in the app." }, { status: 401 });

  const parsed = PunchBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid check-in data", issues: parsed.error.issues }, { status: 400 });

  const at = new Date(parsed.data.at);
  const drift = at.getTime() - Date.now();
  if (drift > MAX_FUTURE_MS || -drift > MAX_PAST_MS)
    return Response.json({ error: "The phone's clock is wrong. Set it to automatic time and try again." }, { status: 400 });

  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  const { id, verdict } = await recordPunch(employee, { ...parsed.data, at }, ip);
  const message =
    verdict.decision === "accept"
      ? "Checked in."
      : verdict.decision === "review"
        ? "Saved. HR will review this check-in."
        : "Check-in refused.";
  return Response.json({ id, decision: verdict.decision, flags: verdict.flags, message }, { status: 201 });
}
