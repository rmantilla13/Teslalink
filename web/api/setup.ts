// GET /api/setup: what the server still needs, for Settings › Server setup. Setting names and
// whether each is there, never their values. Shown to the owners (OWNER_EMAILS), and to anyone
// signed in until OWNER_EMAILS is set: only the owner can sign in to a new site (Supabase's built-in
// email reaches its team only), and there's nothing to protect yet.

import { PUBLIC_KEY_PATH, looksLikePublicKey } from "./_lib/partner.js";
import { loadAppKey, publicKeyFromPem } from "./_lib/vcp/keys.js";
import { guarded, json, ownerEmails, userFrom } from "./_lib/supabase.js";

const SETTINGS: { name: string; what: string; check?: (v: string) => string | null }[] = [
  { name: "SUPABASE_SERVICE_ROLE_KEY", what: "Lets the server read and write what it logs. Supabase › Project settings › API keys: the service_role key, or a secret key." },
  { name: "TOKEN_ENCRYPTION_KEY", what: "Encrypts Tesla's sign-in tokens before they're stored. 32 random bytes, base64.", check: (v) => (Buffer.from(v, "base64").length === 32 ? null : "It must be 32 random bytes in base64 (openssl rand -base64 32).") },
  { name: "CRON_SECRET", what: "Lets only Vercel's scheduler start the poller. Any long random string." },
  { name: "OWNER_EMAILS", what: "Who may link Tesla accounts and see this setup: your sign-in email (several, comma-separated)." },
  { name: "TESLA_CLIENT_ID", what: "Your app's client ID from developer.tesla.com." },
  { name: "TESLA_CLIENT_SECRET", what: "Your app's client secret from developer.tesla.com." },
  { name: "TESLA_PRIVATE_KEY", what: "Signs car commands (Controls on the Car screen). The private half of the public key this site serves, in PEM form; only needed for controls." },
  { name: "PUBLIC_ORIGIN", what: "This site's address (https://…, no trailing slash), which Tesla knows it by.", check: (v) => (/^https:\/\/[^/]+$/.test(v.replace(/\/$/, "")) ? null : "It must be https:// and the host only, like https://teslalink.vercel.app.") },
];

export async function GET(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const owners = ownerEmails();
    if (owners.length > 0 && !(user.email && owners.includes(user.email.toLowerCase()))) {
      return json({ error: "Only the site's owner sees its setup." }, 403);
    }
    const origin = process.env.PUBLIC_ORIGIN?.trim().replace(/\/$/, "") || new URL(req.url).origin;
    const served = await publicKeyState(origin);
    const settings = SETTINGS.map(({ name, what, check }) => {
      const value = process.env[name]?.trim();
      const problem = !value ? null : name === "TESLA_PRIVATE_KEY" ? commandKeyProblem(value, served.pem) : check ? check(value) : null;
      return { name, what, set: Boolean(value), problem };
    });
    return json({ settings, origin, publicKeyPath: PUBLIC_KEY_PATH, publicKey: served.state });
  });
}

/** Whether the site serves the public key Tesla downloads when it registers the domain (and the
 *  key itself, to check the private key against). */
async function publicKeyState(origin: string): Promise<{ state: "ok" | "missing" | "unreadable"; pem: string | null }> {
  try {
    const res = await fetch(`${origin}${PUBLIC_KEY_PATH}`, { signal: AbortSignal.timeout(5_000), redirect: "manual" });
    if (!res.ok) return { state: "missing", pem: null };
    const pem = await res.text();
    return looksLikePublicKey(pem) ? { state: "ok", pem } : { state: "unreadable", pem: null };
  } catch {
    return { state: "unreadable", pem: null };
  }
}

/** Whether the private key can sign commands the cars will accept: a P-256 key whose public half
 *  is the one the site serves (the one registered with Tesla and added to the cars). Never says
 *  anything about the key itself. */
function commandKeyProblem(pem: string, servedPem: string | null): string | null {
  let publicKey: Buffer;
  try {
    publicKey = loadAppKey(pem).publicKey;
  } catch {
    return "It must be a P-256 private key in PEM form (the private-key.pem the public key was made from).";
  }
  if (!servedPem) return null; // the public key line above already says what's wrong with it
  try {
    return publicKey.equals(publicKeyFromPem(servedPem)) ? null
      : "It isn't the private half of the public key this site serves, so cars would refuse its commands. Use the private-key.pem that public key was made from.";
  } catch {
    return null;
  }
}
