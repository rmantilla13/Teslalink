// GET /api/tesla/keys?accountId: whether each of an account's cars has TeslaLink's virtual key, and
// whether it only takes signed commands. Car controls need the key on the car: the owner adds it
// from the Tesla app (https://tesla.com/_ak/<site domain>). One request (fleet_status), which Tesla
// doesn't charge for; it's counted with the free ones.

import type { FleetRegion } from "../../src/core/fleet/accounts.js";
import { FleetError } from "../../src/core/fleet/client.js";
import { keyStatusFrom } from "../../src/core/fleet/extras.js";
import { adminClient, guarded, isOwner, json, setting, userFrom } from "../_lib/supabase.js";
import { accountClient, UsageCounter } from "../_lib/tesla.js";

export async function GET(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    if (!isOwner(user)) return json({ error: "Only the site's owner can check keys." }, 403);
    const accountId = new URL(req.url).searchParams.get("accountId");
    if (!accountId) return json({ error: "Which account?" }, 400);

    const db = adminClient();
    const [{ data: acc }, { data: cars }] = await Promise.all([
      db.from("tesla_accounts").select("id,user_id,region").eq("id", accountId).eq("user_id", user.id).maybeSingle(),
      db.from("vehicles").select("id,vin,display_name").eq("account_id", accountId).eq("user_id", user.id).order("id"),
    ]);
    if (!acc) return json({ error: "That Tesla account isn't linked to you." }, 404);
    const list = (cars ?? []) as { id: number; vin: string; display_name: string }[];
    if (list.length === 0) return json({ cars: [], pairingLink: pairingLink() });

    const counter = new UsageCounter();
    const client = accountClient(db, acc as { id: string; user_id: string; region: FleetRegion }, { counter, vehicleId: list[0].id }, req);
    try {
      const raw = await client.fleetStatus(list.map((c) => c.vin));
      console.log("fleet_status answer fields:", raw && typeof raw === "object" ? Object.keys(raw).join(",") : typeof raw);
      const status = keyStatusFrom(raw, list.map((c) => c.vin));
      if (status == null) return json({ error: "Tesla's answer wasn't what FZERO expected. It's logged (field names only) to fix the reader." }, 502);
      return json({
        cars: status.map((s, i) => ({ vin: s.vin, displayName: list[i].display_name, paired: s.paired, protocolRequired: s.protocolRequired, firmware: s.firmware })),
        pairingLink: pairingLink(),
      });
    } catch (e) {
      if (e instanceof FleetError) return json({ error: `Tesla didn't answer: ${e.message}` }, 502);
      throw e;
    } finally {
      await counter.flush(db).catch((err) => console.error("usage:", err));
    }
  });
}

/** The link that adds TeslaLink's key to a car, opened on the phone with the Tesla app. */
const pairingLink = () => `https://tesla.com/_ak/${new URL(setting("PUBLIC_ORIGIN")).hostname}`;
