import { AdminError } from "@/lib/admin";
import { employeeFromRequest } from "@/lib/auth";
import { cancelRequest } from "@/lib/requests";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const employee = await employeeFromRequest(request);
  if (!employee) return Response.json({ error: "Sign in again in the app." }, { status: 401 });
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: "Request not found." }, { status: 404 });
  try {
    await cancelRequest(employee.id, id);
    return Response.json({ status: "cancelled" });
  } catch (error) {
    if (error instanceof AdminError) return Response.json({ error: error.message }, { status: 422 });
    throw error;
  }
}
