// The drive-tracking rules one at a time: folding a drive found already moving into its start,
// inferred drives as windows, when drives close, energy from rated range, and the charge sums
// they rest on. replay.test.ts checks them together on a real day.

import { describe, expect, it } from "vitest";
import { estimateEfficiency, healthPercent, modelDefaultKwhPerKm, periodStats, reconcileGap, type DegradationPoint } from "./analytics.js";
import { snapshotFromVehicleData, type RawVehicleData } from "./fleet/models.js";
import { elevationChange } from "./geo.js";
import { VehicleLogger, type VehicleDataSource } from "./logger.js";
import { closedDoors, driveAverageSpeedKmh, driveEfficiencyWhPerKm, type ChargeSample, type ChargeSession, type Drive, type Position, type Tariff, type VehicleSnapshot } from "./models.js";
import { DEFAULT_SETTINGS, foldWindowMs, VehicleStateMachine, type DriveOrigin, type LoggerEffect, type LoggerEvent, type LoggerSettings } from "./stateMachine.js";
import { MemoryLogStore } from "./store.js";
import { energyUsed, summarizeCharge, summarizeDrive } from "./summarizers.js";

const VIN = "5YJ3E1EA0TEST0001";
const T0 = Date.UTC(2026, 10, 30, 18, 0);
const min = (m: number) => T0 + m * 60_000;
const M3 = { model: "model3" as const, trimBadging: "50", optionCodes: [] };

/** A reading: parked unless a gear is given. Odometer in km, everywhere else plain numbers. */
const snap = (m: number, odo: number, rest: Partial<VehicleSnapshot> = {}): VehicleSnapshot => ({
  vin: VIN, timestamp: min(m), onlineState: "online", doorsOpen: closedDoors(), shiftState: "P", speedKmh: 0, powerKw: 0,
  odometerKm: odo, latitude: 10 + (odo - 1000) / 100, longitude: -40, batteryLevel: 80, ratedRangeKm: 400, chargingState: "Disconnected",
  config: M3, ...rest,
});
const moving = (m: number, odo: number, rest: Partial<VehicleSnapshot> = {}) => snap(m, odo, { shiftState: "D", speedKmh: 60, powerKw: 15, ...rest });
const data = (s: VehicleSnapshot): LoggerEvent => ({ kind: "vehicleData", snapshot: s });
const status = (m: number, state: "online" | "asleep" | "offline"): LoggerEvent => ({ kind: "status", state, at: min(m) });

function run(events: LoggerEvent[], settings: LoggerSettings = DEFAULT_SETTINGS): { m: VehicleStateMachine; fx: LoggerEffect[][] } {
  const m = new VehicleStateMachine(settings);
  return { m, fx: events.map((e) => m.handle(e)) };
}
const find = <K extends LoggerEffect["kind"]>(fx: LoggerEffect[], kind: K) => fx.find((e) => e.kind === kind) as Extract<LoggerEffect, { kind: K }> | undefined;

