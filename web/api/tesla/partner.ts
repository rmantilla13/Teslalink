// POST /api/tesla/partner {region, register?}: the owner checks whether this site is registered
// with Tesla in a region, or registers it. The client secret and Tesla's partner token stay on
// the server; the answer is only whether it worked.

import { setting, guarded, isOwner, json, userFrom } from "../_lib/supabase.js";
import { domainRegistered, PartnerError, partnerToken, registerDomain } from "../_lib/partner.js";
import { partnerApp } from "../_lib/tesla.js";

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    if (!isOwner(user)) return json({ error: "Only the site's owner can register it with Tesla." }, 403);
    const body = (await req.json().catch(() => ({}))) as { region?: string; register?: boolean };
    // China needs its own developer app (developer.tesla.cn), which this site doesn't have.
    if (body.region !== "na" && body.region !== "eu") return json({ error: "Choose North America or Europe." }, 400);
    const region = body.region;
    // The address Tesla knows the site by, not whichever deployment this request reached.
    const domain = new URL(setting("PUBLIC_ORIGIN")).hostname;
    try {
      const token = await partnerToken(partnerApp(), region);
      if (body.register) {
        await registerDomain(token, region, domain);
        return json({ region, domain, registered: true });
      }
      return json({ region, domain, registered: await domainRegistered(token, region, domain) });
    } catch (e) {
      if (e instanceof PartnerError) return json({ error: e.message }, 502);
      throw e;
    }
  });
}
