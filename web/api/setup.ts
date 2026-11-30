// GET /api/setup: what the server still needs, for Settings › Server setup. Setting names and
// whether each is there, never their values. Shown to the owners (OWNER_EMAILS), and to anyone
// signed in until OWNER_EMAILS is set: only the owner can sign in to a new site (Supabase's built-in
// email reaches its team only), and there's nothing to protect yet.

import { PUBLIC_KEY_PATH, looksLikePublicKey } from "./_lib/partner.js";
import { guarded, json, ownerEmails, userFrom } from "./_lib/supabase.js";

const SETTINGS: { name: string; what: string; check?: (v: string) => string | null }[] = [
  { name: "SUPABASE_SERVICE_ROLE_KEY", what: "Lets the server read and write what it logs. Supabase › Project settings › API keys: the service_role key, or a secret key." },
  { name: "TOKEN_ENCRYPTION_KEY", what: "Encrypts Tesla's sign-in tokens before they're stored. 32 random bytes, base64.", check: (v) => (Buffer.from(v, "base64").length === 32 ? null : "It must be 32 random bytes in base64 (openssl rand -base64 32).") },
  { name: "CRON_SECRET", what: "Lets only Vercel's scheduler start the poller. Any long random string." },
  { name: "OWNER_EMAILS", what: "Who may link Tesla accounts and see this setup: your sign-in email (several, comma-separated)." },
  { name: "TESLA_CLIENT_ID", what: "Your app's client ID from developer.tesla.com." },
  { name: "TESLA_CLIENT_SECRET", what: "Your app's client secret from developer.tesla.com." },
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
    const settings = SETTINGS.map(({ name, what, check }) => {
      const value = process.env[name]?.trim();
      return { name, what, set: Boolean(value), problem: value && check ? check(value) : null };
    });
    const origin = process.env.PUBLIC_ORIGIN?.trim().replace(/\/$/, "") || new URL(req.url).origin;
    return json({ settings, origin, publicKeyPath: PUBLIC_KEY_PATH, publicKey: await publicKeyState(origin) });
  });
}

/** Whether the site serves the public key Tesla downloads when it registers the domain. */
async function publicKeyState(origin: string): Promise<"ok" | "missing" | "unreadable"> {
  try {
    const res = await fetch(`${origin}${PUBLIC_KEY_PATH}`, { signal: AbortSignal.timeout(5_000), redirect: "manual" });
    if (!res.ok) return "missing";
    return looksLikePublicKey(await res.text()) ? "ok" : "unreadable";
  } catch {
    return "unreadable";
  }
}
