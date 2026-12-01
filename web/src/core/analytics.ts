// Port of Analytics/Analytics.swift: consumption, battery health, parked drain, gap
// reconciliation and period totals.

import { chargeIsDCFast, chargingIsActive, type ChargeSample, type ChargeSession, type Drive, type Millis, type RecordID, type StateRecord, type VehicleConfig, type VehicleSnapshot } from "./models.js";

// MARK: Consumption per rated km

/** Derives the car's consumption per rated km from logged charges. The car's rated range is
 *  battery energy divided by a fixed factor; every clean AC charge gives energy added / range
 *  added. Round it and take the most common value, needing more agreement at finer precision. */
export const ESTIMATOR_PASSES: { decimals: number; minCount: number }[] = [
  { decimals: 5, minCount: 8 }, { decimals: 4, minCount: 5 }, { decimals: 3, minCount: 3 }, { decimals: 2, minCount: 2 },
];

/** A charge's readings must cover at least this many percent below 95% to give a ratio. */
const ESTIMATOR_MIN_SOC_SPAN = 10;
/** Above this the car tapers and balances the pack, so energy added stops tracking range added. */
const ESTIMATOR_MAX_SOC = 95;

/** The charge-energy counter's total growth over a run of readings. The counter only grows
 *  within a session; a drop means it started again from zero, so its new value was all added
 *  since. A drop to zero adds nothing, which covers the reset after unplugging. */
export function counterIncrease(values: number[]): number {
  let total = 0;
  for (let i = 1; i < values.length; i++) total += values[i] >= values[i - 1] ? values[i] - values[i - 1] : values[i];
  return total;
}

/** Energy added per rated km gained over one charge: from its readings when there are any, from
 *  the first reading to the last one at or below 95%; from the session's own totals otherwise.
 *  DC fast charges are left out: their losses and the pack's heating skew the ratio. */
export function chargeRatio(c: ChargeSession, samples: ChargeSample[] = []): number | null {
  if (c.fastChargerType != null) return null;
  if (samples.length >= 2) {
    const usable = [...samples].sort((a, b) => a.timestamp - b.timestamp)
      .filter((s) => s.batteryLevel != null && s.ratedRangeKm != null && s.chargeEnergyAddedKwh != null);
    const lastIdx = usable.findLastIndex((s) => s.batteryLevel! <= ESTIMATOR_MAX_SOC);
    if (lastIdx < 1) return null;
    const first = usable[0], last = usable[lastIdx];
    const gained = last.ratedRangeKm! - first.ratedRangeKm!;
    const added = counterIncrease(usable.slice(0, lastIdx + 1).map((s) => s.chargeEnergyAddedKwh!));
    if (last.batteryLevel! - first.batteryLevel! < ESTIMATOR_MIN_SOC_SPAN || gained <= 0 || added <= 0) return null;
    return added / gained;
  }
  const m = c.durationMin, end = c.endBatteryLevel, e = c.energyAddedKwh, a = c.startRatedRangeKm, b = c.endRatedRangeKm;
  if (m == null || m <= 10 || end == null || end > ESTIMATOR_MAX_SOC || e == null || e <= 0 || a == null || b == null || b - a <= 0) return null;
  return e / (b - a);
}

