// Street addresses from coordinates: OpenStreetMap's Nominatim (reverse geocoding), free and
// keyless. Its usage policy (operations.osmfoundation.org/policies/nominatim) asks for an
// identifying User-Agent, at most one request a second and no bulk use, so the poller looks up
// only a few points per run, one at a time: where drives start and end, where the car charges,
// and where it is now (when it has moved). Only coordinates are sent. Results are © OpenStreetMap
// contributors (ODbL), credited in Settings.

import type { SupabaseClient } from "@supabase/supabase-js";
import { distanceMeters } from "../../src/core/geo.js";

const ENDPOINT = "https://nominatim.openstreetmap.org/reverse";
const USER_AGENT = "TeslaLink/0.1 (personal car logger; +https://teslalink.vercel.app)";
const GAP_MS = 1_100;

export interface Place { lat: number; lon: number; address: string; at: number }

type Fetch = typeof fetch;

/** "12 Main St, Wesley Chapel": the street (with the number when known) and the town. */
export function shortAddress(raw: unknown): string | null {
  const r = raw && typeof raw === "object" ? (raw as { address?: Record<string, unknown>; name?: unknown; display_name?: unknown }) : null;
  const a = r?.address ?? {};
  const s = (k: string) => (typeof a[k] === "string" && (a[k] as string).trim() ? (a[k] as string).trim() : null);
  const street = s("road") ?? s("pedestrian") ?? s("footway") ?? s("path") ?? s("cycleway");
  const place = (typeof r?.name === "string" && r.name.trim()) || s("amenity") || s("shop") || s("building");
  const area = s("city") ?? s("town") ?? s("village") ?? s("hamlet") ?? s("suburb") ?? s("municipality") ?? s("county");
  const first = street ? [s("house_number"), street].filter(Boolean).join(" ") : place || s("neighbourhood") || s("quarter");
  const parts = [first, area].filter((p): p is string => !!p);
  if (parts.length) return [...new Set(parts)].join(", ");
  const display = typeof r?.display_name === "string" ? r.display_name.split(",").map((p) => p.trim()).filter(Boolean).slice(0, 2).join(", ") : "";
  return display || null;
}

/** Spaces lookups at least GAP_MS apart within one function run. */
export class Geocoder {
  private last = 0;
  constructor(private readonly fetchFn: Fetch = fetch) {}

  async reverse(lat: number, lon: number): Promise<string | null> {
    const wait = this.last + GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.last = Date.now();
    const q = new URLSearchParams({ format: "jsonv2", lat: lat.toFixed(5), lon: lon.toFixed(5), zoom: "18", addressdetails: "1" });
    try {
      const res = await this.fetchFn(`${ENDPOINT}?${q}`, { headers: { "user-agent": USER_AGENT, accept: "application/json", "accept-language": "en" }, signal: AbortSignal.timeout(6_000) });
      if (!res.ok) return null;
      return shortAddress(await res.json());
    } catch {
      return null;
    }
  }
}

/** Whether the car's current place needs looking up again: it moved more than 150 m, or (while
 *  driving) the last lookup is more than two minutes old. */
export function placeIsStale(prev: Place | null | undefined, lat: number, lon: number, driving: boolean, now: number): boolean {
  if (!prev) return true;
  const moved = distanceMeters(prev.lat, prev.lon, lat, lon);
  if (moved <= 150) return false;
  return !driving || now - prev.at >= 120_000;
}

/** Fills in a few missing addresses on the given people's drives and charges, oldest gaps last.
 *  Stops when `budget` lookups are spent or `deadline` passes. Writes only the address columns. */
export async function fillAddresses(db: SupabaseClient, geocoder: Geocoder, userIds: string[], budget: number, deadline: number): Promise<number> {
  if (userIds.length === 0 || budget <= 0) return 0;
  let used = 0;
  const left = () => used < budget && Date.now() + GAP_MS + 6_000 < deadline;
  const lookup = async (lat: number, lon: number) => { used++; return geocoder.reverse(lat, lon); };

  const { data: starts } = await db.from("drives").select("id,start_latitude,start_longitude").in("user_id", userIds)
    .is("start_address", null).not("start_latitude", "is", null).order("start_date", { ascending: false }).limit(budget);
  for (const d of (starts ?? []) as { id: number; start_latitude: number; start_longitude: number }[]) {
    if (!left()) return used;
    const address = await lookup(d.start_latitude, d.start_longitude);
    if (address) await db.from("drives").update({ start_address: address }).eq("id", d.id);
  }
  const { data: ends } = await db.from("drives").select("id,end_latitude,end_longitude").in("user_id", userIds)
    .is("end_address", null).not("end_date", "is", null).not("end_latitude", "is", null).order("start_date", { ascending: false }).limit(budget);
  for (const d of (ends ?? []) as { id: number; end_latitude: number; end_longitude: number }[]) {
    if (!left()) return used;
    const address = await lookup(d.end_latitude, d.end_longitude);
    if (address) await db.from("drives").update({ end_address: address }).eq("id", d.id);
  }
  const { data: charges } = await db.from("charges").select("id,latitude,longitude").in("user_id", userIds)
    .is("address", null).not("latitude", "is", null).order("start_date", { ascending: false }).limit(budget);
  for (const c of (charges ?? []) as { id: number; latitude: number; longitude: number }[]) {
    if (!left()) return used;
    const address = await lookup(c.latitude, c.longitude);
    if (address) await db.from("charges").update({ address }).eq("id", c.id);
  }
  return used;
}
