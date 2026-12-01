// Port of Storage/LogStore.swift's interface. Async so it can be backed by Postgres on the server
// (web/api/_lib/pgStore.ts) or by memory in tests (MemoryLogStore).

import type {
  ChargeSample, ChargeSession, Drive, Geofence, Millis, Position, RecordID, SoftwareUpdate, StateKind, StateRecord, Vehicle,
} from "./models.js";
import { restatedDriveEnergy } from "./summarizers.js";

export interface Range { from?: Millis; to?: Millis; limit?: number }

export interface LogStore {
  upsertVehicle(v: Vehicle): Promise<void>;
  vehicles(): Promise<Vehicle[]>;
  vehicle(vin: string): Promise<Vehicle | null>;

  /** Inserts (no id) or updates (id) a drive; returns it with its id. */
  saveDrive(d: Drive): Promise<Drive>;
  /** Newest first, by start date. */
  drives(vin: string, range?: Range): Promise<Drive[]>;
  drive(id: RecordID): Promise<Drive | null>;
  openDrive(vin: string): Promise<Drive | null>;
  /** Closed drives with coordinates but no street address yet (newest first). */
  drivesMissingAddresses(limit?: number): Promise<Drive[]>;
  deleteDrive(id: RecordID): Promise<void>;
  /** Restates the energy of every closed, followed drive of a car for a new consumption figure
   *  (rated range lost × kwhPerKm; null under a kilometre or without range lost), by
   *  restatedDriveEnergy: a drive found already moving is summarized again from its readings, so
   *  one whose start couldn't be worked out keeps no energy, and one whose start was worked out
   *  stays an estimate. */
  recomputeDriveEnergy(vin: string, kwhPerKm: number, estimated: boolean): Promise<void>;

  insertPositions(ps: Position[]): Promise<void>;
  /** Oldest first. */
  positions(driveID: RecordID): Promise<Position[]>;
  positionsBetween(vin: string, from: Millis, to: Millis): Promise<Position[]>;
  lastPosition(vin: string): Promise<Position | null>;

  saveCharge(c: ChargeSession): Promise<ChargeSession>;
  charges(vin: string, range?: Range): Promise<ChargeSession[]>;
  charge(id: RecordID): Promise<ChargeSession | null>;
  openCharge(vin: string): Promise<ChargeSession | null>;
  chargesMissingAddresses(limit?: number): Promise<ChargeSession[]>;
  deleteCharge(id: RecordID): Promise<void>;
  insertSample(s: ChargeSample): Promise<void>;
  /** Oldest first. */
  samples(sessionID: RecordID): Promise<ChargeSample[]>;

  /** Closes the open state record and opens a new one. */
  beginState(kind: StateKind, vin: string, at: Millis): Promise<void>;
  /** States overlapping [from, to), oldest first. */
  states(vin: string, range?: Range): Promise<StateRecord[]>;
  beginUpdate(vin: string, version: string, at: Millis): Promise<void>;
  finishUpdate(vin: string, at: Millis): Promise<void>;
  updates(vin: string): Promise<SoftwareUpdate[]>;

  saveGeofence(g: Geofence): Promise<Geofence>;
  geofences(): Promise<Geofence[]>;
  deleteGeofence(id: RecordID): Promise<void>;

  /** Small key-value settings (the logger's checkpoints). */
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T | null): Promise<void>;

  exportJSON(): Promise<string>;
}

const inRange = (t: Millis, r: Range = {}) => t >= (r.from ?? -Infinity) && t < (r.to ?? Infinity);
const copy = <T>(x: T): T => structuredClone(x);

/** Everything in memory. Mirrors the SQLite store's ordering and semantics. */
export class MemoryLogStore implements LogStore {
  private nextID = 1;
  private vehiclesByVin = new Map<string, Vehicle>();
  private drivesByID = new Map<RecordID, Drive>();
  private positionList: Position[] = [];
  private chargesByID = new Map<RecordID, ChargeSession>();
  private sampleList: ChargeSample[] = [];
  private stateList: StateRecord[] = [];
  private updateList: SoftwareUpdate[] = [];
  private fences = new Map<RecordID, Geofence>();
  private kv = new Map<string, unknown>();

  private id() { return this.nextID++; }

  async upsertVehicle(v: Vehicle) { this.vehiclesByVin.set(v.vin, copy(v)); }
  async vehicles() { return [...this.vehiclesByVin.values()].sort((a, b) => a.vin.localeCompare(b.vin)).map(copy); }
  async vehicle(vin: string) { const v = this.vehiclesByVin.get(vin); return v ? copy(v) : null; }

  async saveDrive(d: Drive) {
    const saved = { ...copy(d), id: d.id ?? this.id() };
    this.drivesByID.set(saved.id, saved);
    return copy(saved);
  }
  async drives(vin: string, r: Range = {}) {
    return [...this.drivesByID.values()].filter((d) => d.vin === vin && inRange(d.startDate, r))
      .sort((a, b) => b.startDate - a.startDate).slice(0, r.limit ?? 10_000).map(copy);
  }
  async drive(id: RecordID) { const d = this.drivesByID.get(id); return d ? copy(d) : null; }
  async openDrive(vin: string) {
    const open = [...this.drivesByID.values()].filter((d) => d.vin === vin && d.endDate == null).sort((a, b) => b.startDate - a.startDate)[0];
    return open ? copy(open) : null;
  }
  async drivesMissingAddresses(limit = 20) {
    return [...this.drivesByID.values()].filter((d) => d.endDate != null).sort((a, b) => b.startDate - a.startDate).slice(0, 500)
      .filter((d) => (d.startAddress == null && d.startLatitude != null) || (d.endAddress == null && d.endLatitude != null))
      .slice(0, limit).map(copy);
  }
  async deleteDrive(id: RecordID) {
    this.drivesByID.delete(id);
    this.positionList = this.positionList.map((p) => (p.driveID === id ? { ...p, driveID: null } : p));
  }

