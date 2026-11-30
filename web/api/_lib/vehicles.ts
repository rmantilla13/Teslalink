// An account's cars: added after Tesla sign-in, and again when the owner checks for new ones.

import type { SupabaseClient } from "@supabase/supabase-js";
import { modelFromVIN, type VehicleSummary } from "../../src/core/fleet/models.js";
import { vehicleModelName } from "../../src/core/models.js";

/** Adds the cars TeslaLink hasn't seen, and puts cars that lost their account (after a disconnect)
 *  back under this one. A car another of this user's accounts already logs keeps its first
 *  account. Returns how many cars it added or took back. */
export async function syncVehicles(db: SupabaseClient, userId: string, accountId: string, cars: VehicleSummary[]): Promise<number> {
  let changed = 0;
  const now = new Date().toISOString();
  for (const car of cars) {
    const { data, error } = await db.from("vehicles").select("id,account_id").eq("user_id", userId).eq("vin", car.vin).maybeSingle();
    if (error) throw new Error(error.message);
    const row = data as { id: number; account_id: string | null } | null;
    if (row?.account_id) continue;
    const model = modelFromVIN(car.vin);
    const { error: saveError } = row
      ? await db.from("vehicles").update({ account_id: accountId, polling_enabled: true, next_poll_at: now, poll_error: null }).eq("id", row.id)
      : await db.from("vehicles").insert({
        user_id: userId, account_id: accountId, vin: car.vin, tesla_id: car.id ?? null,
        display_name: car.display_name?.trim() || vehicleModelName[model],
        config: { model, optionCodes: (car.option_codes ?? "").split(",").filter(Boolean) },
        next_poll_at: now,
      });
    if (saveError) throw new Error(saveError.message);
    changed++;
  }
  return changed;
}

/** What to tell the owner when Tesla refuses an account's requests, by error code. */
export function accountProblem(code: string | undefined, region: string): string | null {
  switch (code) {
    case "token_expired": return "Tesla needs you to sign in again. Reconnect this account.";
    case "wrong_region": return "This account lives in another Tesla region. Disconnect it and connect again in the right region.";
    case "not_registered_in_region": return `TeslaLink isn't registered with Tesla in ${region} yet. Register it under Settings › Server setup.`;
    default: return null;
  }
}
