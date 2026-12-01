// What the screens need from the core analytics, shaped for charts and tiles.

import { degradationSeries, healthPercent, parkingPeriods, periodStats, rangeLostPerDayKm } from "../core/analytics";
import { driveEfficiencyWhPerKm, type ChargeSession, type Drive, type Millis, type StateRecord, type Tariff } from "../core/models";
import { tariffPrice } from "../core/tariff";
import { driveListedAt } from "./drives";

export function periodTotals(drives: Drive[], charges: ChargeSession[]) {
  const s = periodStats(drives, charges);
  return {
    driveCount: s.driveCount,
    distanceKm: s.distanceKm,
    /** null when no drive has a figure (a car with no consumption to go on yet): a dash, not 0. */
    energyUsedKwh: drives.some((d) => d.energyUsedKwh != null) ? s.energyUsedKwh : null,
    efficiencyWhPerKm: s.efficiencyWhPerKm,
    /** The distance the efficiency speaks for (drives with an energy figure). */
    energyDistanceKm: s.energyDistanceKm,
    /** Some of the energy rests on an estimate (a model's typical consumption): shown with ≈. */
    energyEstimated: drives.some((d) => d.energyEstimated && d.energyUsedKwh != null),
    energyAddedKwh: s.energyAddedKwh,
    cost: charges.some((c) => c.cost != null) ? s.chargeCost : null,
    dcFastShare: s.dcFastShare,
  };
}

/** A rolling window up to now (closed drives and sessions only). Drives count by when they're
 *  listed, so an inferred drive counts where the drive list shows it. */
export function weekStats(drives: Drive[], charges: ChargeSession[], from: Millis) {
  return periodTotals(drives.filter((d) => d.endDate != null && driveListedAt(d) >= from), charges.filter((c) => c.endDate != null && c.startDate >= from));
}

export function batteryHealthPercent(charges: ChargeSession[], efficiencyKwhPerKm: number | null): number | null {
  return healthPercent(degradationSeries(charges, efficiencyKwhPerKm));
}

export function degradation(charges: ChargeSession[], efficiencyKwhPerKm: number | null) {
  const series = degradationSeries(charges, efficiencyKwhPerKm);
  const recent = series.slice(-5).map((p) => p.capacityKwh).filter((x): x is number => x != null);
  return {
    points: series.map((p) => ({ t: p.date, rangeAt100Km: p.rangeAt100Km })),
    healthPercent: healthPercent(series),
    usableKwh: recent.length ? recent.reduce((s, x) => s + x, 0) / recent.length : null,
  };
}

/** Each drive's efficiency against its outside temperature, a binned trend, and how much more
 *  energy cold drives (below 5°C) take than mild ones (15°C and up). */
export function efficiencyByTemperature(drives: Drive[]) {
  const points = drives.flatMap((d) => {
    const e = driveEfficiencyWhPerKm(d);
    return d.outsideTempAvgC != null && e != null && !d.isInferred && (d.distanceKm ?? 0) >= 1 && d.endDate != null
      ? [{ tempC: d.outsideTempAvgC, whPerKm: e, km: d.distanceKm! }] : [];
  });
  const bins = new Map<number, { e: number; km: number }>();
  for (const p of points) {
    const k = Math.floor(p.tempC / 5) * 5;
    const b = bins.get(k) ?? { e: 0, km: 0 };
    bins.set(k, { e: b.e + p.whPerKm * p.km, km: b.km + p.km });
  }
  const trend = [...bins.entries()].sort((a, b) => a[0] - b[0]).map(([k, b]) => ({ tempC: k + 2.5, whPerKm: b.e / b.km }));
  const weighted = (ps: typeof points) => { const km = ps.reduce((s, p) => s + p.km, 0); return km > 0 ? ps.reduce((s, p) => s + p.whPerKm * p.km, 0) / km : null; };
  const cold = weighted(points.filter((p) => p.tempC < 5)), mild = weighted(points.filter((p) => p.tempC >= 15));
  return { points, trend: trend.length > 1 ? trend : [], coldPenalty: cold != null && mild != null && mild > 0 ? cold / mild - 1 : null };
}

/** Range lost per day while parked, for stops of three hours or more. */
export function parkedDrain(states: StateRecord[], drives: Drive[], charges: ChargeSession[]) {
  const periods = parkingPeriods({ drives, charges, states, efficiencyKwhPerKm: null, minHours: 3 })
    .map((p) => ({ start: p.start, end: p.end, kmPerDay: rangeLostPerDayKm(p), slept: p.asleepFraction == null ? null : p.asleepFraction >= 0.5, rangeLostKm: p.rangeLostKm }));
  const hours = periods.reduce((s, p) => s + (p.end - p.start) / 3_600_000, 0);
  const lost = periods.reduce((s, p) => s + p.rangeLostKm, 0);
  const awake = periods.filter((p) => p.slept === false);
  return {
    periods,
    kmPerDay: hours > 0 ? (lost / hours) * 24 : null,
    note: awake.length ? `${awake.length === 1 ? "One stop" : `${awake.length} stops`} with the car kept awake lost more range than sleeping ones; Sentry and climate keep it awake.` : null,
  };
}

/** A zone the runtime knows, else undefined (the browser's own): a bad name must not break a chart. */
export function knownTimeZone(timeZone: string | null | undefined): string | undefined {
  if (!timeZone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return undefined;
  }
}

/** The stretches of [from, to] priced at the tariff's cheapest time-of-use rate, as absolute
 *  times. Read with the core's own pricing in the owner's time zone (the one the server costs
 *  charges in), a minute at a time, so the bands match the bill across midnight and clock changes
 *  wherever the browser happens to be. */
export function offPeakBands(t: Tariff, from: Millis, to: Millis, timeZone?: string | null): { from: Millis; to: Millis }[] {
  if (!t.windows.length || !(to > from)) return [];
  const cheapest = Math.min(...t.windows.map((w) => w.pricePerUnit));
  if (cheapest >= t.pricePerUnit) return [];
  const zone = knownTimeZone(timeZone);
  // Prices change on whole minutes; a very long session is read more coarsely (at most ~5,000 reads).
  const step = Math.max(1, Math.ceil((to - from) / 60_000 / 5000)) * 60_000;
  const out: { from: Millis; to: Millis }[] = [];
  let start: Millis | null = null;
  for (let at = from; at < to; at = Math.floor(at / step) * step + step) {
    const cheap = tariffPrice(t, at, zone) === cheapest;
    if (cheap && start == null) start = at;
    if (!cheap && start != null) { out.push({ from: start, to: at }); start = null; }
  }
  if (start != null) out.push({ from: start, to });
  return out;
}
