"use server";

import { headers } from "next/headers";
import { AdminError, createStaffSignIn, issueAppCode, releasePhone, setSignInDisabled, updateEmployee } from "@/lib/admin";
import { saveAndReturn, text } from "@/lib/form";
import { requireStaff } from "@/lib/session";

export type SecretResult = { secret: string; extra?: string } | { error: string } | null;

async function actor(roles: string[] = ["hr", "admin"]) {
  const me = await requireStaff(roles);
  return { employeeId: me.employeeId, role: me.role };
}

export async function saveEmployee(form: FormData) {
  const id = text(form, "employeeId");
  const me = await actor();
  await saveAndReturn(`/employees/${id}`, () =>
    updateEmployee(me, id, {
      fullName: text(form, "fullName"),
      branchId: text(form, "branchId"),
      unitId: text(form, "unitId"),
      positionId: text(form, "positionId"),
      managerId: text(form, "managerId"),
      role: text(form, "role"),
      status: text(form, "status"),
      endDate: text(form, "endDate"),
    }),
  );
}

export async function freePhone(form: FormData) {
  const id = text(form, "employeeId");
  const me = await actor();
  await saveAndReturn(`/employees/${id}`, () => releasePhone(me, id, text(form, "reason")), "Phone released. They can now register their new phone in the app.");
}

export async function toggleSignIn(form: FormData) {
  const id = text(form, "employeeId");
  const me = await actor(["admin"]);
  const disable = text(form, "disable") === "1";
  await saveAndReturn(`/employees/${id}`, () => setSignInDisabled(me, id, disable), disable ? "Sign-in turned off." : "Sign-in turned back on.");
}

/** One-time secrets come back to the page directly, never through the URL. */
export async function newAppCode(_prev: SecretResult, form: FormData): Promise<SecretResult> {
  try {
    const secret = await issueAppCode(await actor(), text(form, "employeeId"));
    const h = await headers();
    const host = h.get("x-forwarded-host") ?? h.get("host") ?? "";
    const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
    return { secret, extra: `${proto}://${host}` };
  } catch (e) {
    if (e instanceof AdminError) return { error: e.message };
    throw e;
  }
}

export async function newSignIn(_prev: SecretResult, form: FormData): Promise<SecretResult> {
  try {
    const secret = await createStaffSignIn(await actor(), text(form, "employeeId"), text(form, "email"));
    return { secret };
  } catch (e) {
    if (e instanceof AdminError) return { error: e.message };
    throw e;
  }
}
