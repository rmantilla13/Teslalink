// POST /api/vehicles/polling {vin, enabled}: pause or resume logging one car.

import { adminClient, guarded, json, userFrom } from "../_lib/supabase.js";

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const { vin, enabled } = (await req.json().catch(() => ({}))) as { vin?: string; enabled?: boolean };
    if (!vin || typeof enabled !== "boolean") return json({ error: "Which car, and on or off?" }, 400);
    const { error } = await adminClient().from("vehicles")
      .update({ polling_enabled: enabled, next_poll_at: new Date().toISOString(), lease_until: null })
      .eq("user_id", user.id).eq("vin", vin);
    if (error) return json({ error: "Couldn't change logging for that car." }, 500);
    return json({ ok: true });
  });
}
