"use client";

import { useActionState } from "react";
import { newAppCode, newSignIn, type SecretResult } from "./actions";

export function AppCodeForm({ employeeId, hasCode }: { employeeId: string; hasCode: boolean }) {
  const [state, action, pending] = useActionState<SecretResult, FormData>(newAppCode, null);
  return (
    <form action={action}>
      <input type="hidden" name="employeeId" value={employeeId} />
      <div className="actions">
        <button className={hasCode ? "" : "primary"} disabled={pending}>
          {hasCode ? "Make a new app code (the old one stops working)" : "Make an app code"}
        </button>
      </div>
      {state && "error" in state && <p className="notice bad" role="alert" style={{ marginTop: 12 }}>{state.error}</p>}
      {state && "secret" in state && (
        <div className="secret" role="status">
          <strong>Give these to the employee now. The code is shown only once.</strong>
          <span>Server address</span>
          <code>{state.extra}</code>
          <span>App code</span>
          <code>{state.secret}</code>
          <span className="muted">Send it privately (in person or a direct message), never in a group chat.</span>
        </div>
      )}
    </form>
  );
}

export function SignInForm({ employeeId }: { employeeId: string }) {
  const [state, action, pending] = useActionState<SecretResult, FormData>(newSignIn, null);
  if (state && "secret" in state)
    return (
      <div className="secret" role="status">
        <strong>Sign-in created. Give them this temporary password privately; it is shown only once.</strong>
        <code>{state.secret}</code>
        <span className="muted">They choose their own password at first sign-in. HR and admins also set up a two-step code.</span>
      </div>
    );
  return (
    <form action={action}>
      <input type="hidden" name="employeeId" value={employeeId} />
      <div className="fields">
        <label>
          Work email
          <input type="email" name="email" required maxLength={200} />
        </label>
      </div>
      <div className="actions">
        <button className="primary" disabled={pending}>Create web sign-in</button>
      </div>
      {state && "error" in state && <p className="notice bad" role="alert" style={{ marginTop: 12 }}>{state.error}</p>}
    </form>
  );
}
