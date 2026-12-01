import { describe, expect, it } from "vitest";
import type { ChargeSession, Geofence, RecordID } from "../core/models";
import { approx, DASH, efficiencyCoverage, Fmt, startTime, time, windowText } from "./format";
import { currencyFor, currencyOf } from "./places";

const VIN = "5YJ3E1EA0TEST0001";

// Clock times depend on the runner's locale and zone, so expectations are built with time().
describe("drive times", () => {
  const at = new Date(2026, 10, 30, 14, 14).getTime();

  it("say 'about' for an estimated start", () => {
    expect(startTime(at, true)).toBe(`about ${time(at)}`);
    expect(startTime(at, false)).toBe(time(at));
    expect(startTime(at)).toBe(time(at));
  });

  it("give an inferred drive's window, with the days when it runs past midnight", () => {
    const from = new Date(2026, 10, 30, 19, 5).getTime(), to = new Date(2026, 10, 30, 19, 21).getTime();
    expect(windowText(from, to)).toBe(`between ${time(from)} and ${time(to)}`);
    const evening = new Date(2026, 10, 30, 21, 29).getTime(), nextDay = new Date(2026, 11, 1, 13, 49).getTime();
    const text = windowText(evening, nextDay);
    const weekday = (t: number) => new Date(t).toLocaleDateString(undefined, { weekday: "short" });
    expect(text).toContain(weekday(evening));
    expect(text).toContain(weekday(nextDay));
    expect(text.startsWith("between ")).toBe(true);
  });
});

describe("estimates", () => {
  it("mark an estimated figure with ≈ and leave a dash alone", () => {
    expect(approx("2.01", true)).toBe("≈2.01");
    expect(approx("2.01", false)).toBe("2.01");
    expect(approx(DASH, true)).toBe(DASH);
  });

  it("say how much of the distance an efficiency covers when it's noticeably less than all", () => {
    const f = new Fmt("metric");
    expect(efficiencyCoverage(f, 15, 22, 110)).toBe(`From ${f.distanceValue(15, 0)} of ${f.distance(22, 0)}`);
    expect(efficiencyCoverage(f, 21, 22, 110)).toBeUndefined();
    expect(efficiencyCoverage(f, 0, 22, null)).toBeUndefined();
  });
});

describe("currency", () => {
  const fences = new Map<RecordID, Geofence>([
    [1, { id: 1, name: "Home", latitude: 10, longitude: 20, radiusM: 50, tariff: { basis: "energyAdded", pricePerUnit: 0.3, sessionFee: 0, windows: [], currencyCode: "EUR" } }],
    [2, { id: 2, name: "Office", latitude: 10.1, longitude: 20.1, radiusM: 50, tariff: null }],
  ]);
  const charge = (patch: Partial<ChargeSession>): ChargeSession => ({ vin: VIN, startDate: 1, sampleCount: 0, ...patch });

  it("comes from the prices of the places charged at", () => {
    expect(currencyOf(charge({ geofenceID: 1 }), fences)).toBe("EUR");
    expect(currencyFor([charge({ geofenceID: 2 }), charge({ geofenceID: 1, cost: 4.2 })], fences)).toBe("EUR");
  });

  it("falls back to any place with prices, then to US dollars", () => {
    expect(currencyFor([], fences)).toBe("EUR");
    expect(currencyFor([charge({ geofenceID: 2, cost: 3 })], new Map([[2, fences.get(2)!]]))).toBe("USD");
  });
});
