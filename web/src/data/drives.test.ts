import { describe, expect, it } from "vitest";
import type { Drive, Position } from "../core/models";
import { periodTotals } from "./analytics";
import {
  byListedDesc, driveListedAt, driveRoute, driveSketch, hasElevation, maxRegenKw, rangeUsedKm, shownDurationMin, shownEfficiencyWhPerKm,
  shownEnergyKwh, typicalEfficiency, withShownEnergy,
} from "./drives";

const VIN = "5YJ3E1EA0TEST0001";
const MIN = 60_000;
const T = Date.UTC(2026, 10, 30, 19, 0);

const drive = (patch: Partial<Drive> = {}): Drive => ({
  id: 1, vin: VIN, startDate: T, endDate: T + 20 * MIN, isInferred: false, distanceKm: 15, durationMin: 20,
  energyUsedKwh: 1.65, startRatedRangeKm: 300, endRatedRangeKm: 287.4, ...patch,
});

// A made-up place: nowhere the car has been.
const position = (i: number, patch: Partial<Position> = {}): Position => ({
  vin: VIN, driveID: 1, timestamp: T + i * 15_000, latitude: 10 + i * 0.001, longitude: 20 + i * 0.001, source: "vehicle", ...patch,
});

describe("where a drive is listed", () => {
  it("lists an inferred drive when it was found, not when the car was last seen parked", () => {
    // The 980-minute case: parked one evening, found moved the next afternoon.
    const inferred = drive({ isInferred: true, startDate: T, endDate: T + 980 * MIN, durationMin: null });
    expect(driveListedAt(inferred)).toBe(T + 980 * MIN);
    expect(driveListedAt(drive())).toBe(T);
    // A drive the next morning began after the inferred one's window opened, but it's listed first.
    const morning = drive({ id: 2, startDate: T + 720 * MIN, endDate: T + 740 * MIN });
    expect([morning, { ...inferred, id: 3 }].sort(byListedDesc).map((d) => d.id)).toEqual([3, 2]);
  });
});

describe("which figures a drive shows", () => {
  it("shows a finished drive's efficiency from a kilometre", () => {
    expect(shownEfficiencyWhPerKm(drive())).toBeCloseTo(110);
    expect(shownEfficiencyWhPerKm(drive({ distanceKm: 0.4, energyUsedKwh: 0.05 }))).toBeNull();
  });

  it("waits for 3 km and 3 minutes before showing a drive still going", () => {
    const live = { endDate: null, energyUsedKwh: 0.3 };
    expect(shownEfficiencyWhPerKm(drive({ ...live, distanceKm: 2, durationMin: 10 }))).toBeNull();
    expect(shownEfficiencyWhPerKm(drive({ ...live, distanceKm: 4, durationMin: 2 }))).toBeNull();
    expect(shownEfficiencyWhPerKm(drive({ ...live, distanceKm: 3, durationMin: 3 }))).toBeCloseTo(100);
  });

  it("never shows time, energy or efficiency for an inferred drive, whatever an older row stored", () => {
    // Rows logged before 2026-12-01 kept the whole gap as the duration and could carry energy.
    const old = drive({ isInferred: true, durationMin: 980, energyUsedKwh: 0.9 });
    expect(shownDurationMin(old)).toBeNull();
    expect(shownEnergyKwh(old)).toBeNull();
    expect(shownEfficiencyWhPerKm(old)).toBeNull();
    expect(rangeUsedKm(old)).toBeNull();
    expect(shownDurationMin(drive())).toBe(20);
  });

  it("gives the rated range used, and nothing without both readings", () => {
    expect(rangeUsedKm(drive())).toBeCloseTo(12.6);
    expect(rangeUsedKm(drive({ endRatedRangeKm: null }))).toBeNull();
  });

  it("gives the strongest regen as a positive figure, and none when there wasn't any", () => {
    expect(maxRegenKw(drive({ powerMinKw: -42 }))).toBe(42);
    expect(maxRegenKw(drive({ powerMinKw: 0 }))).toBeNull();
    expect(maxRegenKw(drive({ powerMinKw: 5 }))).toBeNull();
    expect(maxRegenKw(drive({ powerMinKw: null }))).toBeNull();
  });

  it("only has elevation when something reported it, not for the 0 m older rows stored", () => {
    const flat = [position(0), position(1)];
    expect(hasElevation(drive({ ascentM: 0, descentM: 0 }), flat)).toBe(false);
    expect(hasElevation(drive({ ascentM: null, descentM: null }), [])).toBe(false);
    expect(hasElevation(drive(), [position(0, { elevationM: 180 }), position(1, { elevationM: 184 })])).toBe(true);
    expect(hasElevation(drive({ ascentM: 12 }), [])).toBe(true);
  });
});

