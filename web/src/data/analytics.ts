// What the screens need from the core analytics, shaped for charts and tiles.

import { degradationSeries, healthPercent, parkingPeriods, periodStats, rangeLostPerDayKm } from "../core/analytics";
import { driveEfficiencyWhPerKm, type ChargeSession, type Drive, type Millis, type StateRecord } from "../core/models";

export function periodTotals(drives: Drive[], charges: ChargeSession[]) {
  const s = periodStats(drives, charges);
  return {
    distanceKm: s.distanceKm,
    efficiencyWhPerKm: s.efficiencyWhPerKm,
    energyAddedKwh: s.energyAddedKwh,
    cost: charges.some((c) => c.cost != null) ? s.chargeCost : null,
    dcFastShare: s.dcFastShare,
  };
}

/** The last seven days (closed drives and sessions only). */
export function weekStats(drives: Drive[], charges: ChargeSession[], from: Millis) {
  return periodTotals(drives.filter((d) => d.endDate != null && d.startDate >= from), charges.filter((c) => c.endDate != null && c.startDate >= from));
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
    return d.outsideTempAvgC != null && e != null && (d.distanceKm ?? 0) >= 1 && d.endDate != null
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
