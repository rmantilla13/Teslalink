// GET /api/vehicles/extra?vin&kind=chargers|notes: more from Tesla about one of the signed-in
// person's cars, fetched only when asked: nearby charging sites (Superchargers with free stalls)
// or the release notes of its software. One request each: nearby charging sites is billed like a
// reading ($0.002), release notes are free. The car has to be awake; it's never woken for these.

import { chargingSitesFrom, releaseNotesFrom } from "../../src/core/fleet/extras.js";
import type { FleetRegion } from "../../src/core/fleet/accounts.js";
import { FleetError } from "../../src/core/fleet/client.js";
import { adminClient, guarded, json, userFrom } from "../_lib/supabase.js";
import { accountClient, UsageCounter } from "../_lib/tesla.js";

export async function GET(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const q = new URL(req.url).searchParams;
    const vin = q.get("vin"), kind = q.get("kind");
    if (!vin || (kind !== "chargers" && kind !== "notes")) return json({ error: "Which car, and chargers or notes?" }, 400);

    const db = adminClient();
    const { data } = await db.from("vehicles").select("id,account_id,latest_state").eq("user_id", user.id).eq("vin", vin).maybeSingle();
    const car = data as { id: number; account_id: string | null; latest_state: string | null } | null;
    if (!car) return json({ error: "That car isn't linked to you." }, 404);
    if (!car.account_id) return json({ error: "That car's Tesla account isn't connected." }, 409);
    if (car.latest_state === "asleep" || car.latest_state === "offline") {
      return json({ error: "The car is asleep. This needs it awake, and FZERO doesn't wake it." }, 409);
    }
    const { data: acc } = await db.from("tesla_accounts").select("id,user_id,region").eq("id", car.account_id).maybeSingle();
    if (!acc) return json({ error: "That car's Tesla account isn't connected." }, 409);

    const counter = new UsageCounter();
    const client = accountClient(db, acc as { id: string; user_id: string; region: FleetRegion }, { counter, vehicleId: car.id }, req);
    try {
      const raw = kind === "chargers" ? await client.nearbyChargingSites(vin) : await client.releaseNotes(vin);
      // Tesla doesn't document these answers: log their top-level field names (never values,
      // which include locations) so the first real ones can be checked against the parsers.
      console.log(`${kind} answer fields:`, raw && typeof raw === "object" ? Object.keys(raw).join(",") : typeof raw);
      const parsed = kind === "chargers" ? chargingSitesFrom(raw)?.slice(0, 8) : releaseNotesFrom(raw);
      if (parsed == null) return json({ error: "Tesla's answer wasn't what FZERO expected. It's logged (field names only) to fix the reader." }, 502);
      return json(kind === "chargers" ? { sites: parsed } : { notes: parsed });
    } catch (e) {
      if (e instanceof FleetError && e.code === "vehicle_unavailable") return json({ error: "The car is asleep. This needs it awake, and FZERO doesn't wake it." }, 409);
      if (e instanceof FleetError) return json({ error: `Tesla didn't answer: ${e.message}` }, 502);
      throw e;
    } finally {
      await counter.flush(db).catch((err) => console.error("usage:", err));
    }
  });
}
