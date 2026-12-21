/** Small helpers for server actions that save a settings form. */
import { redirect } from "next/navigation";
import { AdminError } from "./admin";

export const text = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
export const checked = (form: FormData, key: string) => form.get(key) === "on";

/** Turn a form field into a number, or NaN when empty, so validation can name the field. */
export const num = (form: FormData, key: string) => {
  const v = text(form, key);
  return v === "" ? Number.NaN : Number(v);
};

/**
 * Run a change, then go back to the page with a success or error note. Only expected
 * validation and permission messages are shown; anything else is a real error.
 */
export async function saveAndReturn(path: string, change: () => Promise<unknown>, okMessage = "Saved.") {
  let note: string;
  try {
    await change();
    note = `ok=${encodeURIComponent(okMessage)}`;
  } catch (error) {
    if (!(error instanceof AdminError)) throw error;
    note = `error=${encodeURIComponent(error.message)}`;
  }
  redirect(`${path}${path.includes("?") ? "&" : "?"}${note}`);
}

export function Notice({ ok, error, warn }: { ok?: string; error?: string; warn?: string }) {
  if (warn) return <p className="notice warn" role="status">{warn}</p>;
  if (error) return <p className="notice bad" role="alert">{error}</p>;
  if (ok) return <p className="notice good" role="status">{ok}</p>;
  return null;
}
