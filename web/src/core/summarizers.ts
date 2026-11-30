// Port of Engine/Summarizers.swift: turns a drive's positions and a session's samples into
// their summary rows.

import { elevationChange, pathLengthKm } from "./geo.js";
import type { ChargeSample, ChargeSession, Drive, Millis, Position, Tariff } from "./models.js";
import { routePreview } from "./route.js";
import { tariffPrice } from "./tariff.js";

export const average = (xs: number[]): number | null => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const present = <T>(xs: (T | null | undefined)[]): T[] => xs.filter((x): x is T => x != null);
const maxOf = (xs: number[]): number | null => (xs.length ? Math.max(...xs) : null);
const minOf = (xs: number[]): number | null => (xs.length ? Math.min(...xs) : null);

export function mode<T>(xs: T[]): T | null {
  const counts = new Map<T, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best: T | null = null, n = 0;
  for (const [k, c] of counts) if (c > n) { best = k; n = c; }
  return best;
}

export interface SummarizeOptions {
  /** false for a drive or session still in progress: running totals, endDate stays open. */
  closing?: boolean;
}

/** Drive summaries. With the car's consumption per rated km, energy used comes from rated range
 *  lost (TeslaMate's approach); without it, from integrating power. */
export function summarizeDrive(drive: Drive, positions: Position[], efficiencyKwhPerKm: number | null | undefined, { closing = true }: SummarizeOptions = {}): Drive {
  const d: Drive = { ...drive };
  const sorted = [...positions].sort((a, b) => a.timestamp - b.timestamp);
  if (sorted.length === 0) return d;
  const first = sorted[0], last = sorted[sorted.length - 1];

  d.startDate = Math.min(d.startDate, first.timestamp);
  if (closing) d.endDate = d.endDate ?? last.timestamp;
  d.durationMin = ((d.endDate ?? last.timestamp) - d.startDate) / 60_000;
  d.routePreview = routePreview(sorted.map((p) => ({ lat: p.latitude, lon: p.longitude })));
  d.startLatitude = first.latitude;
  d.startLongitude = first.longitude;
  d.endLatitude = last.latitude;
  d.endLongitude = last.longitude;

  // Vehicle-reported values (odometer, range, power) only exist on vehicle samples.
  const vehicle = sorted.filter((p) => p.source !== "phone");
  const odo = present(vehicle.map((p) => p.odometerKm));
  if (odo.length) { d.startOdometerKm = odo[0]; d.endOdometerKm = odo[odo.length - 1]; }

  const gpsKm = pathLengthKm(sorted.map((p) => ({ lat: p.latitude, lon: p.longitude })));
  d.distanceKm = d.startOdometerKm != null && d.endOdometerKm != null && d.endOdometerKm - d.startOdometerKm >= 0.01
    ? d.endOdometerKm - d.startOdometerKm
    : gpsKm;

  const soc = present(vehicle.map((p) => p.batteryLevel));
  d.startBatteryLevel = soc[0] ?? null;
  d.endBatteryLevel = soc[soc.length - 1] ?? null;
  const range = present(vehicle.map((p) => p.ratedRangeKm));
  d.startRatedRangeKm = range[0] ?? null;
  d.endRatedRangeKm = range[range.length - 1] ?? null;

  d.speedMaxKmh = maxOf(present(sorted.map((p) => p.speedKmh)));
  const power = present(vehicle.map((p) => p.powerKw));
  d.powerMaxKw = maxOf(power);
  d.powerMinKw = minOf(power);
  d.outsideTempAvgC = average(present(vehicle.map((p) => p.outsideTempC)));
  d.insideTempAvgC = average(present(vehicle.map((p) => p.insideTempC)));

  // Prefer the densest elevation source (phone GPS) when there is one.
  const phoneElev = present(sorted.filter((p) => p.source === "phone").map((p) => p.elevationM));
  const elev = phoneElev.length >= 10 ? phoneElev : present(sorted.map((p) => p.elevationM));
  const { ascent, descent } = elevationChange(elev);
  d.ascentM = ascent;
  d.descentM = descent;

  if (efficiencyKwhPerKm != null && d.startRatedRangeKm != null && d.endRatedRangeKm != null) {
    d.energyUsedKwh = Math.max(0, (d.startRatedRangeKm - d.endRatedRangeKm) * efficiencyKwhPerKm);
  } else if (power.length >= 2) {
    d.energyUsedKwh = integrateKwh(vehicle.flatMap((p) => (p.powerKw != null ? [[p.timestamp, p.powerKw] as [Millis, number]] : [])), 120);
  }
  return d;
}

/** Trapezoidal integration of kW samples; gaps longer than `maxGapS` seconds are skipped. */
export function integrateKwh(samples: [Millis, number][], maxGapS: number): number | null {
  if (samples.length < 2) return null;
  let kwh = 0;
  for (let i = 1; i < samples.length; i++) {
    const dt = (samples[i][0] - samples[i - 1][0]) / 1000;
    if (dt <= 0 || dt > maxGapS) continue;
    kwh += ((samples[i][1] + samples[i - 1][1]) / 2) * (dt / 3600);
  }
  return kwh;
}

/** Samples further apart than this make wall-energy integration unreliable. */
export const MAX_INTEGRATION_GAP_S = 5 * 60;

