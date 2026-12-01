// The live source: what the server logged, read with the signed-in user's Supabase session.
// Row-level security limits every query to the user's own rows; the server writes, people read
// (and edit their places).

import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import type { Geofence, RecordID, Vehicle } from "../core/models";
import {
  chargeFromRow, driveFromRow, geofenceFromRow, geofenceToRow, positionFromRow, sampleFromRow, stateFromRow, vehicleFromRow,
  type ChargeRow, type ChargeSampleRow, type DriveRow, type GeofenceRow, type PositionRow, type StateRow, type VehicleRow,
} from "./rows";
import type { CarState, CarStatus, DataSource, RangeQuery } from "./source";

const URL_ = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const ANON = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

/** True when this build knows its Supabase project, so signing in is possible. */
export const liveAvailable = Boolean(URL_ && ANON);

let client: SupabaseClient | null = null;
export function supabase(): SupabaseClient {
  if (!liveAvailable) throw new Error("This site isn't connected to its Supabase project yet.");
  client ??= createClient(URL_!, ANON!, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  return client;
}

const VEHICLE_COLUMNS = "id,user_id,vin,display_name,config,efficiency_kwh_per_km,latest_state,latest_snapshot,last_seen_at,sleep_blocker,poll_error,polling_enabled,next_poll_at,created_at,latest_place,account_id";
const PAGE = 1000; // PostgREST returns at most 1,000 rows per request by default.

/** Logger states (core) in the words the chip uses. */
export function carState(s: string | null | undefined): CarState {
  switch (s) {
    case "driving": case "charging": case "updating": case "asleep": case "suspended": case "offline": return s;
    default: return "online";
  }
}

export class LiveSource implements DataSource {
  private vehiclesByVin = new Map<string, VehicleRow>();
  private listeners = new Set<() => void>();
  private channel: RealtimeChannel | null = null;
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly db: SupabaseClient, private readonly userId: string) {
    this.channel = db.channel(`teslalink-${userId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "vehicles", filter: `user_id=eq.${userId}` }, () => this.changed())
      .on("postgres_changes", { event: "*", schema: "public", table: "drives", filter: `user_id=eq.${userId}` }, () => this.changed())
      .on("postgres_changes", { event: "*", schema: "public", table: "charges", filter: `user_id=eq.${userId}` }, () => this.changed())
      .subscribe();
  }

  private changed() {
    // A poll writes several rows at once: refresh once.
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    this.notifyTimer = setTimeout(() => { this.vehiclesByVin.clear(); this.listeners.forEach((l) => l()); }, 400);
  }

  private async vehicleRows(): Promise<VehicleRow[]> {
    if (this.vehiclesByVin.size === 0) {
      const { data, error } = await this.db.from("vehicles").select(VEHICLE_COLUMNS).order("created_at");
      if (error) throw error;
      for (const r of (data ?? []) as VehicleRow[]) this.vehiclesByVin.set(r.vin, r);
    }
    return [...this.vehiclesByVin.values()];
  }

  private async vehicleId(vin: string): Promise<number | null> {
    await this.vehicleRows();
    return this.vehiclesByVin.get(vin)?.id ?? null;
  }

  private async vinOf(vehicleId: number): Promise<string> {
    const rows = await this.vehicleRows();
    return rows.find((r) => r.id === vehicleId)?.vin ?? "";
  }

  async vehicles(): Promise<Vehicle[]> {
    return (await this.vehicleRows()).map(vehicleFromRow);
  }

  async status(vin: string): Promise<CarStatus> {
    await this.vehicleRows();
    const r = this.vehiclesByVin.get(vin);
    return {
      vin, state: carState(r?.latest_state), snapshot: r?.latest_snapshot ?? null,
      updatedAt: r?.last_seen_at ? Date.parse(r.last_seen_at) : null, sleepBlocker: r?.sleep_blocker ?? null,
      nextPollAt: r?.next_poll_at ? Date.parse(r.next_poll_at) : null, pollError: r?.poll_error ?? null,
      logging: r ? r.polling_enabled && r.account_id != null : false, since: r?.created_at ? Date.parse(r.created_at) : null,
      place: r?.latest_place?.address ? { address: r.latest_place.address, lat: r.latest_place.lat, lon: r.latest_place.lon } : null,
    };
  }

  /** All rows of a query, a page at a time. */
  private async all<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>, limit = Infinity): Promise<T[]> {
    const out: T[] = [];
    for (let from = 0; out.length < limit; from += PAGE) {
      const { data, error } = await build(from, from + PAGE - 1);
      if (error) throw error;
      const rows = (data ?? []) as T[];
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
    return out.slice(0, limit);
  }

  async drives(vin: string, q: RangeQuery = {}) {
    const id = await this.vehicleId(vin);
    if (id == null) return [];
    const rows = await this.all<DriveRow>((a, b) => {
      let query = this.db.from("drives").select("*").eq("vehicle_id", id).order("start_date", { ascending: false });
      if (q.from != null) query = query.gte("start_date", new Date(q.from).toISOString());
      if (q.to != null) query = query.lt("start_date", new Date(q.to).toISOString());
      return query.range(a, b);
    }, q.limit);
    return rows.map((r) => driveFromRow(r, vin));
  }

  async drive(id: RecordID) {
    const { data, error } = await this.db.from("drives").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    return data ? driveFromRow(data as DriveRow, await this.vinOf((data as DriveRow).vehicle_id)) : null;
  }

  async positions(driveID: RecordID) {
    const rows = await this.all<PositionRow>((a, b) => this.db.from("positions").select("*").eq("drive_id", driveID).order("ts").range(a, b));
    const vin = rows.length ? await this.vinOf(rows[0].vehicle_id) : "";
    return rows.map((r) => positionFromRow(r, vin));
  }

  async charges(vin: string, q: RangeQuery = {}) {
    const id = await this.vehicleId(vin);
    if (id == null) return [];
    const rows = await this.all<ChargeRow>((a, b) => {
      let query = this.db.from("charges").select("*").eq("vehicle_id", id).order("start_date", { ascending: false });
      if (q.from != null) query = query.gte("start_date", new Date(q.from).toISOString());
      if (q.to != null) query = query.lt("start_date", new Date(q.to).toISOString());
      return query.range(a, b);
    }, q.limit);
    return rows.map((r) => chargeFromRow(r, vin));
  }

  async charge(id: RecordID) {
    const { data, error } = await this.db.from("charges").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    return data ? chargeFromRow(data as ChargeRow, await this.vinOf((data as ChargeRow).vehicle_id)) : null;
  }

  async samples(sessionID: RecordID) {
    const rows = await this.all<ChargeSampleRow>((a, b) => this.db.from("charge_samples").select("*").eq("charge_id", sessionID).order("ts").range(a, b));
    return rows.map(sampleFromRow);
  }

  async states(vin: string, q: RangeQuery = {}) {
    const id = await this.vehicleId(vin);
    if (id == null) return [];
    const rows = await this.all<StateRow>((a, b) => {
      let query = this.db.from("states").select("*").eq("vehicle_id", id).order("start_date");
      // Every state that overlaps the range, as the server's store reads them: one that began
      // before `from` and still ran then (or still runs) counts, or the range would open with a
      // hole until the next change of state.
      if (q.from != null) query = query.or(`end_date.is.null,end_date.gte.${new Date(q.from).toISOString()}`);
      if (q.to != null) query = query.lt("start_date", new Date(q.to).toISOString());
      return query.range(a, b);
    }, q.limit);
    return rows.map((r) => stateFromRow(r, vin));
  }

  async timeZone() {
    const { data, error } = await this.db.from("user_settings").select("time_zone").eq("user_id", this.userId).maybeSingle();
    if (error) throw error;
    return (data as { time_zone: string | null } | null)?.time_zone ?? null;
  }

  async geofences() {
    const { data, error } = await this.db.from("geofences").select("*").order("name");
    if (error) throw error;
    return ((data ?? []) as GeofenceRow[]).map(geofenceFromRow);
  }

  async saveGeofence(g: Geofence) {
    const row = geofenceToRow(g, this.userId);
    const { data, error } = g.id != null
      ? await this.db.from("geofences").update(row).eq("id", g.id).select().single()
      : await this.db.from("geofences").insert(row).select().single();
    if (error) throw error;
    this.listeners.forEach((l) => l());
    return geofenceFromRow(data as GeofenceRow);
  }

  async deleteGeofence(id: RecordID) {
    const { error } = await this.db.from("geofences").delete().eq("id", id);
    if (error) throw error;
    this.listeners.forEach((l) => l());
  }

  async exportJSON() {
    const tables = ["vehicles", "geofences", "drives", "positions", "charges", "charge_samples", "states", "software_updates"] as const;
    const out: Record<string, unknown[]> = {};
    for (const t of tables) {
      out[t] = await this.all<Record<string, unknown>>((a, b) =>
        this.db.from(t).select(t === "vehicles" ? VEHICLE_COLUMNS : "*").order("id").range(a, b));
    }
    return JSON.stringify({ exportedAt: new Date().toISOString(), ...out }, null, 2);
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  reload() {
    this.vehiclesByVin.clear();
    this.listeners.forEach((l) => l());
  }

  close() {
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    if (this.channel) void this.db.removeChannel(this.channel);
    this.listeners.clear();
  }
}
