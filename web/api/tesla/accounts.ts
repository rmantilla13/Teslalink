// GET /api/tesla/accounts: the user's Tesla accounts, their cars, and this month's API cost (all
// their cars together, since Tesla's $10 monthly credit is per developer account, not per car).

import { adminClient, guarded, json, userFrom } from "../_lib/supabase.js";
import { grantedScopes, monthUsage, type UsageRow } from "../_lib/tesla.js";

export async function GET(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const db = adminClient();
    const [{ data: accounts }, { data: vehicles }, { data: usage }, { data: settings }] = await Promise.all([
      db.from("tesla_accounts").select("id,email,name,region,status,status_detail,created_at").eq("user_id", user.id).order("created_at"),
      db.from("vehicles").select("vin,display_name,account_id,polling_enabled,poll_error").eq("user_id", user.id),
      // The whole row, so a database that doesn't have free_requests yet still answers.
      db.from("api_usage").select("*").eq("user_id", user.id).gte("day", new Date().toISOString().slice(0, 8) + "01"),
      db.from("user_settings").select("time_zone").eq("user_id", user.id).maybeSingle(),
    ]);
    const scopes = await Promise.all((accounts ?? []).map((a) => grantedScopes(db, a.id as string).catch(() => null)));
    return json({
      accounts: (accounts ?? []).map((a, i) => ({
        id: a.id, email: a.email, name: a.name, region: a.region, status: a.status, statusDetail: a.status_detail,
        // Whether the account granted the command scopes (Grant control access).
        controlAccess: scopes[i]?.includes("vehicle_cmds") ?? false,
        chargingAccess: scopes[i]?.includes("vehicle_charging_cmds") ?? false,
        vehicles: (vehicles ?? []).filter((v) => v.account_id === a.id).map((v) => ({ vin: v.vin, displayName: v.display_name, pollingEnabled: v.polling_enabled, pollError: v.poll_error })),
      })),
      usage: monthUsage((usage ?? []) as UsageRow[]),
      timeZone: (settings as { time_zone: string } | null)?.time_zone ?? "UTC",
    });
  });
}
