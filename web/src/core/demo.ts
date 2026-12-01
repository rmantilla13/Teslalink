// Port of Demo/DemoData.swift: a simulated car and generated history. On the web it's test data
// only (engine.test.ts runs the logger end to end on it); the site shows real cars only.
// Generated deterministically from a seed, through the same summarizers the real logger uses, so
// the numbers are internally consistent.

import { distanceMeters } from "./geo.js";
import type { ChargeSample, Drive, Geofence, Millis, OnlineState, Position, RecordID, Vehicle, VehicleSnapshot } from "./models.js";
import { closedDoors } from "./models.js";
import type { VehicleDataSource } from "./logger.js";
import type { LogStore } from "./store.js";
import { summarizeCharge, summarizeDrive } from "./summarizers.js";

export const DEMO_VIN = "DEMO0000000000001";
export const DEMO_HOME = { lat: 37.3947, lon: -122.079 };
export const DEMO_OFFICE = { lat: 37.4419, lon: -122.143 };

export const demoVehicle = (): Vehicle => ({
  vin: DEMO_VIN, displayName: "Duo",
  config: { model: "modely", trimBadging: "74d", exteriorColor: "DeepBlue", wheelType: "Gemini19", optionCodes: [] },
  efficiencyKwhPerKm: 0.153,
});

interface DemoCarState { odometerKm: number; soc: number }
const DEMO_CAR_KEY = "demo.car";
const DAY = 86_400_000;

/** Small deterministic PRNG (SplitMix64) so demo data is the same everywhere. */
export class SeededRandom {
  private state: bigint;
  constructor(seed: number) { this.state = BigInt(seed); }
  nextUInt(): bigint {
    const M = (1n << 64n) - 1n;
    this.state = (this.state + 0x9e3779b97f4a7c15n) & M;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M;
    return z ^ (z >> 31n);
  }
  next(lo: number, hi: number): number {
    return lo + (hi - lo) * (Number(this.nextUInt() >> 11n) / 2 ** 53);
  }
}

const startOfDay = (t: Millis) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** Fills an empty store with `days` of drives and charges ending at `now`. */
export async function seedDemo(store: LogStore, { days = 30, now = Date.now() }: { days?: number; now?: Millis } = {}): Promise<void> {
  if (await store.vehicle(DEMO_VIN)) return;
  const vehicle = demoVehicle();
  await store.upsertVehicle(vehicle);
  const homeFence = await store.saveGeofence({
    name: "Home", latitude: DEMO_HOME.lat, longitude: DEMO_HOME.lon, radiusM: 120,
    tariff: { basis: "energyUsed", pricePerUnit: 0.32, sessionFee: 0, windows: [{ startMinute: 22 * 60, endMinute: 6 * 60, pricePerUnit: 0.12 }], currencyCode: "USD" },
  });
  const officeFence = await store.saveGeofence({ name: "Office", latitude: DEMO_OFFICE.lat, longitude: DEMO_OFFICE.lon, radiusM: 150 });

  const rng = new SeededRandom(42);
  let odometer = 18_000;
  let soc = 78;
  const start = startOfDay(now - days * DAY);

  for (let day = 0; day < days; day++) {
    const dayStart = new Date(start); dayStart.setDate(dayStart.getDate() + day);
    const ds = dayStart.getTime();
    const weekday = dayStart.getDay(); // 0 = Sunday
    const workday = weekday >= 1 && weekday <= 5;
    const temp = 6 + 10 * Math.sin(day / 9) + rng.next(-3, 3);
    const trips: { from: { lat: number; lon: number }; to: { lat: number; lon: number }; hour: number; fenceA: RecordID | null; fenceB: RecordID | null }[] = [];
    if (workday) {
      trips.push({ from: DEMO_HOME, to: DEMO_OFFICE, hour: 8 + rng.next(0, 0.6), fenceA: homeFence.id ?? null, fenceB: officeFence.id ?? null });
      trips.push({ from: DEMO_OFFICE, to: DEMO_HOME, hour: 17.5 + rng.next(0, 1), fenceA: officeFence.id ?? null, fenceB: homeFence.id ?? null });
    } else if (rng.next(0, 1) > 0.3) {
      const errand = { lat: DEMO_HOME.lat + rng.next(-0.05, 0.05), lon: DEMO_HOME.lon + rng.next(-0.06, 0.06) };
      trips.push({ from: DEMO_HOME, to: errand, hour: 11 + rng.next(0, 2), fenceA: homeFence.id ?? null, fenceB: null });
      trips.push({ from: errand, to: DEMO_HOME, hour: 13.5 + rng.next(0, 2), fenceA: null, fenceB: homeFence.id ?? null });
    }
    for (const t of trips) {
      const begin = ds + t.hour * 3_600_000;
      if (begin >= now - 3_600_000) continue;
      const { drive, positions } = makeDrive(t.from, t.to, begin, odometer, soc, temp, rng);
      let d = await store.saveDrive(drive);
      await store.insertPositions(positions.map((p) => ({ ...p, driveID: d.id })));
      d = summarizeDrive(d, positions, vehicle.efficiencyKwhPerKm != null ? { kwhPerKm: vehicle.efficiencyKwhPerKm, estimated: false } : null);
      d.startGeofenceID = t.fenceA;
      d.endGeofenceID = t.fenceB;
      d = await store.saveDrive(d);
      odometer = d.endOdometerKm ?? odometer;
      soc = d.endBatteryLevel ?? Math.trunc(soc);
    }
    // Charge at home overnight when below 55%, sometimes at a fast charger on weekends.
    const night = ds + 22.5 * 3_600_000;
    if (soc < 55 && night < now - 8 * 3_600_000) {
      soc = await makeCharge(store, night, soc, 80, false, homeFence, temp);
    } else if (!workday && soc < 65 && rng.next(0, 1) > 0.6 && night < now - 3_600_000) {
      soc = await makeCharge(store, ds + 15 * 3_600_000, soc, 80, true, null, temp);
    }
  }
  await store.set<DemoCarState>(DEMO_CAR_KEY, { odometerKm: odometer, soc });
}

