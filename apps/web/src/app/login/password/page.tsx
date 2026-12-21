import { redirect } from "next/navigation";
import { MIN_PASSWORD_LENGTH } from "@/lib/accounts";
import { currentSession } from "@/lib/session";
import { setNewPassword } from "../actions";

export default async function PasswordPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const session = await currentSession();
  if (!session) redirect("/login");
  if (session.mfaRequired && !session.mfaPassed) redirect("/login/code");
  const { error } = await searchParams;
  return (
    <div className="auth">
      <form action={setNewPassword}>
        <h1>{session.mustChangePassword ? "Choose your own password" : "Change password"}</h1>
        <p className="muted">At least {MIN_PASSWORD_LENGTH} characters. A short sentence is easy to remember and hard to guess.</p>
        <label>
          New password
          <input type="password" name="password" autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} required autoFocus />
        </label>
        <label>
          Repeat it
          <input type="password" name="confirm" autoComplete="new-password" required />
        </label>
        {error && <p className="error">{error === "match" ? "The two passwords are different." : error}</p>}
        <button className="primary">Save password</button>
      </form>
    </div>
  );
}
