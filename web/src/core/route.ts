// Port of Analytics/RouteSimplifier.swift: Douglas–Peucker simplification for route previews.

import type { RoutePoint } from "./models.js";

type XY = { x: number; y: number };

/** Simplifies to at most `maxPoints`, keeping the shape. Tolerance grows until it fits. */
export function routePreview(points: RoutePoint[], maxPoints = 32): RoutePoint[] | null {
  if (points.length < 2) return null;
  if (points.length <= maxPoints) return points;
  // A local equirectangular projection (metres), so the tolerance is in metres.
  const lat0 = ((points.reduce((s, p) => s + p.lat, 0) / points.length) * Math.PI) / 180;
  const xy = points.map((p) => ({ x: p.lon * Math.cos(lat0) * 111_320, y: p.lat * 110_540 }));
  let tolerance = 5;
  let keep = simplify(xy, tolerance);
  while (keep.length > maxPoints) {
    tolerance *= 1.6;
    keep = simplify(xy, tolerance);
  }
  return keep.map((i) => points[i]);
}

/** Indices kept, in order. */
export function simplify(p: XY[], tolerance: number): number[] {
  if (p.length <= 2) return p.map((_, i) => i);
  const keep = new Array<boolean>(p.length).fill(false);
  keep[0] = true;
  keep[p.length - 1] = true;
  const stack: [number, number][] = [[0, p.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    if (b <= a + 1) continue;
    let maxD = 0, index = a;
    for (let i = a + 1; i < b; i++) {
      const d = segmentDistance(p[i], p[a], p[b]);
      if (d > maxD) { maxD = d; index = i; }
    }
    if (maxD > tolerance) {
      keep[index] = true;
      stack.push([a, index], [index, b]);
    }
  }
  return keep.flatMap((k, i) => (k ? [i] : []));
}

function segmentDistance(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
