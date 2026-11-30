// Ported from Packages/TeslaLinkCore/Tests/TeslaLinkCoreTests/CoreTests.swift (state machine,
// analytics, logger end to end, live totals, demo). Phone-GPS tests stay with the iOS app.

import { describe, expect, it } from "vitest";
import { degradationSeries, estimateEfficiency, healthPercent, parkingPeriods, rangeLostPerDayKm, reconcileGap, wattsAverage } from "./analytics.js";
import { DEMO_VIN, DemoCar, seedDemo } from "./demo.js";
import { elevationChange } from "./geo.js";
import { VehicleLogger, type VehicleDataSource } from "./logger.js";
import { closedDoors, driveEfficiencyWhPerKm, type ChargeSample, type ChargeSession, type ChargingState, type Drive, type OnlineState, type ShiftState, type Tariff, type VehicleSnapshot } from "./models.js";
import { routePreview } from "./route.js";
import { DEFAULT_SETTINGS, VehicleStateMachine, type LoggerEffect } from "./stateMachine.js";
import { MemoryLogStore } from "./store.js";
import { chargingEfficiency } from "./models.js";
import { summarizeCharge } from "./summarizers.js";
import { tariffPrice } from "./tariff.js";

const T0 = 1_700_000_000_000;
const min = (m: number) => T0 + m * 60_000;

const snapshot = (vin: string, timestamp: number, rest: Partial<VehicleSnapshot> = {}): VehicleSnapshot =>
  ({ vin, timestamp, onlineState: "online", doorsOpen: closedDoors(), ...rest });

describe("state machine", () => {
  const snap = (minutes: number, shift: ShiftState | null = null, charging: ChargingState | null = "Disconnected", odo = 1000) =>
    snapshot("VIN", min(minutes), { shiftState: shift, chargingState: charging, odometerKm: odo, latitude: 37, longitude: -122, powerKw: 0 });
  const has = (fx: LoggerEffect[], kind: LoggerEffect["kind"], at?: number) =>
    fx.some((e) => e.kind === kind && (at == null || ("at" in e && e.at === at)));

  it("suspends an idle car, then it sleeps", () => {
    const m = new VehicleStateMachine();
    m.handle({ kind: "status", state: "online", at: T0 });
    expect(m.nextPoll.request).toBe("vehicleData");
    m.handle({ kind: "vehicleData", snapshot: snap(0) });
    expect(m.state).toEqual({ tag: "online" });
    expect(m.nextPoll.request).toBe("vehicleData");
    m.handle({ kind: "vehicleData", snapshot: snap(16) });
    expect(m.state).toEqual({ tag: "suspended", since: min(16) });
    expect(m.nextPoll.request).toBe("statusOnly"); // must stop calling vehicle_data so the car can sleep
    const fx = m.handle({ kind: "status", state: "asleep", at: min(20) });
    expect(m.state).toEqual({ tag: "asleep" });
    expect(fx).toContainEqual({ kind: "stateChanged", state: "asleep", at: min(20) });
  });

  it("doesn't let the car sleep with Sentry on", () => {
    const m = new VehicleStateMachine();
    m.handle({ kind: "vehicleData", snapshot: { ...snap(0), sentryMode: true } });
    m.handle({ kind: "vehicleData", snapshot: { ...snap(30), sentryMode: true } });
    expect(m.state).toEqual({ tag: "online" });
    expect(m.sleepBlocker).toBe("sentryMode");
  });

  it("looks again after the hands-off window if the car stays online", () => {
    const m = new VehicleStateMachine();
    m.handle({ kind: "vehicleData", snapshot: snap(0) });
    m.handle({ kind: "vehicleData", snapshot: snap(16) });
    m.handle({ kind: "status", state: "online", at: min(20) });
    expect(m.nextPoll.request).toBe("statusOnly");
    m.handle({ kind: "status", state: "online", at: min(38) });
    expect(m.state).toEqual({ tag: "online" });
    expect(m.nextPoll.request).toBe("vehicleData");
  });

  it("follows a drive from start to finish", () => {
    const m = new VehicleStateMachine();
    m.handle({ kind: "vehicleData", snapshot: snap(0) });
    const start = m.handle({ kind: "vehicleData", snapshot: snap(1, "D") });
    expect(m.state).toEqual({ tag: "driving" });
    expect(has(start, "startDrive")).toBe(true);
    expect(m.nextPoll.after).toBe(DEFAULT_SETTINGS.drivingInterval);
    m.handle({ kind: "vehicleData", snapshot: snap(5, "D", "Disconnected", 1003) });
    const end = m.handle({ kind: "vehicleData", snapshot: snap(10, "P", "Disconnected", 1005) });
    expect(m.state).toEqual({ tag: "online" });
    expect(end).toContainEqual({ kind: "finishDrive", at: min(10) });
  });

  it("keeps a drive through a short dead zone but closes it after the tolerance", () => {
    const m = new VehicleStateMachine();
    m.handle({ kind: "vehicleData", snapshot: snap(0, "D") });
    m.handle({ kind: "status", state: "offline", at: min(5) });
    expect(m.state).toEqual({ tag: "driving" });
    const fx = m.handle({ kind: "status", state: "offline", at: min(20) });
    expect(fx).toContainEqual({ kind: "finishDrive", at: T0 });
    expect(m.state).toEqual({ tag: "offline", since: T0 });
  });

  it("follows a charge, and the charge ends", () => {
    const m = new VehicleStateMachine();
    m.handle({ kind: "vehicleData", snapshot: snap(0, null, "Charging") });
    expect(m.state).toEqual({ tag: "charging" });
    const fx = m.handle({ kind: "vehicleData", snapshot: snap(60, null, "Complete") });
    expect(fx).toContainEqual({ kind: "finishCharge", at: min(60) });
    expect(m.state).toEqual({ tag: "online" });
  });

  it("reconciles a gap between snapshots", () => {
    const m = new VehicleStateMachine();
    m.handle({ kind: "vehicleData", snapshot: snap(0) });
    const fx = m.handle({ kind: "vehicleData", snapshot: snap(120, null, "Disconnected", 1030) });
    expect(has(fx, "reconcileGap")).toBe(true);
  });

  it("round-trips its memory through JSON (the server's checkpoint)", () => {
    const a = new VehicleStateMachine();
    a.handle({ kind: "vehicleData", snapshot: snap(0) });
    a.handle({ kind: "vehicleData", snapshot: snap(1, "D") });
    const b = new VehicleStateMachine(DEFAULT_SETTINGS, JSON.parse(JSON.stringify(a.m)));
    expect(b.state).toEqual({ tag: "driving" });
    expect(b.handle({ kind: "vehicleData", snapshot: snap(5, "P", "Disconnected", 1003) }))
      .toEqual(a.handle({ kind: "vehicleData", snapshot: snap(5, "P", "Disconnected", 1003) }));
  });
});

