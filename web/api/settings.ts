// POST /api/settings {timeZone?, units?}: the user's server-side settings. The time zone prices
// time-of-use tariffs (the poller runs in UTC).

import { adminClient, guarded, json, userFrom } from "./_lib/supabase.js";

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const body = (await req.json().catch(() => ({}))) as { timeZone?: string; units?: string };
    const patch: Record<string, unknown> = { user_id: user.id, updated_at: new Date().toISOString() };
    if (body.timeZone) {
      try { new Intl.DateTimeFormat("en-US", { timeZone: body.timeZone }); } catch { return json({ error: "Unknown time zone." }, 400); }
      patch.time_zone = body.timeZone;
    }
    if (body.units === "metric" || body.units === "imperial") patch.units = body.units;
    const { error } = await adminClient().from("user_settings").upsert(patch, { onConflict: "user_id" });
    if (error) return json({ error: "Couldn't save settings." }, 500);
    return json({ ok: true });
  });
}
