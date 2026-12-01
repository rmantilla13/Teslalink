// The core LogStore over Supabase Postgres, for one user. The service role bypasses row-level
// security, so every query here filters by user_id itself.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { ChargeSample, ChargeSession, Drive, Geofence, Millis, Position, RecordID, SoftwareUpdate, StateKind, StateRecord, Vehicle } from "../../src/core/models.js";
import type { LogStore, Range } from "../../src/core/store.js";
import { driveEnergyFromRange, restatedDriveEnergy } from "../../src/core/summarizers.js";
import {
  chargeFromRow, chargeToRow, driveFromRow, driveToRow, geofenceFromRow, geofenceToRow, positionFromRow, positionToRow, sampleFromRow, sampleToRow, stateFromRow,
  type ChargeRow, type ChargeSampleRow, type DriveRow, type GeofenceRow, type PositionRow, type StateRow,
} from "../../src/data/rows.js";

const iso = (t: Millis) => new Date(t).toISOString();
const PAGE = 1000;
/** Drive updates sent at once when restating energy. */
const RECOMPUTE_BATCH = 8;

function check<T>(r: { data: T | null; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
}

export class PgStore implements LogStore {
  private ids = new Map<string, number>();

  constructor(private readonly db: SupabaseClient, readonly userId: string) {}

  /** The vehicles row id for a VIN (cached). */
  private async vehicleId(vin: string): Promise<number> {
    const cached = this.ids.get(vin);
    if (cached != null) return cached;
    const row = check(await this.db.from("vehicles").select("id").eq("user_id", this.userId).eq("vin", vin).maybeSingle()) as { id: number } | null;
    if (!row) throw new Error(`No vehicle ${vin} for this user`);
    this.ids.set(vin, row.id);
    return row.id;
  }

  private async vinOf(vehicleId: number): Promise<string> {
    for (const [vin, id] of this.ids) if (id === vehicleId) return vin;
    const row = check(await this.db.from("vehicles").select("vin").eq("id", vehicleId).eq("user_id", this.userId).single()) as { vin: string };
    this.ids.set(row.vin, vehicleId);
    return row.vin;
  }

  private async all<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
    const out: T[] = [];
    for (let from = 0; ; from += PAGE) {
      const rows = check(await build(from, from + PAGE - 1)) as T[];
      out.push(...rows);
      if (rows.length < PAGE) return out;
    }
  }

  // MARK: Vehicles

  async upsertVehicle(v: Vehicle) {
    check(await this.db.from("vehicles").upsert({
      user_id: this.userId, vin: v.vin, display_name: v.displayName, config: v.config ?? null, efficiency_kwh_per_km: v.efficiencyKwhPerKm ?? null,
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id,vin" }));
  }

  async vehicles() {
    const rows = check(await this.db.from("vehicles").select("vin,display_name,config,efficiency_kwh_per_km").eq("user_id", this.userId).order("vin")) as
      { vin: string; display_name: string; config: Vehicle["config"]; efficiency_kwh_per_km: number | null }[];
    return rows.map((r) => ({ vin: r.vin, displayName: r.display_name, config: r.config, efficiencyKwhPerKm: r.efficiency_kwh_per_km }));
  }

  async vehicle(vin: string) {
    return (await this.vehicles()).find((v) => v.vin === vin) ?? null;
  }

  // MARK: Drives

  async saveDrive(d: Drive) {
    const row = driveToRow(d, this.userId, await this.vehicleId(d.vin));
    const saved = d.id != null
      ? check(await this.db.from("drives").update(row).eq("id", d.id).eq("user_id", this.userId).select().single())
      : check(await this.db.from("drives").insert(row).select().single());
    return driveFromRow(saved as unknown as DriveRow, d.vin);
  }

  async drives(vin: string, r: Range = {}) {
    const id = await this.vehicleId(vin);
    let q = this.db.from("drives").select("*").eq("user_id", this.userId).eq("vehicle_id", id).order("start_date", { ascending: false }).limit(r.limit ?? 10_000);
    if (r.from != null) q = q.gte("start_date", iso(r.from));
    if (r.to != null) q = q.lt("start_date", iso(r.to));
    return (check(await q) as DriveRow[]).map((row) => driveFromRow(row, vin));
  }

  async drive(id: RecordID) {
    const row = check(await this.db.from("drives").select("*").eq("id", id).eq("user_id", this.userId).maybeSingle()) as DriveRow | null;
    return row ? driveFromRow(row, await this.vinOf(row.vehicle_id)) : null;
  }

  async openDrive(vin: string) {
    const id = await this.vehicleId(vin);
    const row = check(await this.db.from("drives").select("*").eq("user_id", this.userId).eq("vehicle_id", id).is("end_date", null)
      .order("start_date", { ascending: false }).limit(1).maybeSingle()) as DriveRow | null;
    return row ? driveFromRow(row, vin) : null;
  }

  async drivesMissingAddresses(limit = 20) {
    const rows = check(await this.db.from("drives").select("*").eq("user_id", this.userId).not("end_date", "is", null)
      .or("and(start_address.is.null,start_latitude.not.is.null),and(end_address.is.null,end_latitude.not.is.null)")
      .order("start_date", { ascending: false }).limit(limit)) as DriveRow[];
    return Promise.all(rows.map(async (r) => driveFromRow(r, await this.vinOf(r.vehicle_id))));
  }

  async deleteDrive(id: RecordID) {
    check(await this.db.from("drives").delete().eq("id", id).eq("user_id", this.userId));
  }

  async recomputeDriveEnergy(vin: string, kwhPerKm: number, estimated: boolean) {
    const id = await this.vehicleId(vin);
    const consumption = { kwhPerKm, estimated };
    type Row = Pick<DriveRow, "id" | "distance_km" | "start_rated_range_km" | "end_rated_range_km" | "start_estimated">;
    const rows = await this.all<Row>((a, b) => this.db.from("drives").select("id,distance_km,start_rated_range_km,end_rated_range_km,start_estimated")
      .eq("user_id", this.userId).eq("vehicle_id", id).not("end_date", "is", null).eq("is_inferred", false).order("id").range(a, b));
    // One update per drive: each gets its own figure, and the identity id can't go through an
    // upsert. It only runs when the car's consumption figure changes, which is rare. Only the two
    // energy columns are written, so an address the geocoder fills in meanwhile isn't undone.
    for (let i = 0; i < rows.length; i += RECOMPUTE_BATCH) {
      await Promise.all(rows.slice(i, i + RECOMPUTE_BATCH).map(async (r) => {
        let energy: { energyUsedKwh: number | null; energyEstimated: boolean };
        if (r.start_estimated) {
          // Found already moving: only its readings say how its start was known (restatedDriveEnergy).
          const row = check(await this.db.from("drives").select("*").eq("id", r.id).eq("user_id", this.userId).single()) as DriveRow;
          energy = restatedDriveEnergy(driveFromRow(row, vin), await this.positions(r.id), consumption);
        } else {
          const e = driveEnergyFromRange({ distanceKm: r.distance_km, startRatedRangeKm: r.start_rated_range_km, endRatedRangeKm: r.end_rated_range_km }, kwhPerKm);
          energy = { energyUsedKwh: e, energyEstimated: e != null && estimated };
        }
        check(await this.db.from("drives").update({ energy_used_kwh: energy.energyUsedKwh, energy_estimated: energy.energyEstimated }).eq("id", r.id).eq("user_id", this.userId));
      }));
    }
  }

  // MARK: Positions

  async insertPositions(ps: Position[]) {
    if (ps.length === 0) return;
    const rows = await Promise.all(ps.map(async (p) => positionToRow(p, this.userId, await this.vehicleId(p.vin))));
    check(await this.db.from("positions").insert(rows));
  }

  async positions(driveID: RecordID) {
    const rows = await this.all<PositionRow>((a, b) => this.db.from("positions").select("*").eq("user_id", this.userId).eq("drive_id", driveID).order("ts").range(a, b));
    if (rows.length === 0) return [];
    const vin = await this.vinOf(rows[0].vehicle_id);
    return rows.map((r) => positionFromRow(r, vin));
  }

  async positionsBetween(vin: string, from: Millis, to: Millis) {
    const id = await this.vehicleId(vin);
    const rows = await this.all<PositionRow>((a, b) => this.db.from("positions").select("*").eq("user_id", this.userId).eq("vehicle_id", id)
      .gte("ts", iso(from)).lte("ts", iso(to)).order("ts").range(a, b));
    return rows.map((r) => positionFromRow(r, vin));
  }

  async lastPosition(vin: string) {
    const id = await this.vehicleId(vin);
    const row = check(await this.db.from("positions").select("*").eq("user_id", this.userId).eq("vehicle_id", id).order("ts", { ascending: false }).limit(1).maybeSingle()) as PositionRow | null;
    return row ? positionFromRow(row, vin) : null;
  }

  // MARK: Charges

  async saveCharge(c: ChargeSession) {
    const row = chargeToRow(c, this.userId, await this.vehicleId(c.vin));
    const saved = c.id != null
      ? check(await this.db.from("charges").update(row).eq("id", c.id).eq("user_id", this.userId).select().single())
      : check(await this.db.from("charges").insert(row).select().single());
    return chargeFromRow(saved as unknown as ChargeRow, c.vin);
  }

  async charges(vin: string, r: Range = {}) {
    const id = await this.vehicleId(vin);
    let q = this.db.from("charges").select("*").eq("user_id", this.userId).eq("vehicle_id", id).order("start_date", { ascending: false }).limit(r.limit ?? 10_000);
    if (r.from != null) q = q.gte("start_date", iso(r.from));
    if (r.to != null) q = q.lt("start_date", iso(r.to));
    return (check(await q) as ChargeRow[]).map((row) => chargeFromRow(row, vin));
  }

  async charge(id: RecordID) {
    const row = check(await this.db.from("charges").select("*").eq("id", id).eq("user_id", this.userId).maybeSingle()) as ChargeRow | null;
    return row ? chargeFromRow(row, await this.vinOf(row.vehicle_id)) : null;
  }

  async openCharge(vin: string) {
    const id = await this.vehicleId(vin);
    const row = check(await this.db.from("charges").select("*").eq("user_id", this.userId).eq("vehicle_id", id).is("end_date", null)
      .order("start_date", { ascending: false }).limit(1).maybeSingle()) as ChargeRow | null;
    return row ? chargeFromRow(row, vin) : null;
  }

  async chargesMissingAddresses(limit = 20) {
    const rows = check(await this.db.from("charges").select("*").eq("user_id", this.userId).is("address", null).not("latitude", "is", null)
      .order("start_date", { ascending: false }).limit(limit)) as ChargeRow[];
    return Promise.all(rows.map(async (r) => chargeFromRow(r, await this.vinOf(r.vehicle_id))));
  }

  async deleteCharge(id: RecordID) {
    check(await this.db.from("charges").delete().eq("id", id).eq("user_id", this.userId));
  }

  async insertSample(s: ChargeSample) {
    check(await this.db.from("charge_samples").insert(sampleToRow(s, this.userId)));
  }

  async samples(sessionID: RecordID) {
    const rows = await this.all<ChargeSampleRow>((a, b) => this.db.from("charge_samples").select("*").eq("user_id", this.userId).eq("charge_id", sessionID).order("ts").range(a, b));
    return rows.map(sampleFromRow);
  }

  // MARK: States and updates

  async beginState(kind: StateKind, vin: string, at: Millis) {
    const id = await this.vehicleId(vin);
    check(await this.db.from("states").update({ end_date: iso(at) }).eq("user_id", this.userId).eq("vehicle_id", id).is("end_date", null));
    check(await this.db.from("states").insert({ user_id: this.userId, vehicle_id: id, kind, start_date: iso(at) }));
  }

  async states(vin: string, r: Range = {}): Promise<StateRecord[]> {
    const id = await this.vehicleId(vin);
    const rows = await this.all<StateRow>((a, b) => {
      let q = this.db.from("states").select("*").eq("user_id", this.userId).eq("vehicle_id", id).order("start_date");
      if (r.from != null) q = q.or(`end_date.is.null,end_date.gte.${iso(r.from)}`);
      if (r.to != null) q = q.lt("start_date", iso(r.to));
      return q.range(a, b);
    });
    return rows.map((row) => stateFromRow(row, vin));
  }

  async beginUpdate(vin: string, version: string, at: Millis) {
    check(await this.db.from("software_updates").insert({ user_id: this.userId, vehicle_id: await this.vehicleId(vin), version, start_date: iso(at) }));
  }

  async finishUpdate(vin: string, at: Millis) {
    check(await this.db.from("software_updates").update({ end_date: iso(at) }).eq("user_id", this.userId).eq("vehicle_id", await this.vehicleId(vin)).is("end_date", null));
  }

  async updates(vin: string): Promise<SoftwareUpdate[]> {
    const rows = check(await this.db.from("software_updates").select("*").eq("user_id", this.userId).eq("vehicle_id", await this.vehicleId(vin))
      .order("start_date", { ascending: false })) as { id: number; version: string; start_date: string; end_date: string | null }[];
    return rows.map((r) => ({ id: r.id, vin, version: r.version, startDate: Date.parse(r.start_date), endDate: r.end_date ? Date.parse(r.end_date) : null }));
  }

  // MARK: Places

  async saveGeofence(g: Geofence) {
    const row = geofenceToRow(g, this.userId);
    const saved = g.id != null
      ? check(await this.db.from("geofences").update(row).eq("id", g.id).eq("user_id", this.userId).select().single())
      : check(await this.db.from("geofences").insert(row).select().single());
    return geofenceFromRow(saved as unknown as GeofenceRow);
  }

  private fenceCache: Geofence[] | null = null;
  async geofences() {
    // The logger asks for places on every effect; they don't change during a cron run.
    this.fenceCache ??= (check(await this.db.from("geofences").select("*").eq("user_id", this.userId).order("name")) as GeofenceRow[]).map(geofenceFromRow);
    return this.fenceCache;
  }

  async deleteGeofence(id: RecordID) {
    check(await this.db.from("geofences").delete().eq("id", id).eq("user_id", this.userId));
    this.fenceCache = null;
  }

  // MARK: Key-value

  async get<T>(key: string): Promise<T | null> {
    const row = check(await this.db.from("store_kv").select("value").eq("user_id", this.userId).eq("key", key).maybeSingle()) as { value: T } | null;
    return row?.value ?? null;
  }

  async set<T>(key: string, value: T | null) {
    if (value == null) check(await this.db.from("store_kv").delete().eq("user_id", this.userId).eq("key", key));
    else check(await this.db.from("store_kv").upsert({ user_id: this.userId, key, value, updated_at: new Date().toISOString() }, { onConflict: "user_id,key" }));
  }

  async exportJSON() {
    return JSON.stringify({ note: "Export from the site's Settings, which reads with your own session." });
  }
}
