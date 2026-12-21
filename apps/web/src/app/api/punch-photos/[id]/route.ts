import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { auditLog, punchPhotos } from "@/db/schema";
import { requireStaff } from "@/lib/session";

/** A check-in selfie, for staff only. Every view is logged. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await requireStaff();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return new Response("Not found", { status: 404 });
  const [photo] = await db.select().from(punchPhotos).where(eq(punchPhotos.punchId, id));
  if (!photo) return new Response("Not found", { status: 404 });
  await db.insert(auditLog).values({ actorId: me.employeeId, action: "punch.photo.view", entity: "punch", entityId: id });
  return new Response(new Uint8Array(photo.jpeg), {
    headers: { "content-type": "image/jpeg", "cache-control": "private, no-store" },
  });
}