export interface ChargeSummarizeOptions extends SummarizeOptions {
  /** The owner's IANA zone, for time-of-use prices (the server runs in UTC). */
  timeZone?: string;
}

export function summarizeCharge(session: ChargeSession, samples: ChargeSample[], tariff: Tariff | null | undefined, { closing = true, timeZone }: ChargeSummarizeOptions = {}): ChargeSession {
  const c: ChargeSession = { ...session };
  const sorted = [...samples].sort((a, b) => a.timestamp - b.timestamp);
  c.sampleCount = sorted.length;
  if (sorted.length === 0) return c;
  const first = sorted[0], last = sorted[sorted.length - 1];
  const lastWith = <K extends keyof ChargeSample>(k: K) => [...sorted].reverse().find((s) => s[k] != null)?.[k] ?? null;

  c.startDate = Math.min(c.startDate, first.timestamp);
  if (closing) c.endDate = c.endDate ?? last.timestamp;
  c.durationMin = ((c.endDate ?? last.timestamp) - c.startDate) / 60_000;
  c.startBatteryLevel = first.batteryLevel ?? null;
  c.endBatteryLevel = lastWith("batteryLevel") as number | null;
  c.startRatedRangeKm = first.ratedRangeKm ?? null;
  c.endRatedRangeKm = lastWith("ratedRangeKm") as number | null;
  c.startIdealRangeKm = first.idealRangeKm ?? null;
  c.endIdealRangeKm = lastWith("idealRangeKm") as number | null;
  c.powerMaxKw = maxOf(present(sorted.map((s) => s.chargerPowerKw)));
  c.outsideTempAvgC = average(present(sorted.map((s) => s.outsideTempC)));
  c.fastChargerType = mode(present(sorted.filter((s) => (s.chargerPowerKw ?? 0) > 0).map((s) => s.fastChargerType)));

  // charge_energy_added is a cumulative counter, so two sparse samples give an exact total. The
  // final sample is sometimes reset to 0 after unplugging; use the maximum then.
  const added = present(sorted.map((s) => s.chargeEnergyAddedKwh));
  if (added.length) {
    const start = added[0];
    const lastAdded = added[added.length - 1];
    const end = lastAdded > 0 ? lastAdded : Math.max(...added);
    const delta = end - start;
    c.energyAddedKwh = delta >= 0 ? delta : null;
  }

  c.energyUsedKwh = energyUsed(sorted);
  c.cost = tariff ? chargeCost(c, sorted, tariff, timeZone) : null;
  return c;
}

/** Integrates wall power. Uses phases × current × voltage when the reported charger power is
 *  too coarse (it's rounded to whole kW on AC). */
export function energyUsed(samples: ChargeSample[]): number | null {
  if (samples.length < 2) return null;
  const phases = inferPhases(samples);
  let kwh = 0, covered = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    const dt = (b.timestamp - a.timestamp) / 1000;
    if (dt <= 0 || dt > MAX_INTEGRATION_GAP_S) continue;
    const kw = phases != null && a.chargerActualCurrent != null && a.chargerVoltage != null && a.chargerPhases != null && a.chargerActualCurrent > 0 && a.chargerVoltage > 0
      ? (phases * a.chargerActualCurrent * a.chargerVoltage) / 1000
      : a.chargerPowerKw ?? 0;
    if (kw >= 0) { kwh += (kw * dt) / 3600; covered += dt; }
  }
  const total = (samples[samples.length - 1].timestamp - samples[0].timestamp) / 1000;
  // Refuse to report a number when only a fraction of the session was seen.
  return total > 0 && covered / total >= 0.8 ? kwh : null;
}

export function inferPhases(samples: ChargeSample[]): number | null {
  const ratios = samples.flatMap((s) =>
    s.chargerPowerKw != null && s.chargerActualCurrent != null && s.chargerVoltage != null && s.chargerActualCurrent > 0 && s.chargerVoltage > 0
      ? [(s.chargerPowerKw * 1000) / (s.chargerActualCurrent * s.chargerVoltage)] : []);
  const avg = average(ratios);
  if (avg == null) return null;
  const rounded = Math.round(avg);
  return rounded >= 1 && rounded <= 3 ? rounded : null;
}

export function chargeCost(c: ChargeSession, samples: ChargeSample[], t: Tariff, timeZone?: string): number | null {
  if (t.basis === "perMinute") {
    return c.durationMin == null ? null : t.sessionFee + c.durationMin * tariffPrice(t, c.startDate, timeZone);
  }
  const total = t.basis === "energyUsed" ? (c.energyUsedKwh ?? c.energyAddedKwh) : c.energyAddedKwh;
  if (total == null) return null;
  if (t.windows.length === 0) return t.sessionFee + total * t.pricePerUnit;
  // Time-of-use: spread energy over the samples using the cumulative counter.
  let cost = 0, attributed = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1].chargeEnergyAddedKwh, b = samples[i].chargeEnergyAddedKwh;
    if (a == null || b == null || b < a) continue;
    cost += (b - a) * tariffPrice(t, samples[i - 1].timestamp, timeZone);
    attributed += b - a;
  }
  if (attributed <= 0) return t.sessionFee + total * tariffPrice(t, c.startDate, timeZone);
  return t.sessionFee + cost * (total / attributed);
}
