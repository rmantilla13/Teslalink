// Port of API/FleetAPIClient.swift: a read-only Tesla Fleet API client. It never sends commands
// and never wakes the car. Every request is reported through onRequest, because Tesla bills each
// one that comes back below status 500.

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

export interface RequestInfo { path: string; status: number; kind: "data" | "list" }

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
    return this.get<VehicleSummary[]>("/api/1/vehicles", {}, "list");
  }

  /** Connectivity only. Doesn't wake the car, so it's the right call while letting it sleep. */
  async status(vin: string, _now?: Millis): Promise<OnlineState> {
    const v = await this.get<VehicleSummary>(`/api/1/vehicles/${encodeURIComponent(vin)}`, {}, "data");
    return onlineState(v.state) ?? "offline";
  }

  /** Full data. Keeps an awake car awake; fails with vehicle_unavailable if it's asleep. */
  async vehicleData(vin: string, now: Millis = Date.now()): Promise<VehicleSnapshot> {
    const raw = await this.get<RawVehicleData>(`/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data`, { endpoints: DATA_ENDPOINTS }, "data");
    return snapshotFromVehicleData(raw, now);
  }

  /** Superchargers and destination chargers near the car, with free stalls (raw; see extras.ts). */
  nearbyChargingSites(vin: string): Promise<unknown> {
    return this.get<unknown>(`/api/1/vehicles/${encodeURIComponent(vin)}/nearby_charging_sites`, {}, "data");
  }

  /** The release notes of the car's software (raw; see extras.ts). */
  releaseNotes(vin: string): Promise<unknown> {
    return this.get<unknown>(`/api/1/vehicles/${encodeURIComponent(vin)}/release_notes`, {}, "data");
  }

  /** Whether each car has TeslaLink's key and needs signed commands (raw; see extras.ts). A read,
   *  though Tesla takes it as a POST. */
  fleetStatus(vins: string[]): Promise<unknown> {
    return this.get<unknown>("/api/1/vehicles/fleet_status", {}, "data", false, { vins });
  }

  private async get<T>(path: string, query: Record<string, string>, kind: RequestInfo["kind"], retried = false, body?: unknown): Promise<T> {
    const qs = new URLSearchParams(query).toString();
    const url = `${FLEET_API_BASE[this.region]}${path}${qs ? `?${qs}` : ""}`;
    const token = retried ? await this.tokens.forceRefresh() : await this.tokens.validAccessToken();
    const res = await this.fetchFn(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    this.onRequest?.({ path, status: res.status, kind });
    const text = await res.text();
    if (res.ok) {
      let env: { response?: T; error?: string };
      try { env = JSON.parse(text); } catch (e) { throw new FleetError("decoding", `Unreadable answer from Tesla: ${(e as Error).message}`, res.status); }
      if (env.response == null) throw new FleetError("decoding", env.error ?? "Empty answer from Tesla", res.status);
      return env.response;
    }
    switch (res.status) {
      case 401:
        if (!retried) return this.get<T>(path, query, kind, true, body);
        throw new FleetError("token_expired", "Tesla needs you to sign in again.", 401);
      case 408: throw new FleetError("vehicle_unavailable", "The car is asleep or offline.", 408);
      case 412: throw new FleetError("not_registered_in_region", "TeslaLink isn't registered in this Tesla region yet.", 412, null, text.slice(0, 500));
      case 421: throw new FleetError("wrong_region", "This Tesla account lives in another region.", 421, null, text.slice(0, 500));
      case 429: {
        const after = Number(res.headers.get("retry-after"));
        throw new FleetError("rate_limited", "Tesla asked us to slow down.", 429, isFinite(after) && after > 0 ? after : null);
      }
      default: throw new FleetError("http", `Tesla answered ${res.status}.`, res.status, null, text.slice(0, 500));
    }
  }
}
