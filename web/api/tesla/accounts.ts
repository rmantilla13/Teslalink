// GET /api/tesla/accounts: the user's Tesla accounts, their cars, and this month's API cost.

import { adminClient, guarded, json, userFrom } from "../_lib/supabase.js";
import { grantedScopes, PRICE_PER_COMMAND, PRICE_PER_DATA_REQUEST, PRICE_PER_WAKE } from "../_lib/tesla.js";

export async function GET(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const db = adminClient();
    const [{ data: accounts }, { data: vehicles }, { data: usage }, { data: settings }] = await Promise.all([
      db.from("tesla_accounts").select("id,email,name,region,status,status_detail,created_at").eq("user_id", user.id).order("created_at"),
      db.from("vehicles").select("vin,display_name,account_id,polling_enabled,poll_error").eq("user_id", user.id),
      db.from("api_usage").select("data_requests,wake_requests,command_requests").eq("user_id", user.id).gte("day", new Date().toISOString().slice(0, 8) + "01"),
      db.from("user_settings").select("time_zone").eq("user_id", user.id).maybeSingle(),
    ]);
    const scopes = await Promise.all((accounts ?? []).map((a) => grantedScopes(db, a.id as string).catch(() => null)));
    const dataRequests = (usage ?? []).reduce((s, u) => s + (u.data_requests as number), 0);
    const wakeRequests = (usage ?? []).reduce((s, u) => s + (u.wake_requests as number), 0);
    const commandRequests = (usage ?? []).reduce((s, u) => s + ((u.command_requests as number | null) ?? 0), 0);
    const cost = dataRequests * PRICE_PER_DATA_REQUEST + wakeRequests * PRICE_PER_WAKE + commandRequests * PRICE_PER_COMMAND;
    const now = new Date();
    const daysInMonth = new Date(now.getUTCFullYear(), now.getUTCMonth() + 1, 0).getDate();
    const elapsed = (now.getUTCDate() - 1) + now.getUTCHours() / 24;
    return json({
      accounts: (accounts ?? []).map((a, i) => ({
        id: a.id, email: a.email, name: a.name, region: a.region, status: a.status, statusDetail: a.status_detail,
        // Whether the account granted the command scopes (Grant control access).
        controlAccess: scopes[i]?.includes("vehicle_cmds") ?? false,
        chargingAccess: scopes[i]?.includes("vehicle_charging_cmds") ?? false,
        vehicles: (vehicles ?? []).filter((v) => v.account_id === a.id).map((v) => ({ vin: v.vin, displayName: v.display_name, pollingEnabled: v.polling_enabled, pollError: v.poll_error })),
      })),
      usage: { dataRequests, wakeRequests, commandRequests, estimatedCost: cost, projectedCost: elapsed > 0.5 ? (cost / elapsed) * daysInMonth : cost },
      timeZone: (settings as { time_zone: string } | null)?.time_zone ?? "UTC",
    });
  });
}
