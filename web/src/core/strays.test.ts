import { describe, expect, it } from "vitest";
import { VehicleLogger, type VehicleDataSource } from "./logger";
import type { Position } from "./models";
import { MemoryLogStore } from "./store";

const VIN = "TESTVIN0000000001";
const T0 = Date.UTC(2026, 10, 30, 19, 21);
const idle: VehicleDataSource = {
  status: async () => "online",
  vehicleData: async () => { throw Object.assign(new Error("not used"), { code: "vehicle_unavailable" }); },
};

describe("stray open sessions", () => {
  it("finishes a drive left open while the logger moved on, with its totals", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: VIN, displayName: "Car", config: null });
    const drive = await store.saveDrive({ vin: VIN, startDate: T0, isInferred: false });
    const at = (min: number, km: number, lat: number): Position => ({
      vin: VIN, driveID: drive.id, timestamp: T0 + min * 60_000, latitude: lat, longitude: -82.3, odometerKm: 45_518 + km,
      speedKmh: 60, batteryLevel: 89, ratedRangeKm: 380 - km, outsideTempC: 24, source: "vehicle",
    });
    await store.insertPositions([at(0, 0, 28.18), at(8, 6, 28.22), at(16, 12, 28.26)]);

    await VehicleLogger.open({ vin: VIN, source: idle, store }); // no checkpoint: not driving

    expect(await store.openDrive(VIN)).toBeNull();
    const done = await store.drive(drive.id!);
    expect(done?.endDate).toBe(T0 + 16 * 60_000); // its last position, not "now"
    expect(done?.distanceKm).toBeCloseTo(12, 5);
    expect(done?.durationMin).toBeCloseTo(16, 5);
    expect(done?.speedMaxKmh).toBe(60);
    expect(done?.outsideTempAvgC).toBe(24);
  });

  it("closes every drive left open, not just the newest", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: VIN, displayName: "Car", config: null });
    const ids: number[] = [];
    for (const start of [T0, T0 + 3_600_000, T0 + 7_200_000]) {
      const d = await store.saveDrive({ vin: VIN, startDate: start, isInferred: false });
      ids.push(d.id!);
      await store.insertPositions([0, 5, 10].map((min, i) => ({
        vin: VIN, driveID: d.id, timestamp: start + min * 60_000, latitude: 28.18 + i * 0.02, longitude: -82.3,
        odometerKm: 45_518 + i * 3, speedKmh: 50, batteryLevel: 80, ratedRangeKm: 350, outsideTempC: 20, source: "vehicle" as const,
      })));
    }

    await VehicleLogger.open({ vin: VIN, source: idle, store });

    expect(await store.openDrive(VIN)).toBeNull();
    for (const [i, id] of ids.entries()) expect((await store.drive(id))?.endDate).toBe(T0 + i * 3_600_000 + 10 * 60_000);
  });

  it("leaves the open drive alone while the car is still driving", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: VIN, displayName: "Car", config: null });
    const drive = await store.saveDrive({ vin: VIN, startDate: T0, isInferred: false });
    await store.set(`logger.${VIN}`, { machine: { state: { tag: "driving" }, nextPoll: { request: "vehicleData", after: 15 }, lastSnapshot: null, lastUsed: null }, dueAt: T0, latest: null });
    await VehicleLogger.open({ vin: VIN, source: idle, store });
    expect((await store.openDrive(VIN))?.id).toBe(drive.id);
  });
});

describe("bringing the next reading forward", () => {
  it("polls a sleeping car early when asked, without counting it as someone using the car", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: VIN, displayName: "Car", config: null });
    // Asleep, next status check planned 15 minutes out.
    await store.set(`logger.${VIN}`, { machine: { state: { tag: "asleep" }, nextPoll: { request: "statusOnly", after: 900 }, lastSnapshot: null, lastUsed: null }, dueAt: T0 + 900_000, latest: null });
    let calls = 0;
    const woken: VehicleDataSource = { status: async () => { calls++; return "online"; }, vehicleData: idle.vehicleData };
    const logger = await VehicleLogger.open({ vin: VIN, source: woken, store });

    await logger.poll(T0 + 60_000);
    expect(calls).toBe(0); // not due yet

    logger.dueNoLaterThan(T0 + 60_000);
    const plan = await logger.poll(T0 + 60_000);
    expect(calls).toBe(1);
    expect(plan).toEqual({ request: "vehicleData", after: 0 }); // awake: read it right away

    logger.dueNoLaterThan(T0 + 10 * 3_600_000); // later than planned: no change
    expect(logger.dueAt).toBe(T0 + 60_000);
  });

  it("waits before asking again when Tesla lists the car online but its data doesn't come", async () => {
    const store = new MemoryLogStore();
    await store.upsertVehicle({ vin: VIN, displayName: "Car", config: null });
    let requests = 0;
    const flaky: VehicleDataSource = {
      status: async () => { requests++; return "online"; },
      vehicleData: async () => { requests++; throw Object.assign(new Error("408"), { code: "vehicle_unavailable" }); },
    };
    const logger = await VehicleLogger.open({ vin: VIN, source: flaky, store, settings: { retryInterval: 60 } });
    await logger.poll(T0); // status: online → plans a full reading right away
    await logger.poll(T0); // vehicle_data fails, status still online
    expect(requests).toBe(3);
    expect(logger.dueAt).toBe(T0 + 60_000); // not now
    await logger.poll(T0 + 1_000);
    expect(requests).toBe(3); // nothing until the wait is over
  });
});