describe("a drive found already moving", () => {
  it("starts at the last parked reading, at an estimated departure", () => {
    const { fx } = run([data(snap(0, 1000)), data(moving(16, 1006.4))]);
    const start = find(fx[1], "startDrive")!;
    // 6.4 km at 40 km/h = 9.6 minutes before the moving reading.
    expect(start.origin).toEqual<DriveOrigin>({ snapshot: snap(0, 1000), estStart: min(16 - 9.6), fresh: true });
    expect(find(fx[1], "reconcileGap")?.foldedAt).toBe(min(16 - 9.6)); // the gap's drive isn't inferred separately
  });

  it("folds even a gap shorter than the reconcile interval", () => {
    const { fx } = run([data(snap(0, 1000)), data(moving(3, 1000.43))]);
    expect(find(fx[1], "startDrive")?.origin?.snapshot.odometerKm).toBe(1000);
    expect(find(fx[1], "reconcileGap")).toBeUndefined();
  });

  it("doesn't fold a crawl that hasn't moved the odometer", () => {
    const { fx } = run([data(snap(0, 1000)), data(moving(1, 1000.01))]);
    expect(find(fx[1], "startDrive")?.origin).toBeNull();
  });

  it("counts offline checks as proof the car was still parked", () => {
    // Parked at 0, offline checks until 960 (16 h), seen driving at 975 with 7 km behind it.
    const checks = Array.from({ length: 63 }, (_, i) => status(30 + i * 15, "offline"));
    const { fx } = run([data(snap(0, 1000)), ...checks, status(975, "online"), data(moving(975, 1007))]);
    const origin = find(fx[fx.length - 1], "startDrive")!.origin!;
    expect(origin.estStart).toBe(min(975 - 10.5));
    expect(origin.fresh).toBe(false); // 16 hours old: its battery reading no longer stands for the start
  });

  it("never starts the drive before the car was last known parked", () => {
    const { fx } = run([data(snap(0, 1000)), status(10, "asleep"), data(moving(20, 1020))]);
    expect(find(fx[2], "startDrive")!.origin!.estStart).toBe(min(10)); // 20 km at 40 km/h would put it at minute -10
  });

  it("isn't folded beyond the window: the gap becomes an inferred drive", () => {
    const window = foldWindowMs(DEFAULT_SETTINGS) / 60_000;
    const { fx } = run([data(snap(0, 1000)), data(moving(window + 1, 1010))]);
    expect(find(fx[1], "startDrive")!.origin).toBeNull();
    const gap = find(fx[1], "reconcileGap")!;
    expect(gap.foldedAt).toBeNull();
    expect(gap.windowStart).toBe(min(0));
  });

  it("isn't fresh after a charge in the gap, and the charge ends before the drive", () => {
    const { fx } = run([data(snap(0, 1000, { batteryLevel: 60, ratedRangeKm: 300 })), data(moving(30, 1004, { batteryLevel: 70, ratedRangeKm: 350 }))]);
    const start = find(fx[1], "startDrive")!;
    expect(start.origin!.fresh).toBe(false);
    const gap = find(fx[1], "reconcileGap")!;
    const findings = reconcileGap(gap.from, gap.to, { windowStart: gap.windowStart, foldedAt: gap.foldedAt });
    expect(findings.map((f) => f.kind)).toEqual(["missedCharge"]);
    const charge = findings[0].kind === "missedCharge" ? findings[0].charge : null;
    expect(charge?.endDate).toBe(start.origin!.estStart);
    expect(charge?.latitude).toBe(gap.from.latitude); // where it was parked, not where it was found
  });

  const stateTimes = (fx: LoggerEffect[][]) => fx.flat().flatMap((e) => (e.kind === "stateChanged" ? [{ state: e.state, at: e.at }] : []));

  it("is driving from its estimated departure, like the drive", () => {
    const { fx } = run([data(snap(0, 1000)), data(moving(16, 1006.4))]);
    expect(find(fx[1], "stateChanged")).toEqual({ kind: "stateChanged", state: "driving", at: find(fx[1], "startDrive")!.origin!.estStart });
    // After a night offline, too: from the departure, not from when it was first seen moving.
    const checks = Array.from({ length: 63 }, (_, i) => status(30 + i * 15, "offline"));
    const night = run([data(snap(0, 1000)), ...checks, status(975, "online"), data(moving(975, 1007))]).fx;
    expect(stateTimes(night).at(-1)).toEqual({ state: "driving", at: min(975 - 10.5) });
  });

  it("is never driving before the state it leaves began", () => {
    // Suspended at 16; a status check after the hands-off window finds it online at 38; the
    // reading at 39 finds it 10 km on, which at 40 km/h puts the departure at 24.
    const byStatus = run([data(snap(0, 1000)), data(snap(16, 1000)), status(20, "online"), status(38, "online"), data(moving(39, 1010))]).fx;
    expect(find(byStatus[4], "startDrive")!.origin!.estStart).toBe(min(24));
    expect(stateTimes(byStatus)).toEqual([
      { state: "online", at: min(0) }, { state: "suspended", at: min(16) }, { state: "online", at: min(38) }, { state: "driving", at: min(38) },
    ]);
    // Someone opening the app does the same.
    const byUser = run([data(snap(0, 1000)), data(snap(16, 1000)), { kind: "userActive", at: min(30) }, data(moving(31, 1010))]).fx;
    expect(stateTimes(byUser).slice(-2)).toEqual([{ state: "online", at: min(30) }, { state: "driving", at: min(30) }]);
  });

  it("is driving from the reading after a checkpoint that doesn't say when its state began", () => {
    const old = run([data(snap(0, 1000))]).m.m;
    delete old.stateSince;
    const m = new VehicleStateMachine(DEFAULT_SETTINGS, old);
    expect(find(m.handle(data(moving(16, 1006.4))), "stateChanged")?.at).toBe(min(16));
  });

  it("doesn't take an offline check during a drive as proof of parking", () => {
    const { m } = run([data(moving(0, 1000)), status(2, "offline")]);
    expect(m.m.lastNotOnlineAt).toBeNull();
    expect(m.state.tag).toBe("driving");
  });
});

