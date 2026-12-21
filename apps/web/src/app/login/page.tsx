import { login } from "./actions";

const ERRORS: Record<string, string> = {
  invalid: "Wrong email or password.",
  locked: "Too many wrong passwords. The account is locked for 15 minutes.",
  disabled: "This account is turned off. Ask an admin.",
  not_staff: "This account cannot open the admin.",
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  return (
    <div className="auth">
      <form action={login}>
        <h1>Sign in to HR Attendance</h1>
        <label>
          Work email
          <input type="email" name="email" autoComplete="username" required autoFocus />
        </label>
        <label>
          Password
          <input type="password" name="password" autoComplete="current-password" required />
        </label>
        {error && <p className="error">{ERRORS[error] ?? "Sign-in failed."}</p>}
        <button className="primary">Sign in</button>
      </form>
    </div>
  );
}
