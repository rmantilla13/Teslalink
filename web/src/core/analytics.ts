// Port of Analytics/Analytics.swift: consumption, battery health, parked drain, gap
// reconciliation and period totals.

import { chargeIsDCFast, chargingIsActive, type ChargeSession, type Drive, type Millis, type StateRecord, type VehicleSnapshot } from "./models.js";

// MARK: Consumption per rated km

/** Derives the car's consumption per rated km from logged charges. The car's rated range is
 *  battery energy divided by a fixed factor; every clean AC charge gives energy added / range
 *  added. Round it and take the most common value, needing more agreement at finer precision. */
export const ESTIMATOR_PASSES: { decimals: number; minCount: number }[] = [
  { decimals: 5, minCount: 8 }, { decimals: 4, minCount: 5 }, { decimals: 3, minCount: 3 }, { decimals: 2, minCount: 2 },
];

export function estimateEfficiency(charges: ChargeSession[]): { kwhPerKm: number; confirmations: number } | null {
  const ratios = charges.flatMap((c) => {
    const m = c.durationMin, end = c.endBatteryLevel, e = c.energyAddedKwh, a = c.startRatedRangeKm, b = c.endRatedRangeKm;
    if (m == null || m <= 10 || end == null || end > 95 || e == null || e <= 0 || a == null || b == null || b - a <= 0) return [];
    return [e / (b - a)];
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

/** Percent of the original range left: the median of the last few points over the first few. */
export function healthPercent(series: DegradationPoint[], window = 5): number | null {
  if (series.length < 2) return null;
  const first = median(series.slice(0, window).map((p) => p.rangeAt100Km));
  const last = median(series.slice(-window).map((p) => p.rangeAt100Km));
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
    // Differs from the Swift on purpose: unknown when no state record covers any of the stop (the
    // Swift only checks that some states exist at all, so older history read as "kept awake").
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

/** Two snapshots can straddle activity the logger never saw (the poller was paused or the car
 *  was driven while asleep checks were sparse). This infers what happened between them. */
export function reconcileGap(a: VehicleSnapshot, b: VehicleSnapshot, minDistanceKm = 0.2): GapFinding[] {
  const out: GapFinding[] = [];
  if (a.odometerKm != null && b.odometerKm != null && b.odometerKm - a.odometerKm >= minDistanceKm) {
    out.push({
      kind: "missedDrive",
      drive: {
        vin: a.vin, startDate: a.timestamp, endDate: b.timestamp, isInferred: true,
        startOdometerKm: a.odometerKm, endOdometerKm: b.odometerKm, distanceKm: b.odometerKm - a.odometerKm,
        startLatitude: a.latitude, startLongitude: a.longitude, endLatitude: b.latitude, endLongitude: b.longitude,
        startBatteryLevel: a.batteryLevel, endBatteryLevel: b.batteryLevel,
        startRatedRangeKm: a.ratedRangeKm, endRatedRangeKm: b.ratedRangeKm,
        // The true duration is unknown; the span between snapshots is an upper bound.
        durationMin: (b.timestamp - a.timestamp) / 60_000,
      },
    });
  }
  if (a.batteryLevel != null && b.batteryLevel != null && b.batteryLevel - a.batteryLevel >= 2 && !chargingIsActive(b.chargingState)) {
    out.push({
      kind: "missedCharge",
      charge: {
        vin: a.vin, startDate: a.timestamp, endDate: b.timestamp, sampleCount: 0,
        startBatteryLevel: a.batteryLevel, endBatteryLevel: b.batteryLevel,
        startRatedRangeKm: a.ratedRangeKm, endRatedRangeKm: b.ratedRangeKm,
        latitude: b.latitude, longitude: b.longitude,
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
  distanceKm: number;
  drivingHours: number;
  energyUsedKwh: number;
  chargeCount: number;
  energyAddedKwh: number;
  chargeCost: number;
  dcFastShare: number | null;
  efficiencyWhPerKm: number | null;
  costPerKm: number | null;
}

export function periodStats(drives: Drive[], charges: ChargeSession[]): PeriodStats {
  let distanceKm = 0, drivingHours = 0, energyUsedKwh = 0, energyAddedKwh = 0, chargeCost = 0, dc = 0;
  for (const d of drives) {
    distanceKm += d.distanceKm ?? 0;
    drivingHours += (d.durationMin ?? 0) / 60;
    energyUsedKwh += d.energyUsedKwh ?? 0;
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
    efficiencyWhPerKm: distanceKm > 1 ? (energyUsedKwh * 1000) / distanceKm : null,
    costPerKm: distanceKm > 1 && chargeCost > 0 ? chargeCost / distanceKm : null,
  };
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 === 1 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}