describe("when a drive ends", () => {
  it("ends where it was last seen when the car is found asleep", () => {
    const { fx } = run([data(moving(0, 1000)), data(moving(1, 1001)), status(20, "asleep")]);
    expect(find(fx[2], "finishDrive")?.at).toBe(min(1));
  });

  it("ends before a parked reading that came late", () => {
    // Last moving reading at 10, parked reading 20 minutes later 2 km on: 3 minutes at 40 km/h.
    const { fx } = run([data(moving(0, 1000)), data(moving(10, 1005)), data(snap(30, 1007))]);
    expect(find(fx[2], "finishDrive")?.at).toBe(min(13));
    expect(find(fx[2], "recordDrivePosition")?.snapshot.odometerKm).toBe(1007); // still its last position
  });

  it("stores the parked reading that ends it once, as the drive's", () => {
    const { fx } = run([data(moving(0, 1000)), data(snap(1, 1001)), data(snap(3, 1001)), data(snap(7, 1001))]);
    expect(find(fx[1], "recordParkedPosition")).toBeUndefined();
    expect(find(fx[2], "recordParkedPosition")).toBeUndefined();
    expect(find(fx[3], "recordParkedPosition")).toBeDefined(); // the next one, 5 minutes on
  });
});

describe("what counts as moving", () => {
  it("takes speed when the gear is missing, and an omitted speed as unknown", () => {
    expect(find(run([data(snap(0, 1000, { shiftState: null, speedKmh: 30 }))]).fx[0], "startDrive")).toBeDefined();
    expect(find(run([data(snap(0, 1000, { shiftState: null, speedKmh: null }))]).fx[0], "startDrive")).toBeUndefined();
    const raw = (shift: string | null) => snapshotFromVehicleData({ vin: VIN, drive_state: { shift_state: shift, speed: null } } as RawVehicleData, T0);
    expect(raw(null).speedKmh).toBeNull();
    expect(raw("P").speedKmh).toBe(0);
  });
});

describe("letting the car sleep", () => {
  it("doesn't count power drawn after a drive as a reason to stay awake", () => {
    const { m } = run([data(snap(0, 1000, { powerKw: 2 })), data(snap(16, 1000, { powerKw: 1 }))]);
    expect(m.sleepBlocker).toBeNull();
    expect(m.state.tag).toBe("suspended");
  });

  it("restores an older checkpoint", () => {
    const old = { ...new VehicleStateMachine().m, sleepBlocker: "powerUsage" } as unknown as VehicleStateMachine["m"];
    delete old.lastNotOnlineAt;
    delete old.stateSince;
    const m = new VehicleStateMachine(DEFAULT_SETTINGS, old);
    expect(m.sleepBlocker).toBeNull(); // a blocker this version doesn't know has no label
    expect(m.m.lastNotOnlineAt).toBeNull();
    expect(m.m.stateSince).toBeNull();
  });
});

