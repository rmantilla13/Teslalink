// Calls to TeslaLink's own server functions (web/api), signed with the user's Supabase session.

import { supabase } from "./liveSource";

export type TeslaRegion = "na" | "eu" | "cn";

export interface AccountSummary {
  id: string;
  email: string | null;
  name: string | null;
  region: TeslaRegion;
  status: "connected" | "needs_reconnect" | "problem";
  statusDetail: string | null;
  /** Whether the account granted the command scopes (Grant control access). */
  controlAccess: boolean;
  vehicles: { vin: string; displayName: string; pollingEnabled: boolean; pollError: string | null }[];
}

export interface UsageSummary {
  /** This calendar month so far, all cars. */
  dataRequests: number;
  wakeRequests: number;
  /** USD at Tesla's published rates, before the $10 monthly credit. */
  estimatedCost: number;
  /** Projected for the full month at the current pace. */
  projectedCost: number;
}

export interface AccountsResponse {
  accounts: AccountSummary[];
  usage: UsageSummary;
  timeZone: string;
}

/** What the server still needs (names and yes/no only; the values never leave the server). */
export interface SetupResponse {
  settings: { name: string; what: string; set: boolean; problem: string | null }[];
  origin: string;
  publicKeyPath: string;
  publicKey: "ok" | "missing" | "unreadable";
}

export type PartnerRegion = "na" | "eu";

export interface ChargingSiteSummary {
  name: string; kind: "supercharger" | "destination"; distanceKm: number | null;
  availableStalls: number | null; totalStalls: number | null; closed: boolean;
}
export interface ReleaseNoteSummary { title: string; subtitle: string | null; description: string | null; version: string | null }
export interface KeysResponse {
  cars: { vin: string; displayName: string; paired: boolean | null; protocolRequired: boolean | null; firmware: string | null }[];
  pairingLink: string;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { data } = await supabase().auth.getSession();
  const token = data.session?.access_token;
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
  // Only the functions answer JSON. Anything else (the site's own page, when `npm run dev` serves
  // the site without them) means the server didn't answer at all.
  const body = (res.headers.get("content-type") ?? "").includes("application/json") ? await res.json().catch(() => null) : null;
  if (!body) throw new ApiError("TeslaLink's server didn't answer. (npm run dev serves the site only; vercel dev runs the server too.)", res.status);
  if (!res.ok) throw new ApiError((body as { error?: string }).error ?? `The server answered ${res.status}. Try again.`, res.status);
  return body as T;
}

export const api = {
  accounts: () => call<AccountsResponse>("/api/tesla/accounts"),
  /** Starts Tesla's sign-in; returns the URL to send the browser to. */
  connect: (region: TeslaRegion, reconnectAccountId?: string, control = false) =>
    call<{ url: string }>("/api/tesla/connect", { method: "POST", body: JSON.stringify({ region, reconnectAccountId, control }) }),
  disconnect: (accountId: string) => call<{ ok: true }>("/api/tesla/disconnect", { method: "POST", body: JSON.stringify({ accountId }) }),
  setPolling: (vin: string, enabled: boolean) => call<{ ok: true }>("/api/vehicles/polling", { method: "POST", body: JSON.stringify({ vin, enabled }) }),
  saveSettings: (s: { timeZone?: string; units?: "metric" | "imperial" }) =>
    call<{ ok: true }>("/api/settings", { method: "POST", body: JSON.stringify(s) }),
  /** Reads the car now instead of at its next scheduled reading (never wakes it). */
  refreshCar: (vin: string) => call<{ refreshed: boolean; reason?: "fresh" | "busy"; state: string | null }>("/api/vehicles/refresh", { method: "POST", body: JSON.stringify({ vin }) }),
  /** Wakes the car (Tesla bills it, $0.02) and brings its next reading forward. Owner only. */
  wakeCar: (vin: string) => call<{ woken: boolean; state: string | null; scheduled: boolean }>("/api/vehicles/wake", { method: "POST", body: JSON.stringify({ vin }) }),
  /** Superchargers near the car, or its software's release notes, from Tesla now (the car must be awake). */
  chargers: (vin: string) => call<{ sites: ChargingSiteSummary[] }>(`/api/vehicles/extra?vin=${encodeURIComponent(vin)}&kind=chargers`),
  releaseNotes: (vin: string) => call<{ notes: ReleaseNoteSummary[] }>(`/api/vehicles/extra?vin=${encodeURIComponent(vin)}&kind=notes`),
  /** Whether each of the account's cars has TeslaLink's virtual key. */
  keys: (accountId: string) => call<KeysResponse>(`/api/tesla/keys?accountId=${encodeURIComponent(accountId)}`),
  /** Asks Tesla for the account's cars again and adds new ones. */
  refresh: (accountId: string) => call<{ cars: number; added: number }>("/api/tesla/refresh", { method: "POST", body: JSON.stringify({ accountId }) }),
  setup: () => call<SetupResponse>("/api/setup"),
  /** Whether this site is registered with Tesla in a region; `register` registers it first. */
  partner: (region: PartnerRegion, register: boolean) =>
    call<{ region: PartnerRegion; domain: string; registered: boolean }>("/api/tesla/partner", { method: "POST", body: JSON.stringify({ region, register }) }),
};

/** An answer the server refused, with its status (403 means "not the owner"). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}
