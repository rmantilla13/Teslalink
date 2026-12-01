// Port of API/FleetAPIClient.swift: a read-only Tesla Fleet API client. It never sends commands
// and never wakes the car. Every request is reported through onRequest with its billing kind
// (requestKind below): Tesla bills some endpoints for every answer below status 500 and doesn't
// charge for others at all, so the counter has to know which is which.

import type { Millis, OnlineState, VehicleSnapshot } from "../models.js";
import type { VehicleDataSource } from "../logger.js";
import { FLEET_API_BASE, type FleetRegion } from "./accounts.js";
import type { AccessTokenProvider } from "./auth.js";
import { onlineState, snapshotFromVehicleData, type RawVehicleData, type VehicleSummary } from "./models.js";

export type FleetErrorCode =
  | "token_expired" // 401 after a refresh
  | "vehicle_unavailable" // 408: asleep or offline, can't answer vehicle_data
  | "not_registered_in_region" // 412: the partner domain isn't registered in this region
  | "wrong_region" // 421: the account lives in another region
  | "rate_limited" // 429
  | "http"
  | "decoding";

export class FleetError extends Error {
  constructor(readonly code: FleetErrorCode, message: string, readonly status: number | null = null, readonly retryAfterS: number | null = null, readonly body: string | null = null) {
    super(message);
    this.name = "FleetError";
  }
}

/** Location needs the location_data endpoint on current firmware. */
export const DATA_ENDPOINTS = "charge_state;climate_state;drive_state;location_data;vehicle_config;vehicle_state";

/** How Tesla prices a Fleet API request (developer.tesla.com, endpoints with pricing_category
 *  null are free, checked 2026-12-01):
 *  data: a billed read (vehicle_data, nearby_charging_sites, specs), $0.002.
 *  wake: wake_up, $0.02.
 *  command: signed_command and the older /command/* endpoints, $0.001.
 *  free: not charged at all: the vehicle list, one vehicle's connection state, the cached data,
 *    release notes, fleet_status, fleet_telemetry_config*, /products and /users/*. */
export type RequestKind = "data" | "wake" | "command" | "free";

const FREE_VEHICLE_ENDPOINTS = new Set(["vehicle_data_cached", "release_notes"]);

/** The billing kind of a Fleet API path (the query string and host are ignored). Matched by whole
 *  path segments, so vehicle_data_cached isn't taken for vehicle_data. Anything not known to be
 *  free counts as a billed read: guessing too high only overstates the cost meter, guessing too
 *  low would hide a real charge. */
