// Maps: MapLibre with OpenFreeMap's vector tiles (no key, no usage limits), dark for Night and
// Positron for Daylight. Drive routes are coloured by speed, edge-strong → ion → lightbar; the
// stretches the car didn't report (where a drive began before it was seen) are dashed.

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

export function RouteMap({ positions, route, unseen = [], markers = [], short, label, interactive = true }: {
  positions?: Position[]; route?: RoutePoint[] | null;
  /** Straight lines the car wasn't seen driving (an estimated start, an inferred drive): dashed. */
  unseen?: RoutePoint[][];
  markers?: Marker[]; short?: boolean; label: string; interactive?: boolean;
}) {
  const scheme = useSchemeKey();
  return <MapView key={scheme} positions={positions} route={route} unseen={unseen} markers={markers} short={short} label={label} interactive={interactive} light={scheme === "light"} />;
}

type Point = { lat: number; lon: number; speed: number | null };
type Live = { map: MapLibreMap; maplibre: typeof import("maplibre-gl"); loaded: boolean; userMoved: boolean; drawn: boolean; markers: { kind: Marker["kind"]; marker: import("maplibre-gl").Marker }[] };

const pointsOf = (positions?: Position[], route?: RoutePoint[] | null): Point[] =>
  positions?.length ? positions.map((p) => ({ lat: p.latitude, lon: p.longitude, speed: p.speedKmh ?? null })) :
    (route ?? []).map((p) => ({ lat: p.lat, lon: p.lon, speed: null }));

