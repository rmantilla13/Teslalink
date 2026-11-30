// GET /api/tesla/callback?code&state: Tesla sends the browser back here after sign-in. Exchanges
// the code (with the client secret), checks the region and the Tesla user, stores the tokens
// encrypted, adds the account's cars, then returns to Settings.

import { claimsRegion, REGION_NAME, type FleetRegion } from "../../src/core/fleet/accounts.js";
import { exchangeCode } from "../../src/core/fleet/auth.js";
import { FleetClient, FleetError } from "../../src/core/fleet/client.js";
import { adminClient, MissingSetting } from "../_lib/supabase.js";
import { publicOrigin, saveTokens, teslaApp } from "../_lib/tesla.js";
import { accountProblem, syncVehicles } from "../_lib/vehicles.js";

const back = (req: Request, message: string | null) =>
  Response.redirect(`${publicOrigin(req)}/settings?tesla=${encodeURIComponent(message ?? "linked")}`, 302);

export async function GET(req: Request): Promise<Response> {
  try {
    return await link(req);
  } catch (e) {
    if (e instanceof MissingSetting) return back(req, `The server isn't set up yet: ${e.setting} is missing. Add it in Vercel and redeploy.`);
    console.error(e);
    return back(req, "Something went wrong while linking the account. Try again.");
  }
}

async function link(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const state = q.get("state"), code = q.get("code");
  if (q.get("error")) return back(req, q.get("error_description") ?? "Tesla sign-in was cancelled.");
  if (!state || !code) return back(req, "Tesla didn't return a sign-in code. Try again.");

  const db = adminClient();
  // One use only: take the state row and delete it.
  const { data: pending } = await db.from("oauth_states").delete().eq("state", state).select().maybeSingle();
  const p = pending as { user_id: string; code_verifier: string; region: FleetRegion; reconnect_account_id: string | null; created_at: string } | null;
  if (!p || Date.now() - Date.parse(p.created_at) > 15 * 60_000) return back(req, "That sign-in expired. Start again from Settings.");

  const config = teslaApp(p.region, req);
  let signIn;
  try {
    signIn = await exchangeCode({ config, code, verifier: p.code_verifier });
  } catch {
    return back(req, "Tesla didn't accept the sign-in. Check the developer app's client ID, secret and redirect URI.");
  }

  // Tesla keeps each account in one region; an account from elsewhere can't use this region's API.
  const home = claimsRegion(signIn.claims);
  if (home && home !== p.region) return back(req, `Your Tesla account is in ${REGION_NAME[home]}. Choose that region and connect again.`);

  // Reconnecting must be the same Tesla user, or we'd hand one account's cars another's tokens.
  if (p.reconnect_account_id) {
    const { data: existing } = await db.from("tesla_accounts").select("subject").eq("id", p.reconnect_account_id).eq("user_id", p.user_id).maybeSingle();
    const subject = (existing as { subject: string | null } | null)?.subject;
    if (subject && signIn.claims?.subject && subject !== signIn.claims.subject) {
      return back(req, "That's a different Tesla account than the one you're reconnecting. Use Add Tesla account for it.");
    }
  }

  // The account: by reconnect id, else by Tesla subject, else new.
  let accountId = p.reconnect_account_id;
  if (!accountId && signIn.claims?.subject) {
    const { data } = await db.from("tesla_accounts").select("id").eq("user_id", p.user_id).eq("subject", signIn.claims.subject).maybeSingle();
    accountId = (data as { id: string } | null)?.id ?? null;
  }
  const accountFields = {
    user_id: p.user_id, subject: signIn.claims?.subject ?? null, region: p.region, email: signIn.claims?.email ?? null,
    name: signIn.claims?.name ?? null, status: "connected", status_detail: null, updated_at: new Date().toISOString(),
  };
  if (accountId) {
    await db.from("tesla_accounts").update(accountFields).eq("id", accountId);
  } else {
    const { data, error } = await db.from("tesla_accounts").insert(accountFields).select("id").single();
    if (error || !data) return back(req, "Couldn't save the Tesla account. Try again.");
    accountId = (data as { id: string }).id;
  }
  await saveTokens(db, accountId, p.user_id, signIn.token);

  // Its cars.
  try {
    const client = new FleetClient({ region: p.region, tokens: { validAccessToken: async () => signIn.token.accessToken, forceRefresh: async () => signIn.token.accessToken } });
    await syncVehicles(db, p.user_id, accountId, await client.vehicles());
  } catch (e) {
    const message = (e instanceof FleetError ? accountProblem(e.code, REGION_NAME[p.region]) : null)
      ?? "Signed in, but Tesla didn't list the account's cars. Use Check for cars in Settings to try again.";
    await db.from("tesla_accounts").update({ status: "problem", status_detail: message }).eq("id", accountId);
    return back(req, message);
  }
  return back(req, null);
}