describe("inferred drives", () => {
  it("are a window with no duration, from when the car was last known parked", () => {
    const a = snap(0, 1000), b = snap(120, 1000.15);
    const f = reconcileGap(a, b, { windowStart: min(90) });
    expect(f).toHaveLength(1); // 150 m now counts: parking moves are short
    const d = f[0].kind === "missedDrive" ? f[0].drive : null;
    expect([d?.startDate, d?.endDate, d?.durationMin, d?.energyUsedKwh]).toEqual([min(90), min(120), null, null]);
    expect(driveAverageSpeedKmh(d!)).toBeNull();
  });
});

// MARK: Drive summaries

const pos = (m: number, odo: number, range: number | null, soc: number | null, rest: Partial<Position> = {}): Position => ({
  vin: VIN, timestamp: min(m), latitude: 10, longitude: -40 + odo / 1000, odometerKm: odo, ratedRangeKm: range, batteryLevel: soc,
  speedKmh: 50, powerKw: 10, outsideTempC: 20, insideTempC: 21, source: "vehicle", ...rest,
});
const drive = (rest: Partial<Drive> = {}): Drive => ({ vin: VIN, startDate: min(0), endDate: min(30), isInferred: false, ...rest });
const DEFAULT = { kwhPerKm: 0.131, estimated: true };