function boundsOf(pts: Point[], markers: Marker[], unseen: RoutePoint[][] = []): [[number, number], [number, number]] | null {
  const all = [...pts.map((p) => [p.lon, p.lat]), ...markers.map((m) => [m.lon, m.lat]), ...unseen.flat().map((p) => [p.lon, p.lat])];
  if (all.length === 0) return null;
  const lons = all.map((p) => p[0]), lats = all.map((p) => p[1]);
  return [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
}

const FIT = { padding: 40, maxZoom: 15 };

/** The map is built once (per theme) and its route and markers are updated in place, so a drive
 *  that grows every 15 seconds doesn't rebuild it, and someone who pans or zooms keeps their view.
 *  Until they do, it follows the route and the car. */
function MapView({ positions, route, unseen, markers, short, label, interactive, light }: {
  positions?: Position[]; route?: RoutePoint[] | null; unseen: RoutePoint[][]; markers: Marker[]; short?: boolean; label: string; interactive: boolean; light: boolean;
}) {
  const el = useRef<HTMLDivElement | null>(null);
  const live = useRef<Live | null>(null);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(0);
  // Reloads hand over new arrays with the same content; only redraw when it changes.
  const dataKey = JSON.stringify([
    positions?.length ?? 0, positions?.[0]?.timestamp, positions?.[positions.length - 1]?.timestamp,
    route?.length ?? 0, route?.[0], route?.[route.length - 1], markers, unseen,
  ]);
  const hasData = !!boundsOf(pointsOf(positions, route), markers, unseen);

  // Build the map.
  useEffect(() => {
    if (!el.current || !hasData) return;
    let map: MapLibreMap | null = null;
    let cancelled = false;
    import("maplibre-gl").then((maplibre) => {
      if (cancelled || !el.current) return;
      maplibre.setWorkerUrl(workerUrl);
      const bounds = boundsOf(pointsOf(positions, route), markers, unseen)!;
      const m = new maplibre.Map({
        container: el.current,
        style: light ? STYLE_LIGHT : STYLE_DARK,
        bounds, fitBoundsOptions: FIT,
        interactive, attributionControl: { compact: true },
      });
      map = m;
      const state: Live = { map: m, maplibre, loaded: false, userMoved: false, drawn: false, markers: [] };
      live.current = state;
      m.on("error", (e) => { if (String(e.error?.message ?? "").includes("style")) setFailed(true); });
      // Only a person's pan or zoom carries the browser event; the map's own fits don't.
      m.on("movestart", (e) => { if ((e as { originalEvent?: unknown }).originalEvent) state.userMoved = true; });
      m.on("load", () => {
        // Start the attribution folded into its (i) button; it opens on a tap.
        el.current?.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
        const ion = token("--ion");
        // Under the route: a guess, so thin, muted and dashed, never coloured by a speed it didn't report.
        m.addSource("unseen", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
        m.addLayer({ id: "unseen", type: "line", source: "unseen", layout: { "line-cap": "butt", "line-join": "round" },
          paint: { "line-color": token("--ink-muted"), "line-width": 2.5, "line-dasharray": [2, 2] } });
        m.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
        m.addLayer({ id: "route-glow", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": ion, "line-width": 9, "line-opacity": 0.18, "line-blur": 4 } });
        m.addLayer({ id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-width": 3.5, "line-color": ion } });
        state.loaded = true;
        setLoaded((n) => n + 1);
      });
    }).catch(() => setFailed(true));

    return () => { cancelled = true; live.current = null; map?.remove(); };
    // Built from the data at hand; later data is drawn by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasData, interactive, light]);

  // Draw the route and markers: once the map has loaded, then whenever they change.
  useEffect(() => {
    const state = live.current;
    if (!state?.loaded) return;
    const { map, maplibre } = state;
    const pts = pointsOf(positions, route);
    const ion = token("--ion"), steel = token("--edge-strong"), lightbar = light ? token("--ion") : token("--lightbar");
    const hasSpeed = pts.some((p) => p.speed != null);
    const maxSpeed = Math.max(1, ...pts.map((p) => p.speed ?? 0));
    (map.getSource("route") as import("maplibre-gl").GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: pts.length > 1 ? pts.slice(1).map((p, i) => ({
        type: "Feature", properties: { speed: ((pts[i].speed ?? 0) + (p.speed ?? 0)) / 2 },
        geometry: { type: "LineString", coordinates: [[pts[i].lon, pts[i].lat], [p.lon, p.lat]] },
      })) : [],
    });
    (map.getSource("unseen") as import("maplibre-gl").GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: unseen.filter((line) => line.length > 1).map((line) => ({
        type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: line.map((p) => [p.lon, p.lat]) },
      })),
    });
    map.setPaintProperty("route", "line-color", hasSpeed
      ? ["interpolate", ["linear"], ["get", "speed"], 0, steel, maxSpeed * 0.55, ion, maxSpeed, lightbar]
      : ion);

    // Markers: move the ones that are still there, replace the rest.
    markers.forEach((mk, i) => {
      const have = state.markers[i];
      if (have && have.kind === mk.kind) { have.marker.setLngLat([mk.lon, mk.lat]); return; }
      have?.marker.remove();
      const dot = document.createElement("div");
      const color = mk.kind === "end" ? token("--ink") : mk.kind === "charge" ? token("--charge") : mk.kind === "car" ? token("--ion") : token("--charge");
      dot.style.cssText = `width:12px;height:12px;background:${color};box-shadow:0 0 0 3px ${token("--surface-1")},0 0 12px ${color};` +
        (mk.kind === "car" || mk.kind === "charge" ? "border-radius:9999px;" : "");
      dot.setAttribute("aria-hidden", "true");
      state.markers[i] = { kind: mk.kind, marker: new maplibre.Marker({ element: dot }).setLngLat([mk.lon, mk.lat]).addTo(map) };
    });
    for (const extra of state.markers.splice(markers.length)) extra.marker.remove();

    // Follow the route and the car until someone moves the map themselves.
    const bounds = boundsOf(pts, markers, unseen);
    if (bounds && !state.userMoved) map.fitBounds(bounds, { ...FIT, duration: state.drawn ? 600 : 0 });
    state.drawn = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, dataKey]);

  if (failed) {
    const seen = route ?? positions?.map((p) => ({ lat: p.latitude, lon: p.longitude })) ?? [];
    return <div className={`map${short ? " map--short" : ""}`} role="img" aria-label={label}>
      <RouteSketch points={seen.length > 1 ? seen : unseen[0] ?? []} dashed={seen.length < 2} />
    </div>;
  }
  return <div ref={el} className={`map${short ? " map--short" : ""}`} role="img" aria-label={label} />;
}

/** A route drawn without a basemap: list thumbnails, and the fallback when tiles don't load. */
export function RouteSketch({ points, stroke = "currentColor", dashed }: { points: RoutePoint[]; stroke?: string; dashed?: boolean }) {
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
      <path d={d} fill="none" stroke={stroke} strokeWidth="1.6" strokeLinecap={dashed ? "butt" : "square"} strokeLinejoin="miter"
        strokeDasharray={dashed ? "3 2.5" : undefined} />
    </svg>
  );
}
