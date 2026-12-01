// Port of Engine/Summarizers.swift: turns a drive's positions and a session's samples into
// their summary rows.

import { elevationChange, pathLengthKm } from "./geo.js";
import { counterIncrease } from "./analytics.js";
import type { ChargeSample, ChargeSession, Drive, Position, Tariff } from "./models.js";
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

/** The car's consumption per rated km, and whether it's an estimate (a model's typical figure)
 *  rather than learned from the car's own charges. */
export interface DriveConsumption { kwhPerKm: number; estimated: boolean }

/** Rated km lost per km driven outside this range means the readings are off, not the car. */
const MIN_RANGE_RATIO = 0.3, MAX_RANGE_RATIO = 3;

/** Drive summaries. Energy used is the rated range lost times the car's consumption per rated km:
 *  the car's own accounting of the battery, which includes everything the drive used. Integrating
 *  the instantaneous power instead undercounts badly at one reading every 15 seconds (regen and
 *  accelerations fall between readings). Without a consumption figure there's no energy.
 *
 *  A drive first seen already moving starts with an "inferred" position: the last parked reading,
 *  moved to the estimated departure. It counts for where and when the drive began, the odometer
 *  there and, when it's fresh, the battery; never for speed, power or temperatures, which it
 *  doesn't have. Without fresh battery values the start is extrapolated from the observed part of
 *  the drive. */
export function summarizeDrive(drive: Drive, positions: Position[], consumption: DriveConsumption | null | undefined, { closing = true }: SummarizeOptions = {}): Drive {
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

  // Odometer and battery come from the car: its readings plus the estimated start. Speed, power
  // and temperatures only from readings it actually sent (phone GPS adds speed).
  const car = sorted.filter((p) => p.source !== "phone");
  const observed = car.filter((p) => p.source === "vehicle");
  const origin = car[0]?.source === "inferred" ? car[0] : null;
  d.startEstimated = origin != null;

  const odo = present(car.map((p) => p.odometerKm));
  if (odo.length) { d.startOdometerKm = odo[0]; d.endOdometerKm = odo[odo.length - 1]; }

  const gpsKm = pathLengthKm(sorted.map((p) => ({ lat: p.latitude, lon: p.longitude })));
  d.distanceKm = d.startOdometerKm != null && d.endOdometerKm != null && d.endOdometerKm - d.startOdometerKm >= 0.01
    ? d.endOdometerKm - d.startOdometerKm
    : gpsKm;

  // The end is the lowest of the last three readings: right after stopping the range can bounce
  // back up a little as the pack recovers.
  d.endBatteryLevel = minOf(present(observed.map((p) => p.batteryLevel)).slice(-3));
  d.endRatedRangeKm = minOf(present(observed.map((p) => p.ratedRangeKm)).slice(-3));
  d.startBatteryLevel = present(car.map((p) => p.batteryLevel))[0] ?? null;
  d.startRatedRangeKm = present(car.map((p) => p.ratedRangeKm))[0] ?? null;

  let extrapolated = false, startKnown = true;
  if (origin && origin.ratedRangeKm == null) {
    const start = extrapolateStart(origin, observed);
    if (start) {
      d.startRatedRangeKm = start.ratedRangeKm;
      if (start.batteryLevel != null) d.startBatteryLevel = start.batteryLevel;
      extrapolated = true;
    } else {
      startKnown = false; // the start values are the first observed ones: too late for an energy figure
    }
  }

  d.speedMaxKmh = maxOf(present(sorted.filter((p) => p.source !== "inferred").map((p) => p.speedKmh)));
  const power = present(observed.map((p) => p.powerKw));
  d.powerMaxKw = maxOf(power);
  d.powerMinKw = minOf(power);
  d.outsideTempAvgC = average(present(observed.map((p) => p.outsideTempC)));
  d.insideTempAvgC = average(present(observed.map((p) => p.insideTempC)));

  // Prefer the densest elevation source (phone GPS) when there is one.
  const phoneElev = present(sorted.filter((p) => p.source === "phone").map((p) => p.elevationM));
  const elevation = elevationChange(phoneElev.length >= 10 ? phoneElev : present(sorted.map((p) => p.elevationM)));
  d.ascentM = elevation?.ascent ?? null;
  d.descentM = elevation?.descent ?? null;

  // Under a kilometre the range readings' rounding swamps the figure.
  const lost = d.startRatedRangeKm != null && d.endRatedRangeKm != null ? d.startRatedRangeKm - d.endRatedRangeKm : null;
  const measurable = consumption != null && startKnown && !d.isInferred && lost != null && lost > 0 && (d.distanceKm ?? 0) >= 1;
  d.energyUsedKwh = measurable ? lost * consumption.kwhPerKm : null;
  d.energyEstimated = measurable && (consumption.estimated || extrapolated);
  return d;
}

