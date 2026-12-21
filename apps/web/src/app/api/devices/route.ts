import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { auditLog, deviceBindings } from "@/db/schema";
import { employeeFromRequest } from "@/lib/auth";

const Body = z.object({ deviceId: z.string().min(4).max(200), model: z.string().max(100).optional() });

/**
 * Register this phone for the signed-in employee. Works only when the employee has no
 * active phone yet; changing phones goes through HR, which revokes the old binding.
 * The database refuses a phone that is already bound to someone else.
 */
export async function POST(request: Request) {
  const employee = await employeeFromRequest(request);
  if (!employee) return Response.json({ error: "Sign in again in the app." }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid device data" }, { status: 400 });

  const [existing] = await db
    .select()
    .from(deviceBindings)
    .where(and(eq(deviceBindings.employeeId, employee.id), eq(deviceBindings.active, true)));
  if (existing) {
    if (existing.deviceId === parsed.data.deviceId) return Response.json({ status: "already_registered" });
    return Response.json({ error: "You already have a registered phone. Ask HR to switch it." }, { status: 409 });
  }

  try {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(deviceBindings)
        .values({ employeeId: employee.id, deviceId: parsed.data.deviceId, model: parsed.data.model })
        .returning();
      await tx.insert(auditLog).values({
        actorId: employee.id,
        action: "device.bind",
        entity: "device_binding",
        entityId: row!.id,
        after: { deviceId: row!.deviceId, model: row!.model },
      });
    });
  } catch (error) {
    if ((error as { cause?: { code?: string }; code?: string }).cause?.code === "23505" || (error as { code?: string }).code === "23505")
      return Response.json({ error: "This phone is registered to another employee." }, { status: 409 });
    throw error;
  }
  return Response.json({ status: "registered" }, { status: 201 });
}
