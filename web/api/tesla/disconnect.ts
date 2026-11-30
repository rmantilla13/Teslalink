// POST /api/tesla/disconnect {accountId}: stops logging an account's cars and forgets its tokens.
// The history stays (vehicles keep their rows; their account link is cleared).

import { adminClient, guarded, json, userFrom } from "../_lib/supabase.js";

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const { accountId } = (await req.json().catch(() => ({}))) as { accountId?: string };
    if (!accountId) return json({ error: "Which account?" }, 400);
    const db = adminClient();
    const { data } = await db.from("tesla_accounts").select("id").eq("id", accountId).eq("user_id", user.id).maybeSingle();
    if (!data) return json({ error: "That Tesla account isn't linked to you." }, 404);
    await db.from("vehicles").update({ polling_enabled: false, lease_until: null }).eq("account_id", accountId).eq("user_id", user.id);
    const { error } = await db.from("tesla_accounts").delete().eq("id", accountId).eq("user_id", user.id); // cascades to tokens
    if (error) return json({ error: "Couldn't disconnect. Try again." }, 500);
    return json({ ok: true });
  });
}