describe("drive summaries", () => {
  it("count an estimated start for time, place and odometer, never for speed or power", () => {
    const origin = pos(0, 1000, 400, 80, { source: "inferred", speedKmh: null, powerKw: null, outsideTempC: null, insideTempC: null, latitude: 11 });
    const d = summarizeDrive(drive(), [origin, pos(10, 1006, 394, 79, { speedKmh: 90, powerKw: -5 }), pos(20, 1012, 388, 78)], DEFAULT);
    expect(d.startEstimated).toBe(true);
    expect([d.startDate, d.startLatitude, d.startOdometerKm, d.distanceKm]).toEqual([min(0), 11, 1000, 12]);
    expect([d.startRatedRangeKm, d.startBatteryLevel]).toEqual([400, 80]); // fresh: measured
    expect([d.speedMaxKmh, d.powerMinKw, d.powerMaxKw, d.outsideTempAvgC]).toEqual([90, -5, 10, 20]);
    expect(d.energyUsedKwh!).toBeCloseTo(12 * 0.131, 9);
    expect(d.energyEstimated).toBe(true); // a model default
  });

  it("extrapolate a stale start from the rate the seen part used", () => {
    const origin = pos(0, 1000, null, null, { source: "inferred", speedKmh: null, powerKw: null });
    // Seen: 10 km for 8 rated km (0.8 per km), 5% → 0.5% per km. Unseen: 5 km.
    const d = summarizeDrive(drive(), [origin, pos(10, 1005, 390, 75), pos(20, 1015, 382, 70)], { kwhPerKm: 0.15, estimated: false });
    expect(d.startRatedRangeKm!).toBeCloseTo(394, 9);
    expect(d.startBatteryLevel).toBe(78); // 75 + 2.5, rounded
    expect(d.energyUsedKwh!).toBeCloseTo(12 * 0.15, 9);
    expect(d.energyEstimated).toBe(true); // learned figure, but an extrapolated start
  });

  it("give no energy when the seen part is too short to extrapolate from", () => {
    const origin = pos(0, 1000, null, null, { source: "inferred" });
    const d = summarizeDrive(drive(), [origin, pos(10, 1005, 390, 75), pos(11, 1005.5, 389.5, 75)], DEFAULT);
    expect([d.startRatedRangeKm, d.startBatteryLevel]).toEqual([390, 75]);
    expect(d.energyUsedKwh).toBeNull();
    expect(d.energyEstimated).toBe(false);
  });

  it("end on the lowest of the last three readings (the range bounces back on stopping)", () => {
    const d = summarizeDrive(drive(), [pos(0, 1000, 400, 80), pos(10, 1010, 391, 78), pos(11, 1011, 390, 77), pos(12, 1011, 390.6, 78)], DEFAULT);
    expect([d.endRatedRangeKm, d.endBatteryLevel]).toEqual([390, 77]);
  });

  it("use rated range, never integrated power, and only with a consumption figure", () => {
    const ps = [pos(0, 1000, 400, 80, { powerKw: 200 }), pos(10, 1010, 392, 78, { powerKw: 200 })];
    expect(summarizeDrive(drive(), ps, null).energyUsedKwh).toBeNull();
    const learned = summarizeDrive(drive(), ps, { kwhPerKm: 0.15, estimated: false });
    expect(learned.energyUsedKwh!).toBeCloseTo(1.2, 9);
    expect(learned.energyEstimated).toBe(false);
    expect(summarizeDrive(drive(), [pos(0, 1000, 400, 80), pos(5, 1000.8, 399, 80)], DEFAULT).energyUsedKwh).toBeNull(); // under 1 km
  });

  it("have no elevation when the car reports none", () => {
    expect(elevationChange([])).toBeNull();
    expect(elevationChange([12])).toBeNull();
    const d = summarizeDrive(drive(), [pos(0, 1000, 400, 80), pos(10, 1010, 392, 78)], DEFAULT);
    expect([d.ascentM, d.descentM]).toEqual([null, null]);
  });

  it("show efficiency only from a kilometre up", () => {
    expect(driveEfficiencyWhPerKm({ ...drive(), distanceKm: 0.8, energyUsedKwh: 0.1 })).toBeNull();
    expect(driveEfficiencyWhPerKm({ ...drive(), distanceKm: 2, energyUsedKwh: 0.3 })).toBe(150);
  });
});

