import { addDays, toLocalDate } from "@hr/core";
import { employeeFromRequest } from "@/lib/auth";
import { AdminError } from "@/lib/admin";
import { describeRequest, listRequests, sendRequest } from "@/lib/requests";

/** The signed-in employee's own requests: everything waiting, and the last 60 days of the rest. */
export async function GET(request: Request) {
  const employee = await employeeFromRequest(request);
  if (!employee) return Response.json({ error: "Sign in again in the app." }, { status: 401 });
  const rows = await listRequests({ employeeId: employee.id, from: addDays(toLocalDate(new Date(), "UTC"), -60), limit: 100 });
  return Response.json({
    requests: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      summary: describeRequest(r),
      reason: r.reason,
      status: r.status,
      decisionNote: r.decisionNote,
      sentAt: r.createdAt,
    })),
  });
}

/** Send a request. The employee comes from the app token, never from the body. */
export async function POST(request: Request) {
  const employee = await employeeFromRequest(request);
  if (!employee) return Response.json({ error: "Sign in again in the app." }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return Response.json({ error: "Invalid request" }, { status: 400 });
  try {
    const sent = await sendRequest(employee.id, body, { employeeId: employee.id, role: employee.role });
    return Response.json(
      {
        id: sent.request.id,
        summary: describeRequest(sent.request),
        workdays: sent.workdays,
        overtimeLeft: sent.overtime?.remaining ?? null,
        waitingFor: sent.request.approverId ? "your manager" : "HR",
      },
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof AdminError) return Response.json({ error: (error as Error).message }, { status: 422 });
    throw error;
  }
}