export function makeDrive(a: { lat: number; lon: number }, b: { lat: number; lon: number }, start: Millis, odometer: number, soc: number, temp: number, rng: SeededRandom): { drive: Drive; positions: Position[] } {
  const straightKm = distanceMeters(a.lat, a.lon, b.lat, b.lon) / 1000;
  const roadKm = Math.max(1.5, straightKm * 1.3);
  const steps = Math.max(12, Math.trunc(roadKm * 6));
  const positions: Position[] = [];
  let t = start, km = 0;
  const ratedPerKm = 1.18 + Math.max(0, 15 - temp) * 0.012;
  const phase = rng.next(0, 6);
  for (let i = 0; i <= steps; i++) {
    const f = i / steps;
    const wobble = Math.sin(f * Math.PI * 3 + phase) * 0.004 * (1 - Math.abs(0.5 - f) * 2);
    const lat = a.lat + (b.lat - a.lat) * f + wobble;
    const lon = a.lon + (b.lon - a.lon) * f - wobble;
    const cruise = roadKm > 15 ? 95 : 55;
    const speed = i === 0 || i === steps ? 0 : Math.max(8, cruise * Math.sqrt(Math.sin(Math.PI * f)) + rng.next(-10, 10));
    if (i > 0) {
      const segKm = roadKm / steps;
      km += segKm;
      t += (segKm / Math.max(speed, 15)) * 3_600_000;
    }
    const power = speed === 0 ? 0 : speed * 0.18 + rng.next(-12, 22);
    positions.push({
      vin: DEMO_VIN, timestamp: t, latitude: lat, longitude: lon, elevationM: 30 + 25 * Math.sin(f * Math.PI * 2 + phase),
      speedKmh: speed, powerKw: power, odometerKm: odometer + km, batteryLevel: Math.round(soc - (km * ratedPerKm) / 4.8),
      ratedRangeKm: soc * 4.8 - km * ratedPerKm, outsideTempC: temp, insideTempC: 21, source: "vehicle",
    });
  }
  return { drive: { vin: DEMO_VIN, startDate: start, endDate: positions[positions.length - 1]?.timestamp ?? null, isInferred: false }, positions };
}

