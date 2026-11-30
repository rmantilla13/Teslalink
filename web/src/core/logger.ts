// Port of Engine/VehicleLogger.swift: runs the state machine for one car against a data source
// and writes the log. It's "ticked": call poll() whenever there's a chance to run (a cron run on
// the server, a loop in the tests); it does the next request if one is due and says when it
// would like to run again. Its whole memory round-trips through the store, so every cron run can
// build a fresh logger, restore, poll and save.

import { estimateEfficiency, reconcileGap } from "./analytics.js";
import { nearestGeofence } from "./geo.js";
import type { ChargeSample, ChargeSession, Drive, Millis, OnlineState, Position, VehicleSnapshot } from "./models.js";
import { DEFAULT_SETTINGS, VehicleStateMachine, type LoggerEffect, type LoggerEvent, type LoggerSettings, type LoggerState, type MachineState, type PollPlan, type SleepBlocker } from "./stateMachine.js";
import type { LogStore } from "./store.js";
import { summarizeCharge, summarizeDrive } from "./summarizers.js";

/** Anything that can answer "how's the car?": the Fleet API today, Fleet Telemetry tomorrow, a
 *  simulated car in the tests. Errors carrying code "vehicle_unavailable" mean the car fell asleep or went offline;
 *  code "rate_limited" may carry retryAfterS. */
export interface VehicleDataSource {
  /** Connectivity without waking the car. */
  status(vin: string, now: Millis): Promise<OnlineState>;
  vehicleData(vin: string, now: Millis): Promise<VehicleSnapshot>;
}

const errorCode = (e: unknown): string | undefined => (typeof e === "object" && e && "code" in e ? String((e as { code: unknown }).code) : undefined);
const retryAfter = (e: unknown): number | null => {
  const v = typeof e === "object" && e && "retryAfterS" in e ? (e as { retryAfterS: unknown }).retryAfterS : null;
  return typeof v === "number" && isFinite(v) ? v : null;
};

/** Errors the logger reports up instead of quietly retrying. */
const FATAL_CODES = new Set(["token_expired", "not_registered_in_region", "wrong_region"]);

/** How many leftover open drives (and charges) one opening closes at most. */
const STRAY_LIMIT = 20;

export interface LoggerCheckpoint {
  machine: MachineState;
  dueAt: Millis;
  latest: VehicleSnapshot | null;
}

export const checkpointKey = (vin: string) => `logger.${vin}`;

export function positionFromSnapshot(s: VehicleSnapshot, driveID: number | null): Position | null {
  if (s.latitude == null || s.longitude == null) return null;
  return {
    vin: s.vin, driveID, timestamp: s.timestamp, latitude: s.latitude, longitude: s.longitude, elevationM: s.elevationM ?? null,
    speedKmh: s.speedKmh ?? null, powerKw: s.powerKw ?? null, odometerKm: s.odometerKm ?? null, batteryLevel: s.batteryLevel ?? null,
    ratedRangeKm: s.ratedRangeKm ?? null, outsideTempC: s.outsideTempC ?? null, insideTempC: s.insideTempC ?? null, source: "vehicle",
  };
}

export function sampleFromSnapshot(s: VehicleSnapshot, sessionID: number): ChargeSample {
  return {
    sessionID, timestamp: s.timestamp, batteryLevel: s.batteryLevel ?? null, usableBatteryLevel: s.usableBatteryLevel ?? null,
    ratedRangeKm: s.ratedRangeKm ?? null, idealRangeKm: s.idealRangeKm ?? null, chargeEnergyAddedKwh: s.chargeEnergyAddedKwh ?? null,
    chargerPowerKw: s.chargerPowerKw ?? null, chargerVoltage: s.chargerVoltage ?? null, chargerActualCurrent: s.chargerActualCurrent ?? null,
    chargerPhases: s.chargerPhases ?? null, outsideTempC: s.outsideTempC ?? null,
    fastChargerType: s.fastChargerPresent === true ? (s.fastChargerType ?? "DC") : null,
  };
}

export class VehicleLogger {
  readonly vin: string;
  private readonly source: VehicleDataSource;
  private readonly store: LogStore;
  private readonly timeZone?: string;
  private machine: VehicleStateMachine;
  private dueAtMs: Millis = -Infinity;
  latest: VehicleSnapshot | null = null;
  lastError: string | null = null;

  private constructor(opts: { vin: string; source: VehicleDataSource; store: LogStore; settings: LoggerSettings; timeZone?: string; checkpoint: LoggerCheckpoint | null }) {
    this.vin = opts.vin;
    this.source = opts.source;
    this.store = opts.store;
    this.timeZone = opts.timeZone;
    this.machine = new VehicleStateMachine(opts.settings, opts.checkpoint?.machine ?? null);
    this.dueAtMs = opts.checkpoint?.dueAt ?? -Infinity;
    this.latest = opts.checkpoint?.latest ?? null;
  }

