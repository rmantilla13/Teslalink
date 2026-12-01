import { describe, expect, it } from "vitest";
import type { ChargeSession, Drive, Tariff } from "../core/models";
import { knownTimeZone, offPeakBands, periodTotals, weekStats } from "./analytics";

const VIN = "5YJ3E1EA0TEST0001";
const MIN = 60_000;
const H = 60 * MIN;

/** 0.30 a kWh, 0.10 from 22:00 to 06:00. */
const overnight: Tariff = { basis: "energyAdded", pricePerUnit: 0.3, sessionFee: 0, currencyCode: "EUR", windows: [{ startMinute: 22 * 60, endMinute: 6 * 60, pricePerUnit: 0.1 }] };

describe("off-peak bands", () => {
  it("follow the owner's time zone, not the browser's", () => {
    // 20:00 to 08:00 in New York (UTC-5 in December): off-peak 22:00–06:00 there is 03:00–11:00 UTC.
    const from = Date.UTC(2026, 11, 2, 1, 0), to = Date.UTC(2026, 11, 2, 13, 0);
    expect(offPeakBands(overnight, from, to, "America/New_York")).toEqual([{ from: Date.UTC(2026, 11, 2, 3), to: Date.UTC(2026, 11, 2, 11) }]);
    // The same hours in Tokyo (UTC+9) run from 10:00 to 22:00 there: no off-peak at all.
    expect(offPeakBands(overnight, from, to, "Asia/Tokyo")).toEqual([]);
  });

  it("keep to the wall clock across a change of clocks", () => {
    // New York springs forward at 02:00 on 8 March 2026: 00:00–07:00 that night is six hours long.
    const t: Tariff = { ...overnight, windows: [{ startMinute: 0, endMinute: 7 * 60, pricePerUnit: 0.1 }] };
    const from = Date.UTC(2026, 2, 8, 3), to = Date.UTC(2026, 2, 8, 14); // 22:00 EST to 10:00 EDT
    expect(offPeakBands(t, from, to, "America/New_York")).toEqual([{ from: Date.UTC(2026, 2, 8, 5), to: Date.UTC(2026, 2, 8, 11) }]);
  });

  it("clip to the session and leave out tariffs with nothing cheaper", () => {
    const from = Date.UTC(2026, 11, 2, 4, 30), to = Date.UTC(2026, 11, 2, 5, 15); // inside the window
    expect(offPeakBands(overnight, from, to, "America/New_York")).toEqual([{ from, to }]);
    expect(offPeakBands({ ...overnight, windows: [{ startMinute: 0, endMinute: 60, pricePerUnit: 0.4 }] }, from, to, "UTC")).toEqual([]);
    expect(offPeakBands({ ...overnight, windows: [] }, from, to, "UTC")).toEqual([]);
  });

  it("fall back to the browser's zone for a zone it doesn't know", () => {
    expect(knownTimeZone("Not/AZone")).toBeUndefined();
    expect(knownTimeZone(null)).toBeUndefined();
    expect(knownTimeZone("Europe/Berlin")).toBe("Europe/Berlin");
    expect(() => offPeakBands(overnight, 0, 4 * H, "Not/AZone")).not.toThrow();
  });
});

describe("period totals", () => {
  const T = Date.UTC(2026, 10, 30, 12);
  const drive = (patch: Partial<Drive>): Drive => ({ vin: VIN, startDate: T, endDate: T + 20 * MIN, isInferred: false, distanceKm: 10, durationMin: 20, ...patch });
  const charge: ChargeSession = { vin: VIN, startDate: T - 5 * H, endDate: T - H, sampleCount: 10, energyAddedKwh: 20 };

  it("take distance from every drive and efficiency only from drives with energy", () => {
    const totals = periodTotals([
      drive({ energyUsedKwh: 1.1, energyEstimated: true }),
      drive({ energyUsedKwh: null }), // a car that hasn't learned its consumption yet
      drive({ isInferred: true, durationMin: null, energyUsedKwh: null, distanceKm: 6.5 }),
    ], [charge]);
    expect(totals.driveCount).toBe(3);
    expect(totals.distanceKm).toBeCloseTo(26.5);
    expect(totals.energyDistanceKm).toBeCloseTo(10);
    expect(totals.efficiencyWhPerKm).toBeCloseTo(110);
    expect(totals.energyEstimated).toBe(true);
    expect(totals.energyAddedKwh).toBe(20);
    expect(periodTotals([drive({ energyUsedKwh: 1.1 })], []).energyEstimated).toBe(false);
  });

  it("have no energy, not 0 kWh, when no drive has a figure", () => {
    const totals = periodTotals([drive({ energyUsedKwh: null }), drive({ energyUsedKwh: null })], []);
    expect(totals.energyUsedKwh).toBeNull();
    expect(totals.efficiencyWhPerKm).toBeNull();
    expect(periodTotals([], []).energyUsedKwh).toBeNull();
    expect(periodTotals([drive({ energyUsedKwh: 1.1 }), drive({ energyUsedKwh: null })], []).energyUsedKwh).toBeCloseTo(1.1);
  });

  it("count the last seven days by when each drive is listed, leaving out one still going", () => {
    const from = T;
    const drives = [
      drive({ startDate: T + H, endDate: T + 2 * H }),
      drive({ startDate: T + H, endDate: null }), // still going
      drive({ startDate: T - 8 * H, endDate: T + 3 * H, isInferred: true, durationMin: null }), // found inside the window
      drive({ startDate: T - 3 * H, endDate: T - 2 * H }), // before it
    ];
    expect(weekStats(drives, [], from).driveCount).toBe(2);
  });
});