  async recomputeDriveEnergy(vin: string, kwhPerKm: number, estimated: boolean) {
    for (const d of this.drivesByID.values()) {
      if (d.vin !== vin || d.endDate == null || d.isInferred) continue;
      Object.assign(d, restatedDriveEnergy(d, d.startEstimated ? await this.positions(d.id!) : [], { kwhPerKm, estimated }));
    }
  }

  async insertPositions(ps: Position[]) { for (const p of ps) this.positionList.push({ ...copy(p), id: this.id() }); }
  async positions(driveID: RecordID) {
    return this.positionList.filter((p) => p.driveID === driveID).sort((a, b) => a.timestamp - b.timestamp).map(copy);
  }
  async positionsBetween(vin: string, from: Millis, to: Millis) {
    return this.positionList.filter((p) => p.vin === vin && p.timestamp >= from && p.timestamp <= to).sort((a, b) => a.timestamp - b.timestamp).map(copy);
  }
  async lastPosition(vin: string) {
    const mine = this.positionList.filter((p) => p.vin === vin);
    if (mine.length === 0) return null;
    return copy(mine.reduce((a, b) => (b.timestamp >= a.timestamp ? b : a)));
  }

  async saveCharge(c: ChargeSession) {
    const saved = { ...copy(c), id: c.id ?? this.id() };
    this.chargesByID.set(saved.id, saved);
    return copy(saved);
  }
  async charges(vin: string, r: Range = {}) {
    return [...this.chargesByID.values()].filter((c) => c.vin === vin && inRange(c.startDate, r))
      .sort((a, b) => b.startDate - a.startDate).slice(0, r.limit ?? 10_000).map(copy);
  }
  async charge(id: RecordID) { const c = this.chargesByID.get(id); return c ? copy(c) : null; }
  async openCharge(vin: string) {
    const open = [...this.chargesByID.values()].filter((c) => c.vin === vin && c.endDate == null).sort((a, b) => b.startDate - a.startDate)[0];
    return open ? copy(open) : null;
  }
  async chargesMissingAddresses(limit = 20) {
    return [...this.chargesByID.values()].sort((a, b) => b.startDate - a.startDate).slice(0, 500)
      .filter((c) => c.address == null && c.latitude != null).slice(0, limit).map(copy);
  }
  async deleteCharge(id: RecordID) {
    this.chargesByID.delete(id);
    this.sampleList = this.sampleList.filter((s) => s.sessionID !== id);
  }
  async insertSample(s: ChargeSample) { this.sampleList.push({ ...copy(s), id: this.id() }); }
  async samples(sessionID: RecordID) {
    return this.sampleList.filter((s) => s.sessionID === sessionID).sort((a, b) => a.timestamp - b.timestamp).map(copy);
  }

  async beginState(kind: StateKind, vin: string, at: Millis) {
    for (const s of this.stateList) if (s.vin === vin && s.endDate == null) s.endDate = at;
    this.stateList.push({ id: this.id(), vin, kind, startDate: at, endDate: null });
  }
  async states(vin: string, r: Range = {}) {
    const from = r.from ?? -Infinity, to = r.to ?? Infinity;
    return this.stateList.filter((s) => s.vin === vin && (s.endDate == null || s.endDate >= from) && s.startDate < to)
      .sort((a, b) => a.startDate - b.startDate).map(copy);
  }
  async beginUpdate(vin: string, version: string, at: Millis) { this.updateList.push({ id: this.id(), vin, version, startDate: at, endDate: null }); }
  async finishUpdate(vin: string, at: Millis) { for (const u of this.updateList) if (u.vin === vin && u.endDate == null) u.endDate = at; }
  async updates(vin: string) { return this.updateList.filter((u) => u.vin === vin).sort((a, b) => b.startDate - a.startDate).map(copy); }

  async saveGeofence(g: Geofence) {
    const saved = { ...copy(g), id: g.id ?? this.id() };
    this.fences.set(saved.id, saved);
    return copy(saved);
  }
  async geofences() { return [...this.fences.values()].sort((a, b) => a.name.localeCompare(b.name)).map(copy); }
  async deleteGeofence(id: RecordID) {
    this.fences.delete(id);
    for (const d of this.drivesByID.values()) {
      if (d.startGeofenceID === id) d.startGeofenceID = null;
      if (d.endGeofenceID === id) d.endGeofenceID = null;
    }
    for (const c of this.chargesByID.values()) if (c.geofenceID === id) c.geofenceID = null;
  }

  async get<T>(key: string) { return this.kv.has(key) ? copy(this.kv.get(key) as T) : null; }
  async set<T>(key: string, value: T | null) { if (value == null) this.kv.delete(key); else this.kv.set(key, copy(value)); }

  async exportJSON() {
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      vehicles: [...this.vehiclesByVin.values()], geofences: [...this.fences.values()],
      drives: [...this.drivesByID.values()], positions: this.positionList,
      charges: [...this.chargesByID.values()], chargeSamples: this.sampleList,
      states: this.stateList, softwareUpdates: this.updateList,
    }, null, 2);
  }
}
