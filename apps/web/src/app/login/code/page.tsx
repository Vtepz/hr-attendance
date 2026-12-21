import { redirect } from "next/navigation";
import QRCode from "qrcode";
import { beginTotpSetup } from "@/lib/accounts";
import { currentSession } from "@/lib/session";
import { submitCode } from "../actions";

export const dynamic = "force-dynamic";

export default async function CodePage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const session = await currentSession();
  if (!session) redirect("/login");
  if (session.mfaPassed) redirect("/");
  const { error } = await searchParams;

  // First time: show a QR code to add the account to an authenticator app.
  const setup = session.totpEnabled ? null : await beginTotpSetup(session.accountId);
  const qr = setup ? await QRCode.toDataURL(setup.uri, { margin: 1, width: 200 }) : null;

  return (
    <div className="auth">
      <form action={submitCode}>
        <h1>{setup ? "Turn on two-step sign-in" : "Enter your code"}</h1>
        {setup && (
          <>
            <p className="muted">
              HR and admin accounts need a code from an authenticator app (Google Authenticator, Microsoft Authenticator,
              1Password). Scan this with the app, then enter the 6-digit code it shows.
            </p>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={qr!} alt="QR code for the authenticator app" width={200} height={200} />
            <p className="muted">Can&apos;t scan? Enter this key in the app:</p>
            <code>{setup.secret}</code>
          </>
        )}
        {!setup && <p className="muted">Open your authenticator app and enter the 6-digit code for HR Attendance.</p>}
        <label>
          6-digit code
          <input name="code" inputMode="numeric" pattern="[0-9 ]{6,7}" autoComplete="one-time-code" required autoFocus />
        </label>
        {error && <p className="error">That code did not work. Codes change every 30 seconds and each one works once.</p>}
        <button className="primary">Continue</button>
      </form>
    </div>
  );
}