describe("analytics", () => {
  const sample = (s: Partial<ChargeSample> & { timestamp: number }): ChargeSample => ({ sessionID: 1, ...s });
  const session = (): ChargeSession => ({ vin: "V", startDate: T0, sampleCount: 0 });

  it("gets charge energy from sparse samples", () => {
    const s = [
      sample({ timestamp: T0, batteryLevel: 40, ratedRangeKm: 200, chargeEnergyAddedKwh: 0, chargerPowerKw: 11 }),
      sample({ timestamp: T0 + 3 * 3_600_000, batteryLevel: 80, ratedRangeKm: 400, chargeEnergyAddedKwh: 30, chargerPowerKw: 11 }),
      sample({ timestamp: T0 + 3 * 3_600_000 + 60_000, batteryLevel: 80, ratedRangeKm: 400, chargeEnergyAddedKwh: 0, chargerPowerKw: 0 }),
    ];
    const tariff: Tariff = { basis: "energyUsed", pricePerUnit: 0.3, sessionFee: 0, windows: [], currencyCode: "USD" };
    const c = summarizeCharge(session(), s, tariff);
    expect(c.energyAddedKwh).toBe(30); // the cumulative counter survives the reset to zero after unplugging
    expect(c.energyUsedKwh).toBeNull(); // a 3 h gap is too sparse to integrate
    expect(c.cost).toBeCloseTo(9, 9); // falls back to energy added
    expect(c.durationMin).toBeCloseTo(181, 2);
  });

  it("integrates wall energy from dense samples", () => {
    const s = Array.from({ length: 61 }, (_, i) => sample({
      timestamp: T0 + i * 60_000, chargeEnergyAddedKwh: i * 0.16, chargerPowerKw: 11, chargerVoltage: 240, chargerActualCurrent: 48, chargerPhases: 1,
    }));
    const c = summarizeCharge(session(), s, null);
    expect(c.energyUsedKwh!).toBeCloseTo(11.52, 2); // 240 V × 48 A for an hour
    expect(chargingEfficiency(c)!).toBeCloseTo(9.6 / 11.52, 2);
  });

  it("prices time-of-use windows in the owner's zone", () => {
    const t: Tariff = { basis: "energyAdded", pricePerUnit: 0.4, sessionFee: 0, windows: [{ startMinute: 22 * 60, endMinute: 6 * 60, pricePerUnit: 0.1 }], currencyCode: "USD" };
    expect(tariffPrice(t, 23 * 3_600_000, "UTC")).toBe(0.1);
    expect(tariffPrice(t, 12 * 3_600_000, "UTC")).toBe(0.4);
    // 23:00 UTC is 15:00 in Los Angeles (winter): peak there.
    expect(tariffPrice(t, 23 * 3_600_000, "America/Los_Angeles")).toBe(0.4);
  });

  it("finds the car's consumption per rated km", () => {
    const charge = (kwh: number, km: number): ChargeSession => ({
      vin: "V", startDate: T0, sampleCount: 0, durationMin: 60, endBatteryLevel: 80, energyAddedKwh: kwh, startRatedRangeKm: 100, endRatedRangeKm: 100 + km,
    });
    const r = estimateEfficiency([charge(15.3, 100), charge(30.6, 200), charge(7.65, 50), charge(20, 100)]);
    expect(r?.kwhPerKm).toBe(0.153);
    expect(r?.confirmations).toBe(3);
  });

  it("ignores elevation noise", () => {
    expect(elevationChange([100, 101, 99, 100.5, 101, 110, 109, 111, 100])).toEqual({ ascent: 10, descent: 10 });
  });

  it("finds a missed drive and charge in a gap", () => {
    const a = snapshot("V", T0, { odometerKm: 1000, batteryLevel: 50 });
    const b = snapshot("V", T0 + 7_200_000, { odometerKm: 1025, batteryLevel: 70, chargingState: "Complete", chargeEnergyAddedKwh: 18 });
    const f = reconcileGap(a, b);
    expect(f).toHaveLength(2);
    expect(f[0].kind === "missedDrive" && f[0].drive.distanceKm).toBe(25);
    expect(f[0].kind === "missedDrive" && f[0].drive.isInferred).toBe(true);
    expect(f[1].kind === "missedCharge" && f[1].charge.energyAddedKwh).toBe(18);
  });

  it("measures parked drain", () => {
    const d1: Drive = { vin: "V", startDate: T0, endDate: T0 + 600_000, endRatedRangeKm: 300, endBatteryLevel: 70, isInferred: false };
    const start2 = T0 + 600_000 + 24 * 3_600_000;
    const d2: Drive = { vin: "V", startDate: start2, endDate: start2 + 600_000, startRatedRangeKm: 294, startBatteryLevel: 69, isInferred: false };
    const p = parkingPeriods({ drives: [d1, d2], charges: [], efficiencyKwhPerKm: 0.15 });
    expect(p).toHaveLength(1);
    expect(rangeLostPerDayKm(p[0])).toBeCloseTo(6, 2);
    expect(wattsAverage(p[0])!).toBeCloseTo(37.5, 2);
  });

  it("estimates battery health from charge ends", () => {
    const c = (days: number, range: number): ChargeSession => ({ vin: "V", startDate: T0 + days * 86_400_000, endDate: T0 + days * 86_400_000 + 3_600_000, endBatteryLevel: 80, endRatedRangeKm: range, sampleCount: 0 });
    const series = degradationSeries([c(0, 400), c(1, 400), c(300, 380), c(301, 380)], 0.15);
    expect(series[0].rangeAt100Km).toBe(500);
    expect(series[0].capacityKwh).toBeCloseTo(75, 6);
    expect(healthPercent(series, 2)).toBeCloseTo(95, 6);
  });
});

