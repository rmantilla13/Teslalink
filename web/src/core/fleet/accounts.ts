// Port of API/AccountLinking.swift (without the iOS-only setup link): what TeslaLink reads from
// Tesla's tokens, which region an account lives in, and which account polls a shared car.

export type FleetRegion = "na" | "eu" | "cn";

export const FLEET_API_BASE: Record<FleetRegion, string> = {
  na: "https://fleet-api.prd.na.vn.cloud.tesla.com",
  eu: "https://fleet-api.prd.eu.vn.cloud.tesla.com",
  cn: "https://fleet-api.prd.cn.vn.cloud.tesla.cn",
};

export const REGION_NAME: Record<FleetRegion, string> = {
  na: "North America / Asia-Pacific", eu: "Europe / Middle East / Africa", cn: "China",
};

/** From Tesla's region code ("NA", "EU", "CN"; any case). */
export function regionFromTeslaCode(code: string): FleetRegion | null {
  const c = code.trim().toLowerCase();
  return c === "na" || c === "eu" || c === "cn" ? c : null;
}

/** The region a person in this country most likely signs in to. `country` is ISO 3166 ("DE");
 *  `continent` and `subregion` are UN M49 ("150" Europe, "002" Africa, "145" Western Asia). */
export function suggestedRegion(country: string | null | undefined, continent?: string | null, subregion?: string | null): FleetRegion {
  if (country?.toUpperCase() === "CN") return "cn";
  if (continent === "150" || continent === "002" || subregion === "145") return "eu";
  return "na";
}

/** Claims TeslaLink reads from Tesla's tokens (JWTs). The signature isn't checked: these only label
 *  accounts and pick a region, never decide trust. Tesla doesn't document them, so all are optional. */
export interface TokenClaims {
  subject: string | null;
  /** Tesla's region code in access tokens (ou_code): "NA", "EU" or "CN". */
  regionCode: string | null;
  email: string | null;
  name: string | null;
  /** What the account granted (the access token's scp claim), e.g. vehicle_cmds for control. */
  scopes?: string[] | null;
}

function base64UrlDecode(s: string): string | null {
  try {
    let b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const bin = atob(b64);
    return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** null when `jwt` isn't a token with a readable JSON payload. */
export function claimsFromJWT(jwt: string): TokenClaims | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const json = base64UrlDecode(parts[1]);
  if (json == null) return null;
  let payload: unknown;
  try { payload = JSON.parse(json); } catch { return null; }
  if (typeof payload !== "object" || payload == null || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  const text = (k: string) => (typeof p[k] === "string" && (p[k] as string).trim() ? (p[k] as string).trim() : null);
  const scp = Array.isArray(p.scp) ? p.scp.filter((x): x is string => typeof x === "string") : typeof p.scp === "string" ? p.scp.split(" ") : null;
  return { subject: text("sub"), regionCode: text("ou_code"), email: text("email"), name: text("name"), scopes: scp };
}

/** The access token's claims, with the ID token's filling any gaps (it may carry the email). */
export function combinedClaims(accessToken: string, idToken: string | null | undefined): TokenClaims | null {
  const a = claimsFromJWT(accessToken);
  const i = idToken ? claimsFromJWT(idToken) : null;
  if (!a && !i) return null;
  return {
    subject: a?.subject ?? i?.subject ?? null, regionCode: a?.regionCode ?? i?.regionCode ?? null,
    email: a?.email ?? i?.email ?? null, name: a?.name ?? i?.name ?? null, scopes: a?.scopes ?? null,
  };
}

export const claimsRegion = (c: TokenClaims | null | undefined): FleetRegion | null => (c?.regionCode ? regionFromTeslaCode(c.regionCode) : null);

/** In link order: a car shared between accounts (a second driver's) is polled once, by the
 *  account linked first. */
export function accountOwners(accounts: { id: string; vins: string[] }[]): Map<string, string> {
  const owner = new Map<string, string>();
  for (const a of accounts) for (const vin of a.vins) if (!owner.has(vin)) owner.set(vin, a.id);
  return owner;
}

/** An account already linked with exactly these cars: the same Tesla user signing in again, for
 *  tokens without a subject to tell accounts apart. */
export function matchAccountByVins(vins: string[], accounts: { id: string; vins: string[] }[]): string | null {
  const cars = new Set(vins);
  if (cars.size === 0) return null;
  return accounts.find((a) => a.vins.length === cars.size && new Set(a.vins).size === cars.size && a.vins.every((v) => cars.has(v)))?.id ?? null;
}
