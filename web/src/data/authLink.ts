// What came back from an email link (setting a new password) that didn't work. Supabase sends the browser back to
// the site with the error in the address: in the #fragment for its default (implicit) flow, in the
// query string for the PKCE flow. Its client leaves the error there without a word, so the site
// reads it first, takes it out of the address bar and says what happened.

export interface LinkError {
  message: string;
  /** The same address without the error, for history.replaceState. */
  cleanURL: string;
}

const KEYS = ["error", "error_code", "error_description"];

export function readLinkError(href: string): LinkError | null {
  const url = new URL(href);
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  const query = url.searchParams;
  let params: URLSearchParams;
  if (KEYS.some((k) => hash.has(k))) {
    params = hash;
    url.hash = "";
  } else if (query.has("error_code") || query.has("error_description")) {
    params = new URLSearchParams(query);
    for (const k of KEYS) query.delete(k);
  } else {
    return null;
  }
  return { message: linkErrorMessage(params.get("error_code") ?? params.get("error"), params.get("error_description")), cleanURL: url.toString() };
}

export function linkErrorMessage(code: string | null, description: string | null): string {
  if (code === "otp_expired") return "That link has expired or was already used. Ask for a new one with “Forgot password”.";
  return description ? `That link didn't work (${description}). Ask for a new one with “Forgot password”.` : "That link didn't work. Ask for a new one with “Forgot password”.";
}

/** The shortest password the site accepts (Supabase's minimum is set to the same in config.toml). */
export const MIN_PASSWORD = 10;

/** Errors from setting a new password, in words that say what to do. */
export function passwordErrorMessage(e: { code?: string; status?: number; message: string }): string {
  switch (e.code) {
    case "weak_password": return `Choose a stronger password: at least ${MIN_PASSWORD} characters, and not a common one.`;
    case "same_password": return "That's your current password. Choose a new one.";
    case "session_not_found":
    case "session_expired": return "Your session ended. Ask for a new link with “Forgot password” and try again.";
    case "reauthentication_needed": return "For your security, sign in again before changing the password.";
    default: return e.message;
  }
}

/** Sign-in errors from Supabase Auth in words that say what to do. */
export function signInErrorMessage(e: { code?: string; status?: number; message: string }): string {
  switch (e.code) {
    case "invalid_credentials":
      return "That email and password don't match. Check them, or use “Forgot password” to set a new one.";
    case "email_not_confirmed":
      return "This email isn't confirmed yet. Open the confirmation link Supabase sent you, then sign in.";
    case "user_banned":
      return "This account is turned off.";
    case "email_address_not_authorized":
      return "Supabase's built-in email only sends to members of the project's team. Use that address, or set up custom SMTP in Supabase.";
    case "over_email_send_rate_limit":
    case "over_request_rate_limit":
      return "Too many attempts for now. Wait a few minutes and try again.";
    case "signup_disabled":
    case "otp_disabled":
      return "That email doesn't have a TeslaLink account, and new sign-ups are turned off.";
    default:
      return e.status === 429 ? "Too many attempts for now. Wait a few minutes and try again." : e.message;
  }
}
