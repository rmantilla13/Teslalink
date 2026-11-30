// Server-side Supabase access and the plumbing every function shares.
//
// Two clients: the publishable-key client only checks who's signed in (it works before the
// service key is set up), and the service-role client, which bypasses row-level security, so it
// only ever runs inside these functions and every query it makes names the user it acts for.

import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";

/** A server setting (environment variable) the request needs but the deployment doesn't have. */
export class MissingSetting extends Error {
  constructor(readonly setting: string) {
    super(`${setting} is not set`);
    this.name = "MissingSetting";
  }
}

/** A required setting. The site's own public settings double as the server's, so the Supabase URL
 *  and publishable key only need setting once. */
export function setting(name: string, ...fallbacks: string[]): string {
  for (const n of [name, ...fallbacks]) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  throw new MissingSetting(name);
}

export const supabaseURL = () => setting("SUPABASE_URL", "VITE_SUPABASE_URL");

let auth: SupabaseClient | null = null;
function authClient(): SupabaseClient {
  auth ??= createClient(supabaseURL(), setting("SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return auth;
}

let admin: SupabaseClient | null = null;
export function adminClient(): SupabaseClient {
  admin ??= createClient(supabaseURL(), setting("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return admin;
}

/** The signed-in user behind a request (Authorization: Bearer <Supabase access token>), or null.
 *  Header only: tokens in URLs end up in logs. */
export async function userFrom(req: Request): Promise<User | null> {
  const header = req.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return null;
  const { data, error } = await authClient().auth.getUser(header.slice(7));
  return error ? null : data.user;
}

/** The emails in OWNER_EMAILS, lower case. Empty when it isn't set. */
export function ownerEmails(): string[] {
  return (process.env.OWNER_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/** Whether this person may link Tesla accounts and set the server up. Every linked car is polled on
 *  the owner's Tesla developer account, which bills per request, so only the emails in
 *  OWNER_EMAILS may. Throws MissingSetting while OWNER_EMAILS isn't set. */
export function isOwner(user: User): boolean {
  const allowed = ownerEmails();
  if (allowed.length === 0) throw new MissingSetting("OWNER_EMAILS");
  return !!user.email && allowed.includes(user.email.toLowerCase());
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Runs a function's work and turns failures into answers the site can show: a missing setting is
 *  a 503 that names it (never its value), anything else a 500 that's logged. */
export async function guarded(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof MissingSetting) {
      return json({ error: `The server isn't set up yet: ${e.setting} is missing. Add it in Vercel and redeploy.`, setting: e.setting }, 503);
    }
    console.error(e);
    return json({ error: "Something went wrong on the server. Try again." }, 500);
  }
}