export function requestKind(path: string): RequestKind {
  const parts = path.replace(/^[a-z]+:\/\/[^/]+/i, "").split(/[?#]/)[0].split("/").filter(Boolean);
  if (parts[0] !== "api" || parts[1] !== "1") return "data";
  const [, , area, id, endpoint] = parts;
  if (area === "products") return "free";
  if (area === "users") return "free";
  if (area !== "vehicles") return "data";
  if (id == null) return "free"; // the list of vehicles
  // Account-wide reads that sit where a VIN would: fleet_status and the telemetry config.
  if (id === "fleet_status" || id.startsWith("fleet_telemetry_config")) return "free";
  if (endpoint == null) return "free"; // one vehicle: its connection state, never wakes it
  if (endpoint === "wake_up") return "wake";
  if (endpoint === "signed_command" || endpoint === "command") return "command";
  if (FREE_VEHICLE_ENDPOINTS.has(endpoint) || endpoint.startsWith("fleet_telemetry_config")) return "free";
  return "data";
}

/** One request that got an HTTP answer. Tesla bills a billed kind for any status below 500. */
export interface RequestInfo { path: string; status: number; kind: RequestKind }

export class FleetClient implements VehicleDataSource {
  readonly region: FleetRegion;
  private readonly tokens: AccessTokenProvider;
  private readonly fetchFn: typeof fetch;
  private readonly onRequest?: (info: RequestInfo) => void;

  constructor(opts: { region: FleetRegion; tokens: AccessTokenProvider; fetch?: typeof fetch; onRequest?: (info: RequestInfo) => void }) {
    this.region = opts.region;
    this.tokens = opts.tokens;
    this.fetchFn = opts.fetch ?? fetch;
    this.onRequest = opts.onRequest;
  }

  vehicles(): Promise<VehicleSummary[]> {
    return this.get<VehicleSummary[]>("/api/1/vehicles", {});
  }

  /** Connectivity only. Doesn't wake the car and isn't charged for, so it's the right call while
   *  letting it sleep. */
  async status(vin: string, _now?: Millis): Promise<OnlineState> {
    const v = await this.get<VehicleSummary>(`/api/1/vehicles/${encodeURIComponent(vin)}`, {});
    return onlineState(v.state) ?? "offline";
  }

  /** Full data. Keeps an awake car awake; fails with vehicle_unavailable if it's asleep. */
  async vehicleData(vin: string, now: Millis = Date.now()): Promise<VehicleSnapshot> {
    const raw = await this.get<RawVehicleData>(`/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data`, { endpoints: DATA_ENDPOINTS });
    return snapshotFromVehicleData(raw, now);
  }

  /** Superchargers and destination chargers near the car, with free stalls (raw; see extras.ts).
   *  Billed like vehicle_data. */
  nearbyChargingSites(vin: string): Promise<unknown> {
    return this.get<unknown>(`/api/1/vehicles/${encodeURIComponent(vin)}/nearby_charging_sites`, {});
  }

  /** The release notes of the car's software (raw; see extras.ts). Free. */
  releaseNotes(vin: string): Promise<unknown> {
    return this.get<unknown>(`/api/1/vehicles/${encodeURIComponent(vin)}/release_notes`, {});
  }

  /** Whether each car has TeslaLink's key and needs signed commands (raw; see extras.ts). A read,
   *  though Tesla takes it as a POST. Free. */
  fleetStatus(vins: string[]): Promise<unknown> {
    return this.get<unknown>("/api/1/vehicles/fleet_status", {}, false, { vins });
  }

  private async get<T>(path: string, query: Record<string, string>, retried = false, body?: unknown): Promise<T> {
    const qs = new URLSearchParams(query).toString();
    const url = `${FLEET_API_BASE[this.region]}${path}${qs ? `?${qs}` : ""}`;
    const token = retried ? await this.tokens.forceRefresh() : await this.tokens.validAccessToken();
    const res = await this.fetchFn(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    this.onRequest?.({ path, status: res.status, kind: requestKind(path) });
    const text = await res.text();
    if (res.ok) {
      let env: { response?: T; error?: string };
      try { env = JSON.parse(text); } catch (e) { throw new FleetError("decoding", `Unreadable answer from Tesla: ${(e as Error).message}`, res.status); }
      if (env.response == null) throw new FleetError("decoding", env.error ?? "Empty answer from Tesla", res.status);
      return env.response;
    }
    switch (res.status) {
      case 401:
        if (!retried) return this.get<T>(path, query, true, body);
        throw new FleetError("token_expired", "Tesla needs you to sign in again.", 401);
      case 408: throw new FleetError("vehicle_unavailable", "The car is asleep or offline.", 408);
      case 412: throw new FleetError("not_registered_in_region", "FZERO isn't registered in this Tesla region yet.", 412, null, text.slice(0, 500));
      case 421: throw new FleetError("wrong_region", "This Tesla account lives in another region.", 421, null, text.slice(0, 500));
      case 429: {
        const after = Number(res.headers.get("retry-after"));
        throw new FleetError("rate_limited", "Tesla asked us to slow down.", 429, isFinite(after) && after > 0 ? after : null);
      }
      default: throw new FleetError("http", `Tesla answered ${res.status}.`, res.status, null, text.slice(0, 500));
    }
  }
}
