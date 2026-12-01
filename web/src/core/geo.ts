// Port of Analytics/GeoMath.swift.

import type { Geofence } from "./models.js";

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance (haversine), in metres. */
export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const p1 = rad(lat1), p2 = rad(lat2);
  const dp = rad(lat2 - lat1), dl = rad(lon2 - lon1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function pathLengthKm(points: { lat: number; lon: number }[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += distanceMeters(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon);
  return total / 1000;
}

/** Ascent/descent with a dead-band so GPS altitude noise doesn't accumulate. null with fewer than
 *  two readings: unknown, not flat (the Fleet API reports no elevation at all). */
export function elevationChange(elevations: number[], threshold = 3): { ascent: number; descent: number } | null {
  if (elevations.length < 2) return null;
  let anchor = elevations[0], up = 0, down = 0;
  for (const e of elevations.slice(1)) {
    const delta = e - anchor;
    if (delta >= threshold) { up += delta; anchor = e; }
    else if (delta <= -threshold) { down += -delta; anchor = e; }
  }
  return { ascent: up, descent: down };
}

export function geofenceContains(g: Geofence, lat: number, lon: number): boolean {
  return distanceMeters(g.latitude, g.longitude, lat, lon) <= g.radiusM;
}

/** The closest geofence that contains the point, if any. */
export function nearestGeofence(fences: Geofence[], latitude: number, longitude: number): Geofence | null {
  let best: Geofence | null = null, bestD = Infinity;
  for (const g of fences) {
    const d = distanceMeters(g.latitude, g.longitude, latitude, longitude);
    if (d <= g.radiusM && d < bestD) { best = g; bestD = d; }
  }
  return best;
}