/** `samples` holds each charge's readings by id; a charge without any is judged by its totals. */
export function estimateEfficiency(charges: ChargeSession[], samples: ReadonlyMap<RecordID, ChargeSample[]> = new Map()): { kwhPerKm: number; confirmations: number } | null {
  const ratios = charges.flatMap((c) => {
    const r = chargeRatio(c, c.id != null ? samples.get(c.id) : undefined);
    return r != null ? [r] : [];
  });
  for (const pass of ESTIMATOR_PASSES) {
    const scale = 10 ** pass.decimals;
    const counts = new Map<number, number>();
    for (const r of ratios) {
      const k = Math.round(r * scale) / scale;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    // Most common; ties go to the smaller value, as in the Swift.
    let best: [number, number] | null = null;
    for (const [k, n] of counts) if (!best || n > best[1] || (n === best[1] && k < best[0])) best = [k, n];
    if (best && best[1] >= pass.minCount && best[0] > 0) return { kwhPerKm: best[0], confirmations: best[1] };
  }
  return null;
}

/** Typical consumption per rated km by model and trim, for a car that hasn't charged enough yet to
 *  learn its own. Only cars checked against their own readings are listed; anything else gets no
 *  default (and no drive energy) until it learns one. Keyed by the config's model and trim
 *  badging, which vehicle_data reports (the stored vehicles.config doesn't keep the trim). */
const MODEL_DEFAULT_KWH_PER_RATED_KM: { model: VehicleConfig["model"]; trim: string; kwhPerKm: number }[] = [
  // Model 3 rear-wheel drive: about 57 kWh usable over an EPA 272 mi (437.7 km) rated range.
  // A steady-speed stretch of a logged drive gave about 0.133.
  { model: "model3", trim: "50", kwhPerKm: 0.131 },
];

export function modelDefaultKwhPerKm(config: VehicleConfig | null | undefined): number | null {
  if (!config) return null;
  const trim = (config.trimBadging ?? "").toLowerCase();
  return MODEL_DEFAULT_KWH_PER_RATED_KM.find((d) => d.model === config.model && d.trim === trim)?.kwhPerKm ?? null;
}

// MARK: Battery health

export interface DegradationPoint { date: Millis; rangeAt100Km: number; capacityKwh: number | null }

/** Projected range at 100% from the end of each charge (the most stable reading). Charges
 *  ending below 50% are too noisy to use. */
export function degradationSeries(charges: ChargeSession[], efficiencyKwhPerKm: number | null | undefined): DegradationPoint[] {
  return charges.flatMap((c) => {
    const soc = c.endBatteryLevel, r = c.endRatedRangeKm;
    if (c.endDate == null || soc == null || soc < 50 || r == null || r <= 0) return [];
    const full = r / (soc / 100);
    return [{ date: c.endDate, rangeAt100Km: full, capacityKwh: efficiencyKwhPerKm != null ? full * efficiencyKwhPerKm : null }];
  }).sort((a, b) => a.date - b.date);
}

/** Percent of the original range left: the median of the last few points over the first few. The
 *  two windows never share a point (with a short history they'd compare a charge with itself),
 *  and it takes four points to say anything. */
export function healthPercent(series: DegradationPoint[], window = 5): number | null {
  if (series.length < 4) return null;
  const w = Math.min(window, Math.floor(series.length / 2));
  const first = median(series.slice(0, w).map((p) => p.rangeAt100Km));
  const last = median(series.slice(-w).map((p) => p.rangeAt100Km));
  if (first == null || last == null || first <= 0) return null;
  return Math.min(100, (last / first) * 100);
}

// MARK: Parked drain

export interface ParkingPeriod {
  start: Millis;
  end: Millis;
  rangeLostKm: number;
  socLost: number;
  energyLostKwh: number | null;
  /** Fraction of the period the car was asleep (0...1), when states are known. */
  asleepFraction: number | null;
}
export const parkingHours = (p: ParkingPeriod) => (p.end - p.start) / 3_600_000;
export const rangeLostPerDayKm = (p: ParkingPeriod) => { const h = parkingHours(p); return h > 0 ? (p.rangeLostKm / h) * 24 : 0; };
export const wattsAverage = (p: ParkingPeriod) => { const h = parkingHours(p); return p.energyLostKwh == null ? null : h > 0 ? (p.energyLostKwh * 1000) / h : 0; };

/** Parking periods from the gaps between activities (drives and charges). */
export function parkingPeriods(opts: { drives: Drive[]; charges: ChargeSession[]; states?: StateRecord[]; efficiencyKwhPerKm: number | null | undefined; minHours?: number }): ParkingPeriod[] {
  const { drives, charges, states = [], efficiencyKwhPerKm, minHours = 1 } = opts;
  type Edge = { start: Millis; end: Millis; startRange?: number | null; endRange?: number | null; startSoc?: number | null; endSoc?: number | null };
  const edges: Edge[] = [
    ...drives.flatMap((d) => (d.endDate != null ? [{ start: d.startDate, end: d.endDate, startRange: d.startRatedRangeKm, endRange: d.endRatedRangeKm, startSoc: d.startBatteryLevel, endSoc: d.endBatteryLevel }] : [])),
    ...charges.flatMap((c) => (c.endDate != null ? [{ start: c.startDate, end: c.endDate, startRange: c.startRatedRangeKm, endRange: c.endRatedRangeKm, startSoc: c.startBatteryLevel, endSoc: c.endBatteryLevel }] : [])),
  ].sort((a, b) => a.start - b.start);
  if (edges.length < 2) return [];
  const out: ParkingPeriod[] = [];
  for (let i = 1; i < edges.length; i++) {
    const a = edges[i - 1], b = edges[i];
    const hours = (b.start - a.end) / 3_600_000;
    if (hours < minHours || a.endRange == null || b.startRange == null || a.endSoc == null || b.startSoc == null) continue;
    const lost = Math.max(0, a.endRange - b.startRange);
    const asleep = asleepSeconds(states, a.end, b.start) / (hours * 3600);
    // Unknown when no state record covers any of the stop (older history has none). Same rule as
    // VampireDrainAnalyzer in Analytics.swift.
    const known = coveredSeconds(states, a.end, b.start) > 0;
    out.push({
      start: a.end, end: b.start, rangeLostKm: lost, socLost: Math.max(0, a.endSoc - b.startSoc),
      energyLostKwh: efficiencyKwhPerKm != null ? lost * efficiencyKwhPerKm : null,
      asleepFraction: known ? asleep : null,
    });
  }
  return out;
}

function asleepSeconds(states: StateRecord[], from: Millis, to: Millis): number {
  return coveredSeconds(states.filter((s) => s.kind === "asleep" || s.kind === "offline"), from, to);
}

function coveredSeconds(states: StateRecord[], from: Millis, to: Millis): number {
  return states.reduce((sum, s) => {
    const start = Math.max(s.startDate, from), end = Math.min(s.endDate ?? to, to);
    return sum + Math.max(0, (end - start) / 1000);
  }, 0);
}

// MARK: Gap reconciliation

export type GapFinding = { kind: "missedDrive"; drive: Drive } | { kind: "missedCharge"; charge: ChargeSession };

export interface GapOptions {
  /** Odometer movement that counts as a missed drive (a parking move is a few hundred metres). */
  minDistanceKm?: number;
  /** When the car was last known to be parked at `a`: a missed drive happened after it. */
  windowStart?: Millis | null;
  /** The drive in the gap was folded into the drive that starts at `b`, estimated to have left at
   *  this moment: look only for a charge, at `a`'s place and over by then. */
  foldedAt?: Millis | null;
}

/** Two snapshots can straddle activity the logger never saw (the poller was paused or the car
 *  was driven while asleep checks were sparse). This infers what happened between them. */
export function reconcileGap(a: VehicleSnapshot, b: VehicleSnapshot, { minDistanceKm = 0.1, windowStart, foldedAt }: GapOptions = {}): GapFinding[] {
  const out: GapFinding[] = [];
  const folded = foldedAt != null;
  if (!folded && a.odometerKm != null && b.odometerKm != null && b.odometerKm - a.odometerKm >= minDistanceKm) {
    out.push({
      kind: "missedDrive",
      drive: {
        // When it happened is only known to be somewhere in this window, so it has no duration
        // (and no average speed); the window shows as its start and end.
        vin: a.vin, startDate: Math.min(Math.max(a.timestamp, windowStart ?? a.timestamp), b.timestamp), endDate: b.timestamp, isInferred: true,
        startOdometerKm: a.odometerKm, endOdometerKm: b.odometerKm, distanceKm: b.odometerKm - a.odometerKm,
        startLatitude: a.latitude, startLongitude: a.longitude, endLatitude: b.latitude, endLongitude: b.longitude,
        startBatteryLevel: a.batteryLevel, endBatteryLevel: b.batteryLevel,
        startRatedRangeKm: a.ratedRangeKm, endRatedRangeKm: b.ratedRangeKm,
        durationMin: null, energyUsedKwh: null,
      },
    });
  }
  if (a.batteryLevel != null && b.batteryLevel != null && b.batteryLevel - a.batteryLevel >= 2 && !chargingIsActive(b.chargingState)) {
    // With a folded drive the charge came first, where the car was parked, and ended before it left.
    const place = folded ? a : b;
    out.push({
      kind: "missedCharge",
      charge: {
        vin: a.vin, startDate: a.timestamp, endDate: folded ? Math.max(a.timestamp, foldedAt) : b.timestamp, sampleCount: 0,
        startBatteryLevel: a.batteryLevel, endBatteryLevel: b.batteryLevel,
        startRatedRangeKm: a.ratedRangeKm, endRatedRangeKm: b.ratedRangeKm,
        latitude: place.latitude, longitude: place.longitude,
        // A finished charge keeps charge_energy_added until the next one starts.
        energyAddedKwh: b.chargingState === "Complete" || b.chargingState === "Stopped" ? b.chargeEnergyAddedKwh : null,
        durationMin: null,
      },
    });
  }
  return out;
}

// MARK: Period totals

export interface PeriodStats {
  driveCount: number;
  /** Every drive, inferred ones included: the odometer moved that far. */
  distanceKm: number;
  /** Followed drives only: an inferred drive's time is a window, not time behind the wheel. */
  drivingHours: number;
  energyUsedKwh: number;
  chargeCount: number;
  energyAddedKwh: number;
  chargeCost: number;
  dcFastShare: number | null;
  /** Energy over distance for the drives that have an energy figure (followed, 1 km or more). */
  efficiencyWhPerKm: number | null;
  /** The distance efficiencyWhPerKm covers, to show how much of the period it speaks for. */
  energyDistanceKm: number;
  costPerKm: number | null;
}

export function periodStats(drives: Drive[], charges: ChargeSession[]): PeriodStats {
  let distanceKm = 0, drivingHours = 0, energyUsedKwh = 0, energyAddedKwh = 0, chargeCost = 0, dc = 0;
  let energyDistanceKm = 0, measuredKwh = 0;
  for (const d of drives) {
    distanceKm += d.distanceKm ?? 0;
    if (!d.isInferred) drivingHours += (d.durationMin ?? 0) / 60;
    energyUsedKwh += d.energyUsedKwh ?? 0;
    // Only drives with their own energy count towards efficiency, so drives without a figure
    // don't dilute it with distance and no energy.
    if (d.energyUsedKwh != null && !d.isInferred && (d.distanceKm ?? 0) >= 1) {
      measuredKwh += d.energyUsedKwh;
      energyDistanceKm += d.distanceKm!;
    }
  }
  for (const c of charges) {
    energyAddedKwh += c.energyAddedKwh ?? 0;
    chargeCost += c.cost ?? 0;
    if (chargeIsDCFast(c)) dc += c.energyAddedKwh ?? 0;
  }
  return {
    driveCount: drives.length, distanceKm, drivingHours, energyUsedKwh,
    chargeCount: charges.length, energyAddedKwh, chargeCost,
    dcFastShare: energyAddedKwh > 0 ? dc / energyAddedKwh : null,
    efficiencyWhPerKm: energyDistanceKm >= 1 ? (measuredKwh * 1000) / energyDistanceKm : null, energyDistanceKm,
    costPerKm: distanceKm > 1 && chargeCost > 0 ? chargeCost / distanceKm : null,
  };
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 === 1 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}
