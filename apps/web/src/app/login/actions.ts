"use server";

import { redirect } from "next/navigation";
import {
  changePassword,
  checkPassword,
  checkTotp,
  createSession,
  endAllSessions,
  passMfa,
  recordLogin,
} from "@/lib/accounts";
import { currentSession, requestMeta, setSessionCookie } from "@/lib/session";

export async function login(formData: FormData) {
  const email = String(formData.get("email") ?? "");
  const password = String(formData.get("password") ?? "");
  const result = await checkPassword(email, password);
  if (!result.ok) redirect(`/login?error=${result.reason}`);
  const meta = await requestMeta();
  const token = await createSession(result.accountId, !result.needsMfa, meta);
  await setSessionCookie(token);
  if (result.needsMfa) redirect("/login/code");
  await recordLogin(result.accountId, result.employeeId, meta.ip);
  redirect(result.mustChangePassword ? "/login/password" : "/");
}

export async function submitCode(formData: FormData) {
  const session = await currentSession();
  if (!session) redirect("/login");
  const code = String(formData.get("code") ?? "").replace(/\s+/g, "");
  if (!(await checkTotp(session.accountId, code))) redirect("/login/code?error=1");
  await passMfa(session.sessionId);
  await recordLogin(session.accountId, session.employeeId, (await requestMeta()).ip);
  redirect(session.mustChangePassword ? "/login/password" : "/");
}

export async function setNewPassword(formData: FormData) {
  const session = await currentSession();
  if (!session) redirect("/login");
  if (session.mfaRequired && !session.mfaPassed) redirect("/login/code");
  const password = String(formData.get("password") ?? "");
  if (password !== String(formData.get("confirm") ?? "")) redirect("/login/password?error=match");
  const problem = await changePassword(session.accountId, password);
  if (problem) redirect(`/login/password?error=${encodeURIComponent(problem)}`);
  await endAllSessions(session.accountId, session.sessionId);
  redirect("/");
}
