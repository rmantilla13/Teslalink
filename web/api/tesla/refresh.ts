// POST /api/tesla/refresh {accountId}: asks Tesla for the account's cars again and adds new ones
// (a car bought after linking, or after Tesla couldn't list them at sign-in). One request, the
// vehicle list, which Tesla doesn't charge for.

import { REGION_NAME, type FleetRegion } from "../../src/core/fleet/accounts.js";
import { FleetClient } from "../../src/core/fleet/client.js";
import { adminClient, guarded, isOwner, json, userFrom } from "../_lib/supabase.js";
import { AccountTokens, teslaApp } from "../_lib/tesla.js";
import { accountProblem, syncVehicles } from "../_lib/vehicles.js";

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    if (!isOwner(user)) return json({ error: "Only the site's owner can check Tesla accounts for cars." }, 403);
    const { accountId } = (await req.json().catch(() => ({}))) as { accountId?: string };
    if (!accountId) return json({ error: "Which account?" }, 400);

    const db = adminClient();
    const { data } = await db.from("tesla_accounts").select("id,region,status").eq("id", accountId).eq("user_id", user.id).maybeSingle();
    if (!data) return json({ error: "That Tesla account isn't linked to you." }, 404);
    const account = data as { id: string; region: FleetRegion; status: string };
    if (account.status === "needs_reconnect") return json({ error: "Tesla needs you to sign in again first. Use Reconnect." }, 409);

    const client = new FleetClient({ region: account.region, tokens: new AccountTokens(db, account.id, user.id, teslaApp(account.region, req)) });
    let cars;
    try {
      cars = await client.vehicles();
    } catch (e) {
      const code = (e as { code?: string }).code;
      const problem = accountProblem(code, REGION_NAME[account.region]);
      if (!problem) throw e;
      await db.from("tesla_accounts").update({ status: code === "token_expired" ? "needs_reconnect" : "problem", status_detail: problem, updated_at: new Date().toISOString() }).eq("id", account.id);
      return json({ error: problem }, 409);
    }
    const added = await syncVehicles(db, user.id, account.id, cars);
    if (account.status !== "connected") {
      await db.from("tesla_accounts").update({ status: "connected", status_detail: null, updated_at: new Date().toISOString() }).eq("id", account.id);
    }
    return json({ cars: cars.length, added });
  });
}
