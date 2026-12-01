// Acceptance: one real day of a Model 3 RWD (fixtures/model3-day.json) replayed through the logger,
// event by event in the order the server saw them. Before the drive-tracking rules, this day
// logged two trips as an inferred drive plus a drive first seen at speed (one of them 980 minutes
// long), lost the start of another, gave parking moves the whole 16 minutes between readings as
// their duration, stored each drive's end twice, and integrated 15-second power readings into
// 32 Wh/km.

import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { VehicleLogger, type VehicleDataSource } from "./logger.js";
import { closedDoors, driveAverageSpeedKmh, driveEfficiencyWhPerKm, type Drive, type OnlineState, type Position, type ShiftState, type VehicleSnapshot } from "./models.js";
import type { LoggerEvent, LoggerSettings } from "./stateMachine.js";
import { MemoryLogStore } from "./store.js";

const VIN = "5YJ3E1EA0TEST0001";
const K = 0.131; // the Model 3 RWD default, kWh per rated km

// The server's cadence (SERVER_DEFAULTS in api/_lib/poller.ts), copied so this test doesn't load
// the server code. It sets the fold window: max(900, 900, 21 × 60 + 300) s + 10 min = 36 min.
const SERVER: Partial<LoggerSettings> = {
  drivingInterval: 15, chargingInterval: 60, onlineInterval: 120, blockedSleepInterval: 900, statusInterval: 300, asleepInterval: 900, retryInterval: 60,
};

type Reading = ["vehicleData", string, ShiftState, number, number, number, number, number, number, number, number, number, boolean];
type Status = ["status", string, OnlineState];
const fixture = JSON.parse(readFileSync(new URL("./fixtures/model3-day.json", import.meta.url), "utf8")) as { events: (Reading | Status)[] };

const at = (iso: string) => Date.parse(iso);
const minutes = (ms: number) => ms / 60_000;

function toEvent(e: Reading | Status): LoggerEvent {
  if (e[0] === "status") return { kind: "status", state: e[2], at: at(e[1]) };
  const [, t, shift, latitude, longitude, speedKmh, powerKw, odometerKm, batteryLevel, ratedRangeKm, outsideTempC, insideTempC, sentryMode] = e;
  const snapshot: VehicleSnapshot = {
    vin: VIN, timestamp: at(t), onlineState: "online", shiftState: shift, speedKmh, powerKw, odometerKm, latitude, longitude,
    batteryLevel, ratedRangeKm, outsideTempC, insideTempC, sentryMode, chargingState: "Disconnected", locked: true, doorsOpen: closedDoors(),
    config: { model: "model3", trimBadging: "50", optionCodes: [] },
  };
  return { kind: "vehicleData", snapshot };
}

const unused: VehicleDataSource = {
  status: async () => { throw new Error("the replay feeds events directly"); },
  vehicleData: async () => { throw new Error("the replay feeds events directly"); },
};