  /** A logger restored from its last checkpoint in the store. */
  static async open(opts: { vin: string; source: VehicleDataSource; store: LogStore; settings?: Partial<LoggerSettings>; timeZone?: string }): Promise<VehicleLogger> {
    const checkpoint = await opts.store.get<LoggerCheckpoint>(checkpointKey(opts.vin));
    const logger = new VehicleLogger({ ...opts, settings: { ...DEFAULT_SETTINGS, ...opts.settings }, checkpoint });
    await logger.closeStrays();
    return logger;
  }

  /** Drives and charges still open in the store while the machine has moved on (a write that
   *  failed, a lost checkpoint) are finished at their last recorded moment, so they can't stay
   *  "in progress" for ever. Several can have piled up, so it keeps going (up to a limit) until
   *  none is left, and stops if one won't close. */
  private async closeStrays() {
    const { store, vin } = this;
    const tag = this.machine.state.tag;
    try {
      if (tag !== "driving") {
        for (let i = 0, last: number | null = null; i < STRAY_LIMIT; i++) {
          const d = await store.openDrive(vin);
          if (d?.id == null || d.id === last) break;
          last = d.id;
          const positions = await store.positions(d.id);
          await this.applyOne({ kind: "finishDrive", at: positions.reduce((t, p) => Math.max(t, p.timestamp), d.startDate) });
        }
      }
      if (tag !== "charging") {
        for (let i = 0, last: number | null = null; i < STRAY_LIMIT; i++) {
          const c = await store.openCharge(vin);
          if (c?.id == null || c.id === last) break;
          last = c.id;
          const samples = await store.samples(c.id);
          await this.applyOne({ kind: "finishCharge", at: samples.reduce((t, s) => Math.max(t, s.timestamp), c.startDate) });
        }
      }
    } catch (e) {
      this.lastError = `storage: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  get state(): LoggerState { return this.machine.state; }
  get sleepBlocker(): SleepBlocker | null { return this.machine.sleepBlocker; }
  get nextPoll(): PollPlan { return this.machine.nextPoll; }
  /** When the next request is due (epoch ms). */
  get dueAt(): Millis { return this.dueAtMs; }

  updateSettings(s: Partial<LoggerSettings>) { this.machine.settings = { ...DEFAULT_SETTINGS, ...s }; }

  /** Someone is looking at the car: don't hold back on polling. */
  async userBecameActive(now: Millis = Date.now()) {
    await this.apply(this.machine.handle({ kind: "userActive", at: now }));
    this.dueAtMs = Math.min(this.dueAtMs, now);
    await this.saveCheckpoint();
  }

  /** Brings the next request forward to `at` when it's planned later (the car was just woken, or
   *  logging was turned back on). Unlike userBecameActive, it doesn't count as someone using the
   *  car, so an idle car is still left to sleep. */
  dueNoLaterThan(at: Millis) {
    this.dueAtMs = Math.min(this.dueAtMs, at);
  }

  /** Performs the next request if it's due (or forced); returns the plan for the one after. */
  async poll(now: Millis = Date.now(), force = false): Promise<PollPlan> {
    if (!force && now < this.dueAtMs) return this.machine.nextPoll;
    let event: LoggerEvent;
    let wait: number | null = null;
    let fellBack = false;
    try {
      if (this.machine.nextPoll.request === "statusOnly") {
        event = { kind: "status", state: await this.source.status(this.vin, now), at: now };
      } else {
        try {
          const s = await this.source.vehicleData(this.vin, now);
          this.latest = s;
          event = { kind: "vehicleData", snapshot: s };
        } catch (e) {
          // Fell asleep or went offline between the state check and the data request.
          if (errorCode(e) !== "vehicle_unavailable") throw e;
          event = { kind: "status", state: await this.source.status(this.vin, now), at: now };
          fellBack = true;
        }
      }
      this.lastError = null;
    } catch (e) {
      if (errorCode(e) === "rate_limited") wait = retryAfter(e);
      this.lastError = e instanceof Error ? e.message : String(e);
      event = { kind: "fetchFailed", at: now };
      // Retrying won't fix these (the account must sign in again, or lives in another region):
      // record the attempt like any failure, then hand the error to the caller to act on.
      if (FATAL_CODES.has(errorCode(e) ?? "")) {
        await this.apply(this.machine.handle(event));
        this.dueAtMs = now + this.machine.nextPoll.after * 1000;
        await this.saveCheckpoint();
        throw e;
      }
    }
    await this.apply(this.machine.handle(event));
    // Tesla lists the car as online but its data just didn't come (still connecting, a weak
    // signal): don't ask again straight away, or the two billed requests repeat back to back.
    if (fellBack && this.machine.nextPoll.request === "vehicleData") wait = Math.max(wait ?? 0, this.machine.settings.retryInterval);
    // Rate limited: respect the server's Retry-After.
    this.dueAtMs = now + Math.max(wait ?? 0, this.machine.nextPoll.after) * 1000;
    await this.saveCheckpoint();
    return this.machine.nextPoll;
  }

  private async saveCheckpoint() {
    await this.store.set<LoggerCheckpoint>(checkpointKey(this.vin), { machine: this.machine.m, dueAt: this.dueAtMs, latest: this.latest });
  }

  // MARK: Effects

  private async apply(effects: LoggerEffect[]) {
    for (const e of effects) {
      try { await this.applyOne(e); } catch (err) { this.lastError = `storage: ${err instanceof Error ? err.message : String(err)}`; }
    }
  }

  private async fenceID(lat: number | null | undefined, lon: number | null | undefined) {
    if (lat == null || lon == null) return null;
    return nearestGeofence(await this.store.geofences(), lat, lon)?.id ?? null;
  }

  private async efficiency() { return (await this.store.vehicle(this.vin))?.efficiencyKwhPerKm ?? null; }

  private async tariffFor(c: ChargeSession) {
    if (c.geofenceID == null) return null;
    return (await this.store.geofences()).find((g) => g.id === c.geofenceID)?.tariff ?? null;
  }

  private async applyOne(effect: LoggerEffect): Promise<void> {
    const store = this.store, vin = this.vin;
    switch (effect.kind) {
      case "stateChanged":
        await store.beginState(effect.state, vin, effect.at);
        return;

      case "startDrive": {
        const s = effect.snapshot;
        await store.saveDrive({
          vin, startDate: s.timestamp, isInferred: false, startLatitude: s.latitude, startLongitude: s.longitude,
          startOdometerKm: s.odometerKm, startBatteryLevel: s.batteryLevel, startRatedRangeKm: s.ratedRangeKm,
          startGeofenceID: await this.fenceID(s.latitude, s.longitude),
        });
        return;
      }

      case "recordDrivePosition": {
        const open = await store.openDrive(vin);
        const p = positionFromSnapshot(effect.snapshot, open?.id ?? null);
        if (p) await store.insertPositions([p]);
        // Keep the open drive's running totals current for the live screens.
        if (open?.id != null) {
          const d = summarizeDrive(open, await store.positions(open.id), await this.efficiency(), { closing: false });
          await store.saveDrive(d);
        }
        return;
      }

      case "finishDrive": {
        const open = await store.openDrive(vin);
        if (open?.id == null) return;
        const positions = await store.positions(open.id);
        let d: Drive = summarizeDrive({ ...open, endDate: effect.at }, positions, await this.efficiency());
        if (positions.length < 2 || (d.distanceKm ?? 0) < 0.01) {
          await store.deleteDrive(open.id);
          return;
        }
        d = { ...d, endGeofenceID: await this.fenceID(d.endLatitude, d.endLongitude) };
        await store.saveDrive(d);
        return;
      }

      case "startCharge": {
        const s = effect.snapshot;
        await store.saveCharge({
          vin, startDate: s.timestamp, sampleCount: 0, latitude: s.latitude, longitude: s.longitude,
          startBatteryLevel: s.batteryLevel, startRatedRangeKm: s.ratedRangeKm, geofenceID: await this.fenceID(s.latitude, s.longitude),
        });
        return;
      }

      case "recordChargeSample": {
        const open = await store.openCharge(vin);
        if (open?.id == null) return;
        await store.insertSample(sampleFromSnapshot(effect.snapshot, open.id));
        // Energy, power and cost so far, for the live charging screen.
        const c = summarizeCharge(open, await store.samples(open.id), await this.tariffFor(open), { closing: false, timeZone: this.timeZone });
        await store.saveCharge(c);
        return;
      }

      case "finishCharge": {
        const open = await store.openCharge(vin);
        if (open?.id == null) return;
        const c = summarizeCharge({ ...open, endDate: effect.at }, await store.samples(open.id), await this.tariffFor(open), { timeZone: this.timeZone });
        await store.saveCharge(c);
        await this.recalculateEfficiency();
        return;
      }

      case "startUpdate":
        await store.beginUpdate(vin, effect.version, effect.at);
        return;
      case "finishUpdate":
        await store.finishUpdate(vin, effect.at);
        return;

      case "recordParkedPosition": {
        const p = positionFromSnapshot(effect.snapshot, null);
        if (p) await store.insertPositions([p]);
        return;
      }

      case "reconcileGap": {
        const eff = await this.efficiency();
        for (const f of reconcileGap(effect.from, effect.to)) {
          if (f.kind === "missedDrive") {
            const d = f.drive;
            d.startGeofenceID = await this.fenceID(d.startLatitude, d.startLongitude);
            d.endGeofenceID = await this.fenceID(d.endLatitude, d.endLongitude);
            if (eff != null && d.startRatedRangeKm != null && d.endRatedRangeKm != null) {
              d.energyUsedKwh = Math.max(0, (d.startRatedRangeKm - d.endRatedRangeKm) * eff);
            }
            await store.saveDrive(d);
          } else {
            const c = f.charge;
            c.geofenceID = await this.fenceID(c.latitude, c.longitude);
            await store.saveCharge(c);
          }
        }
        return;
      }
    }
  }

  private async recalculateEfficiency() {
    const estimate = estimateEfficiency(await this.store.charges(this.vin));
    const v = await this.store.vehicle(this.vin);
    if (!estimate || !v || v.efficiencyKwhPerKm === estimate.kwhPerKm) return;
    await this.store.upsertVehicle({ ...v, efficiencyKwhPerKm: estimate.kwhPerKm });
  }
}