/** A closed drive's energy restated for a new consumption figure, by the same rule as
 *  summarizeDrive, from the start and end range it stored. Only right for a drive that started
 *  where it was seen; see restatedDriveEnergy. */
export function driveEnergyFromRange(d: Pick<Drive, "distanceKm" | "startRatedRangeKm" | "endRatedRangeKm">, kwhPerKm: number): number | null {
  const lost = d.startRatedRangeKm != null && d.endRatedRangeKm != null ? d.startRatedRangeKm - d.endRatedRangeKm : null;
  return lost != null && lost > 0 && (d.distanceKm ?? 0) >= 1 ? lost * kwhPerKm : null;
}

/** A closed, followed drive's energy (and whether it's an estimate) under a new consumption
 *  figure, by the same rules as summarizeDrive. A drive found already moving (startEstimated) is
 *  summarized again from its readings: its stored start range is either the parked reading's, one
 *  worked out from the rest of the drive (still an estimate), or, when that couldn't be done, the
 *  first reading seen, which is too late to stand for the start (no energy at all). Only the
 *  first, inferred position tells those apart. Any other drive needs just its stored range. */
export function restatedDriveEnergy(d: Drive, positions: Position[], consumption: DriveConsumption): { energyUsedKwh: number | null; energyEstimated: boolean } {
  if (d.startEstimated && positions.length > 0) {
    const s = summarizeDrive(d, positions, consumption);
    return { energyUsedKwh: s.energyUsedKwh ?? null, energyEstimated: s.energyEstimated ?? false };
  }
  const energyUsedKwh = driveEnergyFromRange(d, consumption.kwhPerKm);
  return { energyUsedKwh, energyEstimated: energyUsedKwh != null && consumption.estimated };
}

/** The start battery and range of a drive whose first part went unseen, from the rate the
 *  observed part used them: rated km lost per km over at least a kilometre, carried back over
 *  the unseen kilometres. null when the observed part is too short or the rate isn't believable. */
function extrapolateStart(origin: Position, observed: Position[]): { ratedRangeKm: number; batteryLevel: number | null } | null {
  if (origin.odometerKm == null) return null;
  const withRange = observed.filter((p) => p.ratedRangeKm != null && p.odometerKm != null);
  const a = withRange[0], b = withRange[withRange.length - 1];
  if (!a || !b || b.odometerKm! - a.odometerKm! < 1) return null;
  const ratio = (a.ratedRangeKm! - b.ratedRangeKm!) / (b.odometerKm! - a.odometerKm!);
  if (ratio < MIN_RANGE_RATIO || ratio > MAX_RANGE_RATIO) return null;
  const ratedRangeKm = a.ratedRangeKm! + Math.max(0, a.odometerKm! - origin.odometerKm) * ratio;

  const withSoc = observed.filter((p) => p.batteryLevel != null && p.odometerKm != null);
  const c = withSoc[0], e = withSoc[withSoc.length - 1];
  let batteryLevel: number | null = null;
  if (c && e && e.odometerKm! - c.odometerKm! >= 1) {
    const perKm = (c.batteryLevel! - e.batteryLevel!) / (e.odometerKm! - c.odometerKm!);
    batteryLevel = Math.min(100, Math.round(c.batteryLevel! + Math.max(0, c.odometerKm! - origin.odometerKm) * Math.max(0, perKm)));
  }
  return { ratedRangeKm, batteryLevel };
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
  // A DC session only when most of the time charging was on a fast charger: one stray reading (a
  // Supercharger's handshake, a leftover flag) doesn't make a home charge DC.
  const powered = sorted.filter((s) => (s.chargerPowerKw ?? 0) > 0);
  const fast = present(powered.map((s) => s.fastChargerType));
  c.fastChargerType = fast.length * 2 > powered.length ? mode(fast) : null;

  // charge_energy_added is a cumulative counter, so sparse samples still give an exact total,
  // counted from the first reading (energy added before logging saw the session isn't ours).
  const added = present(sorted.map((s) => s.chargeEnergyAddedKwh));
  if (added.length) c.energyAddedKwh = counterIncrease(added);

  c.energyUsedKwh = energyUsed(sorted, c.energyAddedKwh);
  c.cost = tariff ? chargeCost(c, sorted, tariff, timeZone) : null;
  return c;
}

