// Maps: MapLibre with OpenFreeMap's vector tiles (no key, no usage limits), dark for Night and
// Positron for Daylight. Drive routes are coloured by speed, edge-strong → ion → lightbar.

import "maplibre-gl/dist/maplibre-gl.css";
// MapLibre finds its worker next to its own file, which breaks once Vite bundles it; let Vite build
// the worker and hand MapLibre the address instead (works in dev and in the production build).
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { useEffect, useRef, useState } from "react";
import type { Map as MapLibreMap } from "maplibre-gl";
import type { Position, RoutePoint } from "../core/models";

const STYLE_DARK = "https://tiles.openfreemap.org/styles/dark";
const STYLE_LIGHT = "https://tiles.openfreemap.org/styles/positron";

const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const isLight = () => getComputedStyle(document.documentElement).colorScheme === "light";

/** Re-renders when the effective theme changes (system or the app's own setting). */
function useSchemeKey(): string {
  const [key, setKey] = useState(() => (typeof document === "undefined" ? "dark" : isLight() ? "light" : "dark"));
  useEffect(() => {
    const update = () => setKey(isLight() ? "light" : "dark");
    const mq = matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener("change", update);
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => { mq.removeEventListener("change", update); mo.disconnect(); };
  }, []);
  return key;
}

type Marker = { lat: number; lon: number; kind: "start" | "end" | "car" | "charge" };

export function RouteMap({ positions, route, markers = [], short, label, interactive = true }: {
  positions?: Position[]; route?: RoutePoint[] | null; markers?: Marker[]; short?: boolean; label: string; interactive?: boolean;
}) {
  const scheme = useSchemeKey();
  return <MapView key={scheme} positions={positions} route={route} markers={markers} short={short} label={label} interactive={interactive} light={scheme === "light"} />;
}

function MapView({ positions, route, markers, short, label, interactive, light }: {
  positions?: Position[]; route?: RoutePoint[] | null; markers: Marker[]; short?: boolean; label: string; interactive: boolean; light: boolean;
}) {
  const el = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);
  // Reloads hand over new arrays with the same content; only rebuild the map when it changes.
  const dataKey = JSON.stringify([
    positions?.length ?? 0, positions?.[0]?.timestamp, positions?.[positions.length - 1]?.timestamp,
    route?.length ?? 0, route?.[0], route?.[route.length - 1], markers,
  ]);

  useEffect(() => {
    if (!el.current) return;
    let map: MapLibreMap | null = null;
    let cancelled = false;
    const pts = positions?.length ? positions.map((p) => ({ lat: p.latitude, lon: p.longitude, speed: p.speedKmh ?? null })) :
      (route ?? []).map((p) => ({ lat: p.lat, lon: p.lon, speed: null as number | null }));
    const all = [...pts.map((p) => [p.lon, p.lat] as [number, number]), ...markers.map((m) => [m.lon, m.lat] as [number, number])];
    if (all.length === 0) return;

    import("maplibre-gl").then((maplibre) => {
      if (cancelled || !el.current) return;
      maplibre.setWorkerUrl(workerUrl);
      const lons = all.map((p) => p[0]), lats = all.map((p) => p[1]);
      const bounds: [[number, number], [number, number]] = [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
      const m = new maplibre.Map({
        container: el.current,
        style: light ? STYLE_LIGHT : STYLE_DARK,
        bounds, fitBoundsOptions: { padding: 40, maxZoom: 15 },
        interactive, attributionControl: { compact: true },
      });
      map = m;
      m.on("error", (e) => { if (String(e.error?.message ?? "").includes("style")) setFailed(true); });
      m.on("load", () => {
        const map = m;
        // Start the attribution folded into its (i) button; it opens on a tap.
        el.current?.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
        const ion = token("--ion"), steel = token("--edge-strong"), lightbar = light ? token("--ion") : token("--lightbar");
        if (pts.length > 1) {
          const hasSpeed = pts.some((p) => p.speed != null);
          const maxSpeed = Math.max(1, ...pts.map((p) => p.speed ?? 0));
          map.addSource("route", {
            type: "geojson",
            data: {
              type: "FeatureCollection",
              features: pts.slice(1).map((p, i) => ({
                type: "Feature", properties: { speed: ((pts[i].speed ?? 0) + (p.speed ?? 0)) / 2 },
                geometry: { type: "LineString", coordinates: [[pts[i].lon, pts[i].lat], [p.lon, p.lat]] },
              })),
            },
          });
          map.addLayer({ id: "route-glow", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" },
            paint: { "line-color": ion, "line-width": 9, "line-opacity": 0.18, "line-blur": 4 } });
          map.addLayer({ id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" },
            paint: {
              "line-width": 3.5,
              "line-color": hasSpeed
                ? ["interpolate", ["linear"], ["get", "speed"], 0, steel, maxSpeed * 0.55, ion, maxSpeed, lightbar]
                : ion,
            } });
        }
        for (const m of markers) {
          const dot = document.createElement("div");
          const color = m.kind === "end" ? token("--ink") : m.kind === "charge" ? token("--charge") : m.kind === "car" ? token("--ion") : token("--charge");
          dot.style.cssText = `width:12px;height:12px;background:${color};box-shadow:0 0 0 3px ${token("--surface-1")},0 0 12px ${color};` +
            (m.kind === "car" || m.kind === "charge" ? "border-radius:9999px;" : "");
          dot.setAttribute("aria-hidden", "true");
          new maplibre.Marker({ element: dot }).setLngLat([m.lon, m.lat]).addTo(map);
        }
      });
    }).catch(() => setFailed(true));

    return () => { cancelled = true; map?.remove(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataKey, interactive, light]);

  if (failed) return <div className={`map${short ? " map--short" : ""}`} role="img" aria-label={label}><RouteSketch points={route ?? positions?.map((p) => ({ lat: p.latitude, lon: p.longitude })) ?? []} /></div>;
  return <div ref={el} className={`map${short ? " map--short" : ""}`} role="img" aria-label={label} />;
}

/** A route drawn without a basemap: list thumbnails, and the fallback when tiles don't load. */
export function RouteSketch({ points, stroke = "currentColor" }: { points: RoutePoint[]; stroke?: string }) {
  if (points.length < 2) return <svg viewBox="0 0 44 36" width="100%" height="100%" aria-hidden="true" />;
  const lats = points.map((p) => p.lat), lons = points.map((p) => p.lon);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLon = Math.min(...lons), maxLon = Math.max(...lons);
  const kx = Math.cos(((minLat + maxLat) / 2) * (Math.PI / 180));
  const w = (maxLon - minLon) * kx || 1e-6, h = maxLat - minLat || 1e-6;
  const s = Math.min(36 / w, 28 / h);
  const ox = (44 - w * s) / 2, oy = (36 - h * s) / 2;
  const d = points.map((p, i) => `${i ? "L" : "M"}${(ox + (p.lon - minLon) * kx * s).toFixed(1)},${(oy + (maxLat - p.lat) * s).toFixed(1)}`).join(" ");
  return (
    <svg viewBox="0 0 44 36" width="100%" height="100%" aria-hidden="true">
      <path d={d} fill="none" stroke={stroke} strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" />
    </svg>
  );
}