describe("consumption per rated km", () => {
  it("has a default for the Model 3 RWD only", () => {
    expect(modelDefaultKwhPerKm(M3)).toBe(0.131);
    expect(modelDefaultKwhPerKm({ model: "modely", trimBadging: "p74d", optionCodes: [] })).toBeNull();
    expect(modelDefaultKwhPerKm(null)).toBeNull();
  });

  const charge = (id: number, rest: Partial<ChargeSession> = {}): ChargeSession =>
    ({ id, vin: VIN, startDate: min(id * 1000), endDate: min(id * 1000 + 300), durationMin: 300, sampleCount: 10, ...rest });
  /** An AC charge read every 10 minutes from `from`% to `to`%, 0.15 kWh per rated km, 4 km per %. */
  const readings = (id: number, from: number, to: number, kwhPerKm = 0.15): ChargeSample[] =>
    Array.from({ length: to - from + 1 }, (_, i) => ({
      sessionID: id, timestamp: min(id * 1000 + i * 10), batteryLevel: from + i, ratedRangeKm: (from + i) * 4,
      chargeEnergyAddedKwh: i * 4 * kwhPerKm, chargerPowerKw: 7,
    }));

  it("learns from AC charges' readings up to 95%, even when they end at 100%", () => {
    const sessions = [charge(1), charge(2), charge(3)];
    // Above 95% energy keeps going in while the range barely moves (balancing); that's cut off.
    const full = readings(1, 60, 100).map((s) => (s.batteryLevel! > 95 ? { ...s, ratedRangeKm: 384 + (s.batteryLevel! - 95) * 0.5 } : s));
    const samples = new Map([[1, full], [2, readings(2, 40, 80)], [3, readings(3, 50, 90)]]);
    expect(estimateEfficiency(sessions, samples)).toEqual({ kwhPerKm: 0.15, confirmations: 3 });
  });

  it("leaves out DC charges and charges that gained too little", () => {
    const sessions = [charge(1), charge(2), charge(3, { fastChargerType: "Supercharger" }), charge(4)];
    const samples = new Map([[1, readings(1, 40, 80)], [2, readings(2, 40, 80)], [3, readings(3, 20, 80, 0.2)], [4, readings(4, 40, 45, 0.2)]]);
    expect(estimateEfficiency(sessions, samples)?.confirmations).toBe(2);
  });

  it("restates stored drives when the car learns its own figure", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: VIN, displayName: "Car", config: M3, efficiencyKwhPerKm: null });
    const d = await store.saveDrive({ ...drive(), distanceKm: 10, startRatedRangeKm: 400, endRatedRangeKm: 390, energyUsedKwh: 1.31, energyEstimated: true });
    const short = await store.saveDrive({ ...drive(), distanceKm: 0.5, startRatedRangeKm: 400, endRatedRangeKm: 399, energyUsedKwh: 0.1 });

    // Two clean AC charges at 0.15, then the logger closes a third.
    for (const id of [1, 2]) {
      const c = await store.saveCharge(charge(id, { id: null, sampleCount: 0 }));
      for (const s of readings(id, 40, 80)) await store.insertSample({ ...s, sessionID: c.id! });
      await store.saveCharge(summarizeCharge(c, await store.samples(c.id!), null));
    }
    const third = await store.saveCharge({ vin: VIN, startDate: min(5000), sampleCount: 0 });
    for (const s of readings(5, 40, 80)) await store.insertSample({ ...s, sessionID: third.id! });
    await store.set(`logger.${VIN}`, { machine: { ...new VehicleStateMachine().m, state: { tag: "charging" } }, dueAt: 0, latest: null });
    const logger = await VehicleLogger.open({ vin: VIN, source: {} as VehicleDataSource, store });
    await logger.ingest(data(snap(5500, 1000, { chargingState: "Complete", batteryLevel: 80, ratedRangeKm: 320 })));

    expect((await store.vehicle(VIN))?.efficiencyKwhPerKm).toBe(0.15);
    const restated = await store.drive(d.id!);
    expect(restated?.energyUsedKwh!).toBeCloseTo(1.5, 9);
    expect(restated?.energyEstimated).toBe(false);
    expect((await store.drive(short.id!))?.energyUsedKwh).toBeNull(); // under a kilometre
  });

  describe("restating a drive found already moving", () => {
    // Logged at the Model 3 default, then the car learns 0.15 of its own. Through the logger, so
    // the drive has its inferred first position like a real one.
    async function restate(events: LoggerEvent[]) {
      const store = new MemoryLogStore();
      await store.upsertVehicle({ vin: VIN, displayName: "Car", config: M3, efficiencyKwhPerKm: null });
      const logger = await VehicleLogger.open({ vin: VIN, source: {} as VehicleDataSource, store });
      for (const e of events) await logger.ingest(e);
      const [before] = await store.drives(VIN);
      await store.recomputeDriveEnergy(VIN, 0.15, false);
      return { before, after: (await store.drive(before.id!))! };
    }
    // Parked at 0, offline checks every 15 minutes until 960, awake at 975: the parked reading is
    // too old to stand for the start's battery.
    const overnight = [data(snap(0, 1000)), ...Array.from({ length: 63 }, (_, i) => status(30 + i * 15, "offline")), status(975, "online")];

    it("keeps no energy when its start couldn't be worked out", async () => {
      // 5 km in all, 0.8 km of it seen: too little to carry the rate back.
      const { before, after } = await restate([...overnight,
        data(moving(975, 1004.2, { ratedRangeKm: 395 })), data(moving(976, 1004.6, { ratedRangeKm: 394.6 })), data(snap(977, 1005, { ratedRangeKm: 394.3 }))]);
      expect(before.startEstimated).toBe(true);
      expect(before.distanceKm!).toBeCloseTo(5, 9);
      expect(before.energyUsedKwh).toBeNull();
      // Not the first seen reading's 0.7 rated km over all 5 km (21 Wh/km, as measured).
      expect([after.energyUsedKwh, after.energyEstimated]).toEqual([null, false]);
    });

    it("stays an estimate when its start was worked out from the rest of the drive", async () => {
      // Seen: 9 km for 7.2 rated km; carried back over the 7 km unseen, the start is 400.6.
      const { before, after } = await restate([...overnight,
        data(moving(975, 1007, { ratedRangeKm: 395 })), data(moving(985, 1015, { ratedRangeKm: 388.6 })), data(snap(986, 1016, { ratedRangeKm: 387.8 }))]);
      expect(before.energyUsedKwh!).toBeCloseTo(12.8 * 0.131, 6);
      expect(after.energyUsedKwh!).toBeCloseTo(12.8 * 0.15, 6);
      expect(after.energyEstimated).toBe(true); // a learned figure, but an extrapolated start
    });

    it("counts as measured when its start reading was fresh", async () => {
      const { before, after } = await restate([data(snap(0, 1000, { ratedRangeKm: 400 })),
        data(moving(16, 1006.4, { ratedRangeKm: 395 })), data(moving(26, 1013, { ratedRangeKm: 389.7 })), data(snap(27, 1014, { ratedRangeKm: 389 }))]);
      expect([before.startEstimated, before.energyEstimated]).toEqual([true, true]);
      expect(after.energyUsedKwh!).toBeCloseTo(11 * 0.15, 6);
      expect(after.energyEstimated).toBe(false);
    });
  });

  it("leaves running and inferred drives alone when restating", async () => {
    const store = new MemoryLogStore();
    const open = await store.saveDrive({ ...drive({ endDate: null }), distanceKm: 10, startRatedRangeKm: 400, endRatedRangeKm: 390, energyUsedKwh: 1.31 });
    const inferred = await store.saveDrive({ ...drive({ isInferred: true }), distanceKm: 10, startRatedRangeKm: 400, endRatedRangeKm: 390, energyUsedKwh: null });
    await store.recomputeDriveEnergy(VIN, 0.15, false);
    expect((await store.drive(open.id!))?.energyUsedKwh).toBe(1.31); // still running: the logger keeps it current
    expect((await store.drive(inferred.id!))?.energyUsedKwh).toBeNull();
  });

  it("uses the model default for drives without saving it as the car's own", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: VIN, displayName: "Car", config: { model: "model3", optionCodes: [] }, efficiencyKwhPerKm: null });
    const logger = await VehicleLogger.open({ vin: VIN, source: {} as VehicleDataSource, store });
    for (const s of [snap(0, 1000), moving(1, 1000, { ratedRangeKm: 400 }), moving(10, 1008, { ratedRangeKm: 393 }), snap(11, 1010, { ratedRangeKm: 392 })]) await logger.ingest(data(s));
    const [d] = await store.drives(VIN);
    expect(d.energyUsedKwh!).toBeCloseTo(8 * 0.131, 9);
    expect(d.energyEstimated).toBe(true);
    expect((await store.vehicle(VIN))?.efficiencyKwhPerKm).toBeNull();
  });
});