describe("energy logged before 2026-12-01", () => {
  // Car 2's drives integrated from 15-second power readings: 0.486 kWh over 15.30 km and
  // 2.532 kWh over 14.74 km, not marked as estimates.
  const old = [drive({ id: 2, distanceKm: 15.3, energyUsedKwh: 0.486 }), drive({ id: 7, distanceKm: 14.74, energyUsedKwh: 2.532 })];
  const modelDefault = drive({ id: 8, distanceKm: 10, energyUsedKwh: 1.1, energyEstimated: true }); // 110 Wh/km

  it("isn't shown while the car hasn't learned its own figure", () => {
    const shown = [...old, modelDefault].map((d) => withShownEnergy(d, null));
    expect(shown.slice(0, 2).map((d) => [shownEnergyKwh(d), shownEfficiencyWhPerKm(d)])).toEqual([[null, null], [null, null]]);
    // The yardstick and the totals rest on the model-default drive alone.
    expect(typicalEfficiency(shown)).toBeCloseTo(110);
    expect(periodTotals(shown, []).efficiencyWhPerKm).toBeCloseTo(110);
    expect(shownEfficiencyWhPerKm(shown[2])).toBeCloseTo(110);
  });

  it("is shown once the car has learned its figure (the logger restated it then)", () => {
    expect(withShownEnergy(old[0], 0.15).energyUsedKwh).toBe(0.486);
    expect(withShownEnergy(modelDefault, null)).toBe(modelDefault);
  });

  it("never gives an inferred drive energy, whatever an older row stored", () => {
    expect(withShownEnergy(drive({ isInferred: true, energyUsedKwh: 0.9 }), 0.15).energyUsedKwh).toBeNull();
  });
});

describe("the typical efficiency a drive is coloured against", () => {
  it("comes only from finished, followed drives of 3 km or more with an energy figure", () => {
    const drives = [
      drive({ id: 1, distanceKm: 10, energyUsedKwh: 1.0 }), // 100
      drive({ id: 2, distanceKm: 10, energyUsedKwh: 1.2 }), // 120
      drive({ id: 3, distanceKm: 10, energyUsedKwh: 1.4 }), // 140
      drive({ id: 4, distanceKm: 2, energyUsedKwh: 1.0 }), // 500, too short
      drive({ id: 5, distanceKm: 10, energyUsedKwh: 5, endDate: null }), // still going
      drive({ id: 6, distanceKm: 10, energyUsedKwh: 5, isInferred: true }), // never followed
      drive({ id: 7, distanceKm: 10, energyUsedKwh: null }),
    ];
    expect(typicalEfficiency(drives)).toBeCloseTo(120);
    expect(typicalEfficiency([drive({ distanceKm: 2 })])).toBeNull();
  });
});

describe("a drive's route", () => {
  it("dashes the stretch from an estimated start and keeps it out of the reported route", () => {
    const ps = [position(0, { source: "inferred", speedKmh: null }), position(1, { speedKmh: 76 }), position(2, { speedKmh: 80 })];
    const { seen, unseen } = driveRoute(drive({ startEstimated: true }), ps);
    expect(seen.map((p) => p.source)).toEqual(["vehicle", "vehicle"]);
    expect(unseen).toEqual([[{ lat: ps[0].latitude, lon: ps[0].longitude }, { lat: ps[1].latitude, lon: ps[1].longitude }]]);
  });

  it("joins an inferred drive's two places with a dashed line", () => {
    const d = drive({ isInferred: true, startLatitude: 10, startLongitude: 20, endLatitude: 10.05, endLongitude: 20.04, routePreview: null });
    expect(driveRoute(d, [])).toEqual({ seen: [], unseen: [[{ lat: 10, lon: 20 }, { lat: 10.05, lon: 20.04 }]] });
    expect(driveSketch(d)).toEqual({ points: [{ lat: 10, lon: 20 }, { lat: 10.05, lon: 20.04 }], dashed: true });
    expect(driveRoute(drive({ isInferred: true, startLatitude: null }), [])).toEqual({ seen: [], unseen: [] });
  });

  it("leaves a followed drive's route as it was", () => {
    const ps = [position(0), position(1)];
    expect(driveRoute(drive(), ps)).toEqual({ seen: ps, unseen: [] });
    const preview = [{ lat: 10, lon: 20 }, { lat: 10.01, lon: 20.01 }];
    expect(driveSketch(drive({ routePreview: preview }))).toEqual({ points: preview, dashed: false });
  });
});
