// Tesla partner registration. Tesla answers a partner's Fleet API calls in a region only after the
// partner registers its domain there, which must match the developer app's allowed origin and
// keep serving the public key at PUBLIC_KEY_PATH. scripts/register-partner.sh does the same from a
// terminal; this lets the owner do it from Settings, with the client secret staying on the server.
// (developer.tesla.com, Partner Endpoints and Partner Tokens, checked 2026-11-30.)

import { FLEET_API_BASE, type FleetRegion } from "../../src/core/fleet/accounts.js";
import { TOKEN_URL } from "../../src/core/fleet/auth.js";

export const PUBLIC_KEY_PATH = "/.well-known/appspecific/com.tesla.3p.public-key.pem";
const PARTNER_SCOPES = "openid vehicle_device_data vehicle_location";

export interface PartnerApp { clientID: string; clientSecret: string }
type Fetch = typeof fetch;

export class PartnerError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
    this.name = "PartnerError";
  }
}

/** Tesla's error text from a JSON or plain answer. */
function teslaMessage(body: string): string | null {
  try {
    const j = JSON.parse(body) as { error?: unknown; error_description?: unknown };
    const text = [j.error_description, j.error].find((v) => typeof v === "string" && v.trim());
    return (text as string | undefined)?.trim() ?? null;
  } catch {
    return body.trim().slice(0, 200) || null;
  }
}

/** A partner (machine-to-machine) token for one region's Fleet API. Never leaves the server. */
export async function partnerToken(app: PartnerApp, region: FleetRegion, fetchFn: Fetch = fetch): Promise<string> {
  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "client_credentials", client_id: app.clientID, client_secret: app.clientSecret,
      scope: PARTNER_SCOPES, audience: FLEET_API_BASE[region],
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    const rejected = res.status === 400 || res.status === 401;
    throw new PartnerError(rejected ? "Tesla didn't accept the developer app's client ID and secret (TESLA_CLIENT_ID, TESLA_CLIENT_SECRET)."
      : `Tesla's sign-in service answered ${res.status}. Try again in a minute.`, res.status);
  }
  let token: unknown;
  try { token = (JSON.parse(text) as { access_token?: unknown }).access_token; } catch { /* below */ }
  if (typeof token !== "string" || !token) throw new PartnerError("Tesla's answer had no token.", res.status);
  return token;
}

/** Registers the domain in a region. Tesla downloads the public key while it does. */
export async function registerDomain(token: string, region: FleetRegion, domain: string, fetchFn: Fetch = fetch): Promise<void> {
  const res = await fetchFn(`${FLEET_API_BASE[region]}/api/1/partner_accounts`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ domain }),
  });
  if (res.ok) return;
  throw new PartnerError(`Tesla didn't register ${domain}: ${teslaMessage(await res.text()) ?? `it answered ${res.status}`}.`, res.status);
}

/** Whether the domain is registered in the region: Tesla returns the public key it holds for it.
 *  Tesla doesn't document the answer for an unregistered domain; a 404 is taken to mean that. */
export async function domainRegistered(token: string, region: FleetRegion, domain: string, fetchFn: Fetch = fetch): Promise<boolean> {
  const res = await fetchFn(`${FLEET_API_BASE[region]}/api/1/partner_accounts/public_key?domain=${encodeURIComponent(domain)}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (res.ok) return true;
  const message = teslaMessage(await res.text());
  if (res.status === 404) return false;
  throw new PartnerError(`Tesla couldn't say whether ${domain} is registered: ${message ?? `it answered ${res.status}`}.`, res.status);
}

/** Whether text is a PEM public key (format only; Tesla checks the curve itself). */
export function looksLikePublicKey(text: string): boolean {
  return /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/.test(text.trim());
}