/** Integrates wall power. Uses phases × current × voltage on AC, since the reported charger
 *  power is too coarse there (it's rounded to whole kW). Only stretches whose power is known
 *  count towards coverage; an unknown reading isn't zero. */
export function energyUsed(samples: ChargeSample[], energyAddedKwh?: number | null): number | null {
  if (samples.length < 2) return null;
  const phases = inferPhases(samples);
  let kwh = 0, covered = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    const dt = (b.timestamp - a.timestamp) / 1000;
    if (dt <= 0 || dt > MAX_INTEGRATION_GAP_S) continue;
    const kw = wallPowerKw(a, phases);
    if (kw == null || kw < 0) continue;
    kwh += (kw * dt) / 3600;
    covered += dt;
  }
  const total = (samples[samples.length - 1].timestamp - samples[0].timestamp) / 1000;
  // Refuse to report a number when only a fraction of the session was seen.
  if (!(total > 0 && covered / total >= 0.8)) return null;
  // What came from the wall includes the charger's losses, so it can't be less than what reached
  // the battery: when it is, the readings missed part of the session.
  if (energyAddedKwh != null && kwh < energyAddedKwh) return null;
  return kwh;
}

function wallPowerKw(s: ChargeSample, phases: number | null): number | null {
  const ac = s.fastChargerType == null;
  if (ac && s.chargerActualCurrent != null && s.chargerVoltage != null && s.chargerActualCurrent > 0 && s.chargerVoltage > 0) {
    return ((phases ?? s.chargerPhases ?? 1) * s.chargerActualCurrent * s.chargerVoltage) / 1000;
  }
  return s.chargerPowerKw ?? null;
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
    if (c.durationMin == null) return null;
    // Each stretch between readings at the price of its own start, so a session that runs into
    // (or out of) an off-peak window is priced like the meter would.
    const end = c.endDate ?? c.startDate + c.durationMin * 60_000;
    const times = [c.startDate, ...samples.map((s) => s.timestamp).filter((x) => x > c.startDate && x < end), end];
    let cost = 0;
    for (let i = 1; i < times.length; i++) cost += tariffPrice(t, times[i - 1], timeZone) * ((times[i] - times[i - 1]) / 60_000);
    return t.sessionFee + cost;
  }
  const total = t.basis === "energyUsed" ? (c.energyUsedKwh ?? c.energyAddedKwh) : c.energyAddedKwh;
  if (total == null) return null;
  if (t.windows.length === 0) return t.sessionFee + total * t.pricePerUnit;
  // Time-of-use: spread energy over the samples using the cumulative counter.
  let cost = 0, attributed = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1].chargeEnergyAddedKwh, b = samples[i].chargeEnergyAddedKwh;
    if (a == null || b == null) continue;
    const kwh = counterIncrease([a, b]); // a counter reset counts its new value, as for energy added
    cost += kwh * tariffPrice(t, samples[i - 1].timestamp, timeZone);
    attributed += kwh;
  }
  if (attributed <= 0) return t.sessionFee + total * tariffPrice(t, c.startDate, timeZone);
  return t.sessionFee + cost * (total / attributed);
}
