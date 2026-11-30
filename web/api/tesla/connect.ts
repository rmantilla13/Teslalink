// POST /api/tesla/connect {region, reconnectAccountId?} → {url}: starts Tesla's sign-in.

import type { FleetRegion } from "../../src/core/fleet/accounts.js";
import { authorizationURL, DEFAULT_SCOPES, generatePKCE } from "../../src/core/fleet/auth.js";
import { adminClient, guarded, isOwner, json, userFrom } from "../_lib/supabase.js";
import { teslaApp } from "../_lib/tesla.js";

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    if (!isOwner(user)) return json({ error: "This TeslaLink site logs only its owner's cars. Ask the owner to add your email to OWNER_EMAILS." }, 403);
    const body = (await req.json().catch(() => ({}))) as { region?: string; reconnectAccountId?: string; control?: boolean };
    const region = body.region as FleetRegion;
    if (region !== "na" && region !== "eu" && region !== "cn") return json({ error: "Choose a Tesla region." }, 400);
    const app = teslaApp(region, req); // before saving anything: says which setting is missing, if one is
    // Control asks for the command scopes too. The developer app must list them first, or Tesla's
    // sign-in refuses, so only "Grant control access" asks.
    if (body.control) app.scopes = [...DEFAULT_SCOPES, "vehicle_cmds", "vehicle_charging_cmds"];

    const db = adminClient();
    if (body.reconnectAccountId) {
      const { data } = await db.from("tesla_accounts").select("id").eq("id", body.reconnectAccountId).eq("user_id", user.id).maybeSingle();
      if (!data) return json({ error: "That Tesla account isn't linked to you." }, 404);
    }
    // Clear this user's abandoned sign-ins (older than an hour).
    await db.from("oauth_states").delete().eq("user_id", user.id).lt("created_at", new Date(Date.now() - 3_600_000).toISOString());

    const pkce = await generatePKCE();
    const { error } = await db.from("oauth_states").insert({
      state: pkce.state, user_id: user.id, code_verifier: pkce.verifier, region, reconnect_account_id: body.reconnectAccountId ?? null,
    });
    if (error) return json({ error: "Couldn't start the sign-in. Try again." }, 500);
    return json({ url: authorizationURL(app, pkce) });
  });
}