describe("period totals", () => {
  it("take efficiency only from drives with their own energy, and time only from followed drives", () => {
    const s = periodStats([
      { ...drive(), distanceKm: 10, durationMin: 20, energyUsedKwh: 1.5 },
      { ...drive(), distanceKm: 5, durationMin: 10, energyUsedKwh: null }, // no figure: no dilution
      { ...drive(), distanceKm: 0.5, durationMin: 2, energyUsedKwh: 0.2 }, // under a km
      { ...drive({ isInferred: true }), distanceKm: 0.4, durationMin: null, energyUsedKwh: null },
    ], []);
    expect(s.distanceKm).toBeCloseTo(15.9, 9);
    expect(s.drivingHours).toBeCloseTo(32 / 60, 9);
    expect(s.energyDistanceKm).toBe(10);
    expect(s.efficiencyWhPerKm).toBeCloseTo(150, 9);
  });
});

describe("battery health", () => {
  const series = (ranges: number[]): DegradationPoint[] => ranges.map((r, i) => ({ date: min(i), rangeAt100Km: r, capacityKwh: null }));

  it("compares windows that don't overlap", () => {
    expect(healthPercent(series([500, 500, 490]))).toBeNull(); // too few points
    // Five points: windows of two, so the middle one is in neither.
    expect(healthPercent(series([500, 500, 400, 475, 475]))).toBeCloseTo(95, 9);
  });
});