async function makeCharge(store: LogStore, start: Millis, fromSoc: number, toSoc: number, dc: boolean, fence: Geofence | null, temp: number): Promise<number> {
  let c = await store.saveCharge({
    vin: DEMO_VIN, startDate: start, sampleCount: 0, geofenceID: fence?.id ?? null,
    latitude: fence?.latitude ?? DEMO_HOME.lat + 0.08, longitude: fence?.longitude ?? DEMO_HOME.lon - 0.1,
  });
  if (c.id == null) return fromSoc;
  let soc = fromSoc, added = 0, t = start;
  const samples: ChargeSample[] = [];
  const stepS = dc ? 30 : 60;
  while (soc < toSoc) {
    const kw = dc ? Math.max(45, Math.min(250, 250 - Math.max(0, soc - 22) * 3.4)) : 11;
    const kwh = (kw * stepS) / 3600;
    added += kwh * (dc ? 1 : 0.9);
    soc += (kwh * 0.9) / 0.75;
    samples.push({
      sessionID: c.id, timestamp: t, batteryLevel: Math.trunc(soc), usableBatteryLevel: Math.trunc(soc) - 1, ratedRangeKm: soc * 4.8,
      idealRangeKm: soc * 5, chargeEnergyAddedKwh: added, chargerPowerKw: Math.round(kw), chargerVoltage: dc ? 398 : 240,
      chargerActualCurrent: dc ? (kw * 1000) / 398 : 48, chargerPhases: dc ? null : 1, outsideTempC: temp, fastChargerType: dc ? "Supercharger" : null,
    });
    t += stepS * 1000;
  }
  for (const s of samples) await store.insertSample(s);
  c = summarizeCharge({ ...c, endDate: t }, samples, fence?.tariff ?? null);
  await store.saveCharge(c);
  return soc;
}

/** A simulated car that is plugged in at home and charging when the demo starts, then rests at its
 *  80% limit. `speedup` simulated seconds pass per real second (the Swift demo uses 60). */
export class DemoCar implements VehicleDataSource {
  private constructor(private readonly startedAt: Millis, private readonly state: DemoCarState, private readonly speedup: number) {}

  static async open(store: LogStore, { now = Date.now(), speedup = 60 }: { now?: Millis; speedup?: number } = {}): Promise<DemoCar> {
    const state = (await store.get<DemoCarState>(DEMO_CAR_KEY)) ?? { odometerKm: 18_400, soc: 52 };
    return new DemoCar(now, state, speedup);
  }

  async status(): Promise<OnlineState> { return "online"; }

  async vehicleData(vin: string, now: Millis): Promise<VehicleSnapshot> {
    const minutes = Math.max(0, ((now - this.startedAt) / 60_000) * this.speedup);
    const startSoc = Math.min(this.state.soc, 55);
    const socPerMinute = (((11 * 0.9) / 75) * 100) / 60; // 11 kW, 90% into the pack, ~75 kWh usable
    const soc = Math.min(80, startSoc + minutes * socPerMinute);
    const charging = soc < 80;
    const config = demoVehicle().config!;
    return {
      vin, timestamp: now, onlineState: "online",
      latitude: DEMO_HOME.lat, longitude: DEMO_HOME.lon, heading: 90, odometerKm: this.state.odometerKm,
      batteryLevel: Math.trunc(soc), usableBatteryLevel: Math.trunc(soc) - 1,
      ratedRangeKm: soc * 4.8, idealRangeKm: soc * 5, estimatedRangeKm: soc * 4.4,
      chargingState: charging ? "Charging" : "Complete", chargeLimitSoc: 80, chargeEnergyAddedKwh: (soc - startSoc) * 0.75,
      chargerPowerKw: charging ? 11 : 0, chargerVoltage: charging ? 240 : 0, chargerActualCurrent: charging ? 48 : 0,
      chargerPhases: charging ? 1 : null, fastChargerPresent: false,
      minutesToFullCharge: charging ? Math.ceil((80 - soc) / socPerMinute) : 0, chargePortDoorOpen: true,
      outsideTempC: 14, insideTempC: 21, isClimateOn: false, locked: true, sentryMode: true, shiftState: null, speedKmh: 0, powerKw: 0,
      doorsOpen: closedDoors(), tirePressureBar: { frontLeft: 2.9, frontRight: 2.9, rearLeft: 2.4, rearRight: 2.9 },
      softwareVersion: "2026.38.4", config,
    };
  }
}