describe("replaying a real day", () => {
  const store = new MemoryLogStore();
  let drives: Drive[] = [];
  let positions: Position[] = [];
  const errors: string[] = [];

  beforeAll(async () => {
    await store.upsertVehicle({ vin: VIN, displayName: "Model 3", config: { model: "model3", optionCodes: [] }, efficiencyKwhPerKm: null });
    const logger = await VehicleLogger.open({ vin: VIN, source: unused, store, settings: SERVER });
    for (const e of fixture.events) {
      await logger.ingest(toEvent(e));
      if (logger.lastError) errors.push(logger.lastError);
    }
    drives = (await store.drives(VIN)).sort((a, b) => a.startDate - b.startDate);
    positions = await store.positionsBetween(VIN, at("2026-11-30T00:00:00Z"), at("2026-12-02T00:00:00Z"));
  });

  it("stores everything without errors", () => {
    expect(errors).toEqual([]);
    expect(drives.every((d) => d.endDate != null)).toBe(true);
  });

  it("logs three trips and three parking moves, covering every kilometre", () => {
    expect(drives.map((d) => d.isInferred)).toEqual([false, true, true, true, false, false]);
    const total = drives.reduce((s, d) => s + (d.distanceKm ?? 0), 0);
    expect(total).toBeCloseTo(45565.1402 - 45511.7942, 3); // first reading to last
  });

  it("folds the first trip's unseen start into it, from the parked spot", () => {
    const d = drives[0];
    expect(d.startEstimated).toBe(true);
    expect(d.distanceKm!).toBeCloseTo(21.869, 2);
    expect([d.startLatitude, d.startLongitude]).toEqual([10, -40]); // where it was parked
    // 6.56 km unseen at 40 km/h before the first moving reading (19:21:41.583).
    expect(d.startDate).toBeCloseTo(at("2026-11-30T19:21:41.583Z") - (6.564 / 40) * 3_600_000, -3);
    expect(minutes(d.endDate! - d.startDate)).toBeCloseTo(25.8, 1);
  });

  it("gives drive 5 back the 0.43 km before its first reading", () => {
    const d = drives[4];
    expect(d.startEstimated).toBe(true);
    expect(d.startOdometerKm!).toBeCloseTo(45534.5992, 3);
    expect(d.distanceKm!).toBeCloseTo(8.789, 2);
    expect(d.startDate).toBeLessThan(at("2026-11-30T20:53:41.068Z"));
    expect(d.startDate).toBeGreaterThan(at("2026-11-30T20:50:41.240Z"));
  });

  it("folds the morning trip into one drive after a night of offline checks", () => {
    const d = drives[5];
    expect(d.startEstimated).toBe(true);
    expect(d.distanceKm!).toBeCloseTo(21.752, 2);
    expect([d.startLatitude, d.startLongitude]).toEqual(drives[4].endLatitude != null ? [drives[4].endLatitude, drives[4].endLongitude] : []);
    // Never before the last offline check, which proves the car was still parked then.
    expect(d.startDate).toBeGreaterThanOrEqual(at("2026-12-01T13:34:41.382Z"));
    expect(minutes(d.endDate! - d.startDate)).toBeCloseTo(23.5, 1);
  });

  it("gives parking moves their window, not a duration", () => {
    const moves = drives.filter((d) => d.isInferred);
    expect(moves.map((d) => +d.distanceKm!.toFixed(3))).toEqual([0.195, 0.395, 0.346]);
    for (const d of moves) {
      expect(d.durationMin).toBeNull();
      expect(d.energyUsedKwh).toBeNull();
      expect(driveAverageSpeedKmh(d)).toBeNull();
    }
    expect(moves[1].startDate).toBe(at("2026-11-30T20:12:41.120Z"));
    expect(moves[1].endDate).toBe(at("2026-11-30T20:28:41.182Z"));
  });

  it("keeps the state timeline in order, driving from each folded drive's start", async () => {
    const states = await store.states(VIN);
    for (const s of states) if (s.endDate != null) expect(s.endDate).toBeGreaterThanOrEqual(s.startDate);
    for (let i = 1; i < states.length; i++) expect(states[i].startDate).toBeGreaterThanOrEqual(states[i - 1].startDate);
    for (const d of drives.filter((x) => x.startEstimated)) {
      expect(states.find((s) => s.kind === "driving" && s.startDate === d.startDate)).toBeDefined();
    }
  });

  it("lasts no longer than the driving did", () => {
    for (const d of drives.filter((x) => !x.isInferred)) expect(minutes(d.endDate! - d.startDate)).toBeLessThanOrEqual(30);
  });

  it("stores each reading once", () => {
    const times = positions.map((p) => p.timestamp);
    expect(new Set(times).size).toBe(times.length);
  });

  it("reports no elevation rather than a flat road", () => {
    for (const d of drives.filter((x) => !x.isInferred)) {
      expect(d.ascentM).toBeNull();
      expect(d.descentM).toBeNull();
    }
  });

  it("measures energy from rated range lost at the Model 3 RWD default, marked as an estimate", () => {
    const [first, , , , fifth, last] = drives;
    for (const d of [first, fifth, last]) {
      expect(d.energyEstimated).toBe(true);
      expect(d.energyUsedKwh!).toBeCloseTo((d.startRatedRangeKm! - d.endRatedRangeKm!) * K, 9);
    }

    // The first trip's start reading is 16 minutes old with nothing charged since, so its range
    // counts as measured: 375.89 → 355.21 rated km. That's ~124 Wh/km over the trip, more than
    // the ~110 of the part that was seen, because the unseen start includes cooling a cabin that
    // sat at 29–30 °C down to 21 °C.
    expect(first.startRatedRangeKm!).toBeCloseTo(375.894, 2);
    expect(first.endRatedRangeKm!).toBeCloseTo(355.214, 2);
    expect(driveEfficiencyWhPerKm(first)!).toBeCloseTo(123.9, 0);

    // The morning trip's start reading is 16 hours old, so its start is extrapolated from the
    // seen part's rate (0.81 rated km per km) over the 7.01 km unseen.
    expect(last.startRatedRangeKm!).toBeCloseTo(324.93, 1);
    expect(last.startBatteryLevel).toBe(79);
    // The end is the lowest of the last three readings: the range bounced up 0.6 km on stopping.
    expect(last.endRatedRangeKm!).toBeCloseTo(306.725, 2);
    const wh = driveEfficiencyWhPerKm(last)!;
    expect(wh).toBeGreaterThanOrEqual(107);
    expect(wh).toBeLessThanOrEqual(110);
  });

  it("starts folded drives with an estimated position and never uses it for speed or power", async () => {
    for (const d of drives.filter((x) => x.startEstimated)) {
      const ps = await store.positions(d.id!);
      expect(ps[0].source).toBe("inferred");
      expect(ps[0].timestamp).toBe(d.startDate);
      expect([ps[0].speedKmh, ps[0].powerKw, ps[0].outsideTempC]).toEqual([null, null, null]);
      expect(ps.slice(1).every((p) => p.source === "vehicle")).toBe(true);
    }
    expect(drives[0].speedMaxKmh!).toBeCloseTo(93.34, 1);
  });
});