/** A car that answers from a script, like the Swift tests' ScriptedCar. */
class ScriptedCar implements VehicleDataSource {
  calls: ("statusOnly" | "vehicleData")[] = [];
  constructor(private script: [OnlineState, VehicleSnapshot | null][]) {}
  async status(): Promise<OnlineState> {
    this.calls.push("statusOnly");
    return this.script[0]?.[0] ?? "asleep";
  }
  async vehicleData(): Promise<VehicleSnapshot> {
    this.calls.push("vehicleData");
    const next = this.script.shift();
    if (!next?.[1]) throw Object.assign(new Error("vehicle unavailable"), { code: "vehicle_unavailable" });
    return next[1];
  }
}

describe("logger end to end", () => {
  const point = (m: number, shift: ShiftState | null, lat: number, odo: number, soc: number, range: number, charging: ChargingState = "Disconnected", added: number | null = null) =>
    snapshot("VIN", min(m), {
      shiftState: shift, latitude: lat, longitude: -122, odometerKm: odo, batteryLevel: soc, ratedRangeKm: range, powerKw: shift == null ? 0 : 15,
      speedKmh: shift == null ? 0 : 60, chargingState: charging, chargeEnergyAddedKwh: added, chargerPowerKw: charging === "Charging" ? 11 : 0,
    });

  it("logs a drive, then a charge", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: "VIN", displayName: "Duo" });
    const home = await store.saveGeofence({ name: "Home", latitude: 37.1, longitude: -122, radiusM: 200, tariff: { basis: "energyAdded", pricePerUnit: 0.25, sessionFee: 0, windows: [], currencyCode: "USD" } });
    const car = new ScriptedCar([
      ["online", point(0, null, 37.0, 1000, 80, 400)],
      ["online", point(1, "D", 37.0, 1000, 80, 400)],
      ["online", point(6, "D", 37.05, 1006, 78, 392)],
      ["online", point(11, "D", 37.1, 1012, 76, 386)],
      ["online", point(12, "P", 37.1, 1012, 76, 386)],
      ["online", point(13, null, 37.1, 1012, 76, 386, "Charging", 0)],
      ["online", point(73, null, 37.1, 1012, 90, 460, "Charging", 11)],
      ["online", point(80, null, 37.1, 1012, 90, 460, "Complete", 11)],
    ]);
    const logger = await VehicleLogger.open({ vin: "VIN", source: car, store });
    for (let i = 0, now = T0; i < 9; i++, now += 60_000) await logger.poll(now, true);

    const drives = await store.drives("VIN");
    expect(drives).toHaveLength(1);
    const d = drives[0];
    expect(d.distanceKm!).toBeCloseTo(12, 3);
    expect(d.startBatteryLevel).toBe(80);
    expect(d.endBatteryLevel).toBe(76);
    expect(d.endGeofenceID).toBe(home.id);
    expect(d.endDate).not.toBeNull();

    const charges = await store.charges("VIN");
    expect(charges).toHaveLength(1);
    const c = charges[0];
    expect(c.energyAddedKwh).toBe(11);
    expect(c.cost!).toBeCloseTo(2.75, 9);
    expect(c.geofenceID).toBe(home.id);
    expect(c.endBatteryLevel).toBe(90);

    expect((await store.states("VIN")).map((s) => s.kind)).toEqual(["online", "driving", "online", "charging", "online"]);
  });

  it("restores its state from the checkpoint (a new cron run mid-drive)", async () => {
    const store = new MemoryLogStore();
    const first = await VehicleLogger.open({ vin: "VIN", source: new ScriptedCar([["online", point(0, "D", 37, 1000, 80, 400)]]), store });
    await first.poll(T0, true);
    await first.poll(T0, true);
    expect(first.state).toEqual({ tag: "driving" });
    const second = await VehicleLogger.open({ vin: "VIN", source: new ScriptedCar([]), store });
    expect(second.state).toEqual({ tag: "driving" }); // the next run keeps the open drive
    expect(second.dueAt).toBe(first.dueAt);
    expect(await store.openDrive("VIN")).not.toBeNull();
  });

  it("never asks a car it thinks is asleep for data, and only asks when due", async () => {
    const store = new MemoryLogStore();
    const car = new ScriptedCar([["asleep", null]]);
    const logger = await VehicleLogger.open({ vin: "VIN", source: car, store });
    await logger.poll(T0);
    await logger.poll(T0 + 1_000); // not due yet: no request
    await logger.poll(T0 + DEFAULT_SETTINGS.asleepInterval * 1000);
    expect(car.calls).toEqual(["statusOnly", "statusOnly"]);
  });

  it("keeps running totals on an open drive and charge", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: "VIN", displayName: "Duo" });
    const s = (m: number, shift: ShiftState | null, odo: number, charging: ChargingState = "Disconnected", added: number | null = null) =>
      snapshot("VIN", min(m), { shiftState: shift, odometerKm: odo, latitude: 37 + odo / 1000, longitude: -122, batteryLevel: 70, ratedRangeKm: 350, powerKw: 0, chargingState: charging, chargeEnergyAddedKwh: added, chargerPowerKw: charging === "Charging" ? 50 : 0 });
    const car = new ScriptedCar([
      ["online", s(0, "D", 1000)],
      ["online", s(5, "D", 1004)],
      ["online", s(10, "P", 1007)],
      ["online", s(11, null, 1007, "Charging", 0)],
      ["online", s(16, null, 1007, "Charging", 4.2)],
    ]);
    const logger = await VehicleLogger.open({ vin: "VIN", source: car, store });
    await logger.poll(T0, true); // status
    await logger.poll(T0, true); // drive starts
    await logger.poll(min(5), true); // still driving
    const open = await store.openDrive("VIN");
    expect(open?.endDate ?? null).toBeNull();
    expect(open?.distanceKm ?? 0).toBeCloseTo(4, 3);
    await logger.poll(min(10), true); // park
    await logger.poll(min(11), true); // charge starts
    await logger.poll(min(16), true); // charging
    const charge = await store.openCharge("VIN");
    expect(charge?.endDate ?? null).toBeNull();
    expect(charge?.energyAddedKwh).toBe(4.2);
    expect((await store.drives("VIN"))[0]?.routePreview).not.toBeNull();
  });
});

