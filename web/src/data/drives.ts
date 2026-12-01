// How the screens read a drive: which of its figures stand, which are guesses, and where it's
// listed. The core decides what was logged; these decide what's worth showing.

import { driveEfficiencyWhPerKm, driveIsOpen, type Drive, type Millis, type Position, type RoutePoint } from "../core/models";

/** A drive still going needs this much behind it before its efficiency means anything: the first
 *  kilometres carry the start's rounding and a cold cabin. */
const LIVE_MIN_KM = 3, LIVE_MIN_MINUTES = 3;
/** Only drives this long set the yardstick: short hops swing too much either way. */
const TYPICAL_MIN_KM = 3;

/** A drive with only the energy worth showing, for a car whose own consumption per rated km is
 *  `learnedKwhPerKm` (null until it has learned one). Applied as drives load, so every figure,
 *  total and yardstick built from them agrees.
 *  - An inferred drive has none: whatever an older row stored, the range it lost includes the time
 *    parked.
 *  - Before 2026-12-01 energy was integrated from power read every 15 seconds, which gave 32 to
 *    252 Wh/km on one car. Those rows are restated only once the car learns its own figure. Until
 *    then the logger marks every figure it gives as an estimate (a model's typical consumption),
 *    so a followed drive with energy that isn't marked can only be one of the old rows. */
export function withShownEnergy(d: Drive, learnedKwhPerKm: number | null | undefined): Drive {
  const legacy = learnedKwhPerKm == null && d.energyEstimated !== true;
  return d.energyUsedKwh != null && (d.isInferred || legacy) ? { ...d, energyUsedKwh: null } : d;
}

/** When a drive is listed. An inferred drive's start is only when the car was last seen parked
 *  (sometimes the evening before), so it's listed when the reading that found it moved came in. */
export function driveListedAt(d: Drive): Millis {
  return d.isInferred ? d.endDate ?? d.startDate : d.startDate;
}

/** Newest first, by when each drive is listed. */
export const byListedDesc = (a: Drive, b: Drive) => driveListedAt(b) - driveListedAt(a);

/** The efficiency to show for a drive, or null when it would mislead. An inferred drive has none
 *  (whatever an older row stored, the range it lost includes the time parked); a drive still
 *  going shows one after 3 km and 3 minutes; a finished one from a kilometre. */
export function shownEfficiencyWhPerKm(d: Drive): number | null {
  if (d.isInferred) return null;
  if (driveIsOpen(d) && ((d.distanceKm ?? 0) < LIVE_MIN_KM || (d.durationMin ?? 0) < LIVE_MIN_MINUTES)) return null;
  return driveEfficiencyWhPerKm(d);
}

/** Energy used, or null for an inferred drive (rows logged before 2026-12-01 may still carry one). */
export const shownEnergyKwh = (d: Drive): number | null => (d.isInferred ? null : d.energyUsedKwh ?? null);

/** How long the drive took; an inferred drive's time is only the window it happened in. */
export const shownDurationMin = (d: Drive): number | null => (d.isInferred ? null : d.durationMin ?? null);

/** The median efficiency of finished, followed drives of 3 km or more that have an energy figure:
 *  the yardstick for colouring a drive's efficiency. */
export function typicalEfficiency(drives: Drive[]): number | null {
  const v = drives
    .filter((d) => !driveIsOpen(d) && !d.isInferred && d.energyUsedKwh != null && (d.distanceKm ?? 0) >= TYPICAL_MIN_KM)
    .map(driveEfficiencyWhPerKm).filter((x): x is number => x != null).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
}

/** Rated range the drive used (negative if it gained some, say downhill). None for an inferred
 *  drive: between two parked readings the range also drains while the car sits. */
export function rangeUsedKm(d: Drive): number | null {
  if (d.isInferred || d.startRatedRangeKm == null || d.endRatedRangeKm == null) return null;
  return d.startRatedRangeKm - d.endRatedRangeKm;
}

/** The most power the drive gave back, as a positive number; none when it never regenerated. */
export const maxRegenKw = (d: Drive): number | null => (d.powerMinKw != null && d.powerMinKw < 0 ? -d.powerMinKw : null);

/** Whether the drive has elevation to show. The Fleet API reports none, and rows logged before
 *  2026-12-01 stored that as 0 m of ascent, so the readings decide, not the stored totals. */
export function hasElevation(d: Drive, positions: Position[]): boolean {
  return positions.filter((p) => p.elevationM != null).length >= 2 || (d.ascentM ?? 0) > 0 || (d.descentM ?? 0) > 0;
}

/** A drive's route split into what the car reported and the stretches it didn't: the straight
 *  line from where a drive first seen moving was last parked (its "inferred" first position), or
 *  for an inferred drive the line from where it was seen parked to where it was found. The
 *  unseen stretches are drawn dashed. */
export function driveRoute(d: Drive, positions: Position[]): { seen: Position[]; unseen: RoutePoint[][] } {
  const seen = positions.filter((p) => p.source !== "inferred");
  const unseen: RoutePoint[][] = [];
  for (let i = 1; i < positions.length; i++) {
    const a = positions[i - 1], b = positions[i];
    if (a.source === "inferred" || b.source === "inferred") unseen.push([{ lat: a.latitude, lon: a.longitude }, { lat: b.latitude, lon: b.longitude }]);
  }
  if (d.isInferred && seen.length < 2 && d.startLatitude != null && d.startLongitude != null && d.endLatitude != null && d.endLongitude != null) {
    unseen.push([{ lat: d.startLatitude, lon: d.startLongitude }, { lat: d.endLatitude, lon: d.endLongitude }]);
  }
  return { seen, unseen };
}

/** The thumbnail for a list row: the stored preview, or for an inferred drive the straight line
 *  between its two places (drawn dashed). */
export function driveSketch(d: Drive): { points: RoutePoint[]; dashed: boolean } {
  if ((d.routePreview?.length ?? 0) > 1) return { points: d.routePreview!, dashed: false };
  if (d.isInferred && d.startLatitude != null && d.startLongitude != null && d.endLatitude != null && d.endLongitude != null) {
    return { points: [{ lat: d.startLatitude, lon: d.startLongitude }, { lat: d.endLatitude, lon: d.endLongitude }], dashed: true };
  }
  return { points: [], dashed: false };
}
