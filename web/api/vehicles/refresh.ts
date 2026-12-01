// POST /api/vehicles/refresh {vin}: Refresh now. Reads one of the signed-in person's cars straight
// away instead of waiting for its next scheduled reading. Never wakes the car: an asleep car only
// gets a connection check, which is free. At most one read per car every 30 seconds, since Tesla
// bills each reading of an awake car.

import { lease, PollRun, type DueVehicle } from "../_lib/poller.js";
import { adminClient, guarded, json, userFrom } from "../_lib/supabase.js";

const MIN_GAP_MS = 30_000;
const LEASE_MS = 30_000;

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const { vin } = (await req.json().catch(() => ({}))) as { vin?: string };
    if (!vin) return json({ error: "Which car?" }, 400);

    const db = adminClient();
    const { data } = await db.from("vehicles").select("id,user_id,vin,account_id,polling_enabled,updated_at,latest_state,latest_place")
      .eq("user_id", user.id).eq("vin", vin).maybeSingle();
    const car = data as (DueVehicle & { account_id: string | null; polling_enabled: boolean; updated_at: string; latest_state: string | null }) | null;
    if (!car) return json({ error: "That car isn't linked to you." }, 404);
    if (!car.account_id) return json({ error: "That car's Tesla account isn't connected." }, 409);
    if (!car.polling_enabled) return json({ error: "Logging is paused for this car. Turn it on in Settings first." }, 409);

    const now = Date.now();
    if (now - Date.parse(car.updated_at) < MIN_GAP_MS) return json({ refreshed: false, reason: "fresh", state: car.latest_state });
    const runId = crypto.randomUUID();
    if (!(await lease(db, car.id, runId, now, LEASE_MS))) return json({ refreshed: false, reason: "busy", state: car.latest_state });

    const poller = await PollRun.load(db, runId, [car]);
    const result = await poller.poll(car, { userAsked: true });
    if (result.error) return json({ error: `Tesla didn't answer: ${result.error}` }, 502);
    return json({ refreshed: true, state: result.state ?? null });
  });
}