describe("route previews", () => {
  it("are bounded and keep both ends", () => {
    const pts = Array.from({ length: 500 }, (_, i) => ({ lat: 37 + i * 0.0005, lon: -122 + Math.sin(i / 20) * 0.01 }));
    const p = routePreview(pts)!;
    expect(p.length).toBeLessThanOrEqual(32);
    expect(p.length).toBeGreaterThan(4);
    expect(p[0]).toEqual(pts[0]);
    expect(p[p.length - 1]).toEqual(pts[pts.length - 1]);
  });
});

describe("demo", () => {
  const NOW = 1_790_000_000_000;

  it("generates a plausible history", async () => {
    const store = new MemoryLogStore();
    await seedDemo(store, { days: 30, now: NOW });
    const drives = await store.drives(DEMO_VIN);
    const charges = await store.charges(DEMO_VIN);
    expect(drives.length).toBeGreaterThan(25);
    expect(charges.length).toBeGreaterThan(3);
    for (const d of drives) {
      expect(d.endDate).not.toBeNull();
      expect(d.distanceKm ?? 0).toBeGreaterThan(1);
      expect(d.routePreview).not.toBeNull();
      expect(d.endDate!).toBeLessThan(NOW);
      const e = driveEfficiencyWhPerKm(d)!;
      expect(e).toBeGreaterThanOrEqual(100);
      expect(e).toBeLessThanOrEqual(300);
    }
    for (const c of charges) {
      expect(c.energyAddedKwh ?? 0).toBeGreaterThan(1);
      expect(c.endDate).not.toBeNull();
    }
    expect(charges.some((c) => c.cost != null)).toBe(true); // home charges are priced
    await seedDemo(store, { days: 30, now: NOW }); // seeding twice is a no-op
    expect(await store.drives(DEMO_VIN)).toHaveLength(drives.length);
  });

  it("seeds quickly", async () => {
    const started = performance.now();
    await seedDemo(new MemoryLogStore(), { days: 30, now: NOW });
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("charges the demo car through the logger", async () => {
    const store = new MemoryLogStore();
    await seedDemo(store, { days: 3, now: NOW });
    const car = await DemoCar.open(store, { now: NOW });
    const logger = await VehicleLogger.open({ vin: DEMO_VIN, source: car, store });
    await logger.poll(NOW, true);
    await logger.poll(NOW + 5_000, true);
    expect(logger.state).toEqual({ tag: "charging" });
    for (let i = 2; i <= 40; i++) await logger.poll(NOW + i * 5_000, true);
    const finished = (await store.charges(DEMO_VIN))[0];
    expect(finished?.endDate).not.toBeNull(); // the demo charge completes
    expect(finished?.energyAddedKwh ?? 0).toBeGreaterThan(10);
    expect(finished?.endBatteryLevel).toBe(80); // it stops at the 80% limit
    expect(finished?.startBatteryLevel ?? 100).toBeLessThan(60); // and starts low enough to watch it charge
  });
});
