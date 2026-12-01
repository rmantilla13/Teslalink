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
  /** Charging commands (start, stop, limit, charge port) need their own scope. */
  chargingAccess: boolean;
  vehicles: { vin: string; displayName: string; pollingEnabled: boolean; pollError: string | null }[];
}

export interface UsageSummary {
  /** This calendar month so far (UTC), all cars. Billed readings ($0.002 each). */
  dataRequests: number;
  /** Connection checks, release notes and key checks: Tesla doesn't charge for these. Missing
   *  from servers older than the count; null while the database can't keep it (before the
   *  free_requests migration). */
  freeRequests?: number | null;
  wakeRequests: number;
  commandRequests: number;
  /** USD billed so far at Tesla's published rates, before the monthly credit. */
  estimatedCost: number;
  /** Tesla's monthly credit (USD), per developer account: one credit for all the cars. */
  monthlyCredit?: number;
  /** What's left of estimatedCost after the credit. */
  costAfterCredit?: number;
  /** How many days of counts the projection is based on. */
  daysOfData?: number;
  /** The whole month at this pace, before the credit; null until there are 3 days of counts. */
  projection?: number | null;
  projectionAfterCredit?: number | null;
  /** Older apps' projection: the projection, or the cost so far until there is one. */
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
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
    });
  } catch {
    throw new ApiError("FZERO's server didn't answer. Check the connection and try again.", NO_ANSWER);
  }
  // Only the functions answer JSON. Anything else (a gateway error page, or the site's own page
  // when `npm run dev` serves the site without them) means the server didn't answer at all.
  const body = (res.headers.get("content-type") ?? "").includes("application/json") ? await res.json().catch(() => null) : null;
  if (!body) {
    throw new ApiError(import.meta.env.DEV ? "FZERO's server didn't answer. (npm run dev serves the site only; vercel dev runs the server too.)"
      : "FZERO's server didn't answer. Try again.", NO_ANSWER);
  }
  if (!res.ok) throw new ApiError((body as { error?: string }).error ?? `The server answered ${res.status}. Try again.`, res.status);
  return body as T;
}

/** What a signed command came to. "maybe": it may have run (Tesla's server didn't say); check the
 *  car before sending it again. */
export type CommandOutcome = "pending" | "ok" | "failed" | "maybe" | "not_paired" | "asleep" | "refused" | "error";
export type ControlGroup = "security" | "climate" | "charging" | "closures";
export interface ControlCommand {
  name: string;
  label: string;
  group: ControlGroup;
  /** Asked before sending (unlock, opening the frunk or trunk, Sentry off, venting the windows). */
  confirm: string | null;
  /** Whether the account granted what this command needs; `why` says what's missing. */
  available: boolean;
  why: string | null;
}
export interface ControlHistoryItem { id: number; command: string; label: string; outcome: CommandOutcome; detail: string | null; requestedAt: number }
export interface ControlsResponse {
  /** Everything's in place to send commands; otherwise `problem` says what's missing. */
  ready: boolean;
  problem: string | null;
  /** Where the owner adds TeslaLink's key to a car (opened on the phone with the Tesla app). */
  pairingUrl: string;
  commands: ControlCommand[];
  history: ControlHistoryItem[];
}
export interface CommandAnswer { outcome: CommandOutcome; detail: string; method?: "hmac" | "detached" }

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
  /** The car controls the owner can use on this car, and the latest commands sent. */
  controls: (vin: string) => call<ControlsResponse>(`/api/vehicles/command?vin=${encodeURIComponent(vin)}`),
  /** Sends one signed command (owner only). `confirmed` must be true for the ones that ask first. */
  command: (vin: string, command: string, opts: { celsius?: number; percent?: number; confirmed?: boolean } = {}) =>
    call<CommandAnswer>("/api/vehicles/command", { method: "POST", body: JSON.stringify({ vin, command, ...opts }) }),
  /** Checks that the car knows TeslaLink's key (a handshake, nothing changes on the car). */
  checkConnection: (vin: string) => call<CommandAnswer>("/api/vehicles/command", { method: "POST", body: JSON.stringify({ vin, command: "check_connection" }) }),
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

/** ApiError.status when no answer came back (the connection dropped, or something other than
 *  TeslaLink's functions answered): a request that was sent may still have been carried out. */
export const NO_ANSWER = 0;

/** An answer the server refused, with its status (403 means "not the owner"; NO_ANSWER: none came). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}