// MARK: Charges

describe("charge sums", () => {
  const sample = (m: number, rest: Partial<ChargeSample>): ChargeSample => ({ sessionID: 1, timestamp: min(m), ...rest });
  const session = (): ChargeSession => ({ vin: VIN, startDate: min(0), sampleCount: 0 });

  it("adds up energy across a counter reset and ignores the drop to zero after unplugging", () => {
    const added = [2, 5, 9, 1, 4, 0];
    const c = summarizeCharge(session(), added.map((kwh, i) => sample(i * 30, { chargeEnergyAddedKwh: kwh })), null);
    expect(c.energyAddedKwh).toBe(7 + 4); // 2 → 9, then a new count 0 → 4
  });

  it("counts only stretches with a known power towards wall energy", () => {
    const s = Array.from({ length: 61 }, (_, i) => sample(i, i < 30
      ? { chargerVoltage: 240, chargerActualCurrent: 32, chargeEnergyAddedKwh: i * 0.12 }
      : { chargeEnergyAddedKwh: i * 0.12 })); // power unknown for the second half
    expect(energyUsed(s)).toBeNull(); // half the session isn't seen, so no figure
  });

  it("uses one phase on AC when it can't tell, and refuses wall energy below energy added", () => {
    const s = Array.from({ length: 61 }, (_, i) => sample(i, { chargerVoltage: 240, chargerActualCurrent: 32, chargeEnergyAddedKwh: i * 0.12 }));
    expect(energyUsed(s, 7.2)!).toBeCloseTo(7.68, 9); // 240 V × 32 A for an hour
    expect(energyUsed(s, 8)).toBeNull();
  });

  it("calls a session DC only when most of its charging was on a fast charger", () => {
    const s = (fast: (string | null)[]) => fast.map((t, i) => sample(i, { chargerPowerKw: 7, fastChargerType: t }));
    expect(summarizeCharge(session(), s(["Supercharger", null, null]), null).fastChargerType).toBeNull();
    expect(summarizeCharge(session(), s(["Supercharger", "Supercharger", null]), null).fastChargerType).toBe("Supercharger");
  });

  it("prices per-minute sessions at the price of each stretch", () => {
    const t: Tariff = { basis: "perMinute", pricePerUnit: 0.4, sessionFee: 1, windows: [{ startMinute: 19 * 60, endMinute: 6 * 60, pricePerUnit: 0.1 }], currencyCode: "USD" };
    // 18:00 to 20:00 UTC, read every half hour: an hour at 0.40, an hour at 0.10.
    const s = [0, 30, 60, 90, 120].map((m) => sample(m, { chargerPowerKw: 7 }));
    const c = summarizeCharge({ ...session(), endDate: min(120) }, s, t, { timeZone: "UTC" });
    expect(c.cost!).toBeCloseTo(1 + 60 * 0.4 + 60 * 0.1, 9);
  });
});
