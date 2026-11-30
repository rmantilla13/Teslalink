// POST /api/vehicles/wake {vin}: wakes one of the owner's cars (Tesla's wake_up), then brings its
// next reading forward (the cron honours a next_poll_at earlier than the logger's own plan), so
// the site shows the car awake within a minute or two. Tesla bills each wake
// ($0.02, more than a reading) and limits them to 3 a minute per car; an awake car also uses a
// little more battery until it sleeps again. Tesla's docs don't say which scope wake_up needs; if
// it refuses, granting control access in Settings asks for every scope TeslaLink uses.

import { FLEET_API_BASE, type FleetRegion } from "../../src/core/fleet/accounts.js";
import { lease } from "../_lib/poller.js";
import { adminClient, guarded, isOwner, json, userFrom } from "../_lib/supabase.js";
import { AccountTokens, teslaApp } from "../_lib/tesla.js";

/** When to read the car after waking it, and how long to wait for a run that's polling it now. */
const READ_AFTER_MS = 30_000;
const LEASE_TRIES = 20;

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    if (!isOwner(user)) return json({ error: "Only the site's owner can wake a car." }, 403);
    const { vin } = (await req.json().catch(() => ({}))) as { vin?: string };
    if (!vin) return json({ error: "Which car?" }, 400);

    const db = adminClient();
    const { data } = await db.from("vehicles").select("id,account_id,polling_enabled").eq("user_id", user.id).eq("vin", vin).maybeSingle();
    const car = data as { id: number; account_id: string | null; polling_enabled: boolean } | null;
    if (!car) return json({ error: "That car isn't linked to you." }, 404);
    if (!car.account_id) return json({ error: "That car's Tesla account isn't connected." }, 409);
    // Nothing would read a paused car afterwards, so the wake would be billed for nothing.
    if (!car.polling_enabled) return json({ error: "Logging is paused for this car. Turn it on in Settings first." }, 409);
    const { data: acc } = await db.from("tesla_accounts").select("id,user_id,region").eq("id", car.account_id).maybeSingle();
    const account = acc as { id: string; user_id: string; region: FleetRegion } | null;
    if (!account) return json({ error: "That car's Tesla account isn't connected." }, 409);

    const tokens = new AccountTokens(db, account.id, account.user_id, teslaApp(account.region, req));
    const call = async (token: string) => fetch(`${FLEET_API_BASE[account.region]}/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`, {
      // The body Tesla's own client (vehicle-command) sends: the JSON literal null.
      method: "POST", headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" }, body: "null",
      signal: AbortSignal.timeout(20_000),
    });
    let res = await call(await tokens.validAccessToken());
    if (res.status === 401) res = await call(await tokens.forceRefresh());
    const body = await res.text();
    if (res.status < 500) await countWake(db, user.id, car.id); // Tesla bills anything below 500
    if (!res.ok) {
      const message = res.status === 403 ? "Tesla refused the wake. If this account hasn't granted control access, use Grant control access in Settings › Tesla accounts."
        : res.status === 429 ? "Tesla allows only a few wakes a minute. Try again shortly."
        : `Tesla answered ${res.status}.`;
      console.error(`wake ${vin.slice(-4)}: ${res.status} ${body.slice(0, 200)}`);
      return json({ error: message }, 502);
    }
    let state: string | null = null;
    try { state = (JSON.parse(body) as { response?: { state?: string } }).response?.state ?? null; } catch { /* keep null */ }
    // Read it again soon (a waking car takes 10–30 seconds to come online). The new time is written
    // under the car's lease, so a run polling the car right now can't put its old plan back over it.
    const runId = crypto.randomUUID();
    let scheduled = false;
    for (let i = 0; i < LEASE_TRIES && !scheduled; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 1_000));
      if (await lease(db, car.id, runId, Date.now(), 15_000)) {
        // Not the poller's release: updated_at stays, since nothing was read from the car.
        const { error } = await db.from("vehicles").update({ next_poll_at: new Date(Date.now() + READ_AFTER_MS).toISOString(), lease_until: null, lease_owner: null })
          .eq("id", car.id).eq("lease_owner", runId);
        if (error) console.error(`wake ${vin.slice(-4)} schedule:`, error.message);
        scheduled = !error;
        break;
      }
    }
    return json({ woken: true, state, scheduled });
  });
}

async function countWake(db: ReturnType<typeof adminClient>, userId: string, vehicleId: number) {
  const day = new Date().toISOString().slice(0, 10);
  const { data } = await db.from("api_usage").select("wake_requests").eq("vehicle_id", vehicleId).eq("day", day).maybeSingle();
  const prior = (data as { wake_requests: number } | null)?.wake_requests ?? 0;
  await db.from("api_usage").upsert({ user_id: userId, vehicle_id: vehicleId, day, wake_requests: prior + 1 }, { onConflict: "vehicle_id,day" });
}
