// Server-side Supabase access. The service-role client bypasses row-level security, so it only
// ever runs inside these functions and every query it makes names the user it acts for.

import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

let admin: SupabaseClient | null = null;
export function adminClient(): SupabaseClient {
  admin ??= createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return admin;
}

/** The signed-in user behind a request (Authorization: Bearer <Supabase access token>), or null.
 *  Header only: tokens in URLs end up in logs. */
export async function userFrom(req: Request): Promise<User | null> {
  const header = req.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return null;
  const { data, error } = await adminClient().auth.getUser(header.slice(7));
  return error ? null : data.user;
}

/** Whether this person may link Tesla accounts. Every linked car is polled on the owner's Tesla
 *  developer account, which bills per request, so only the emails in OWNER_EMAILS may link. */
export function mayLinkTesla(user: User): boolean {
  const allowed = (process.env.OWNER_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  return !!user.email && allowed.includes(user.email.toLowerCase());
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
