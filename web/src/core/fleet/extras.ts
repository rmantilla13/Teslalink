// Parsers for the Fleet API's extra read-only answers: nearby charging sites, release notes and
// fleet status. Tesla doesn't document their fields one by one (developer.tesla.com, checked
// 2026-11-30), so these take what's there and well-typed and leave the rest out. An answer without
// the field a parser looks for gives null, not an empty list, so a wrong guess at Tesla's shape
// can't pass for "there's nothing".

import { KM_PER_MILE } from "./models.js";

export interface ChargingSite {
  name: string;
  kind: "supercharger" | "destination";
  distanceKm: number | null;
  availableStalls: number | null;
  totalStalls: number | null;
  closed: boolean;
  lat: number | null;
  lon: number | null;
}

export interface ReleaseNote { title: string; subtitle: string | null; description: string | null; version: string | null }

export interface KeyStatus {
  vin: string;
  /** Whether the car has TeslaLink's virtual key; null when Tesla didn't say. */
  paired: boolean | null;
  /** Whether the car only takes signed commands (most cars now). */
  protocolRequired: boolean | null;
  firmware: string | null;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && isFinite(v) ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

/** Superchargers first, then destination chargers, each nearest first. */
export function chargingSitesFrom(raw: unknown): ChargingSite[] | null {
  const r = obj(raw);
  if (!Array.isArray(r?.superchargers) && !Array.isArray(r?.destination_charging)) return null;
  const list = (key: string, kind: ChargingSite["kind"]): ChargingSite[] => arr(r?.[key]).flatMap((x) => {
    const s = obj(x);
    const name = str(s?.name);
    if (!s || !name) return [];
    const loc = obj(s.location);
    const miles = num(s.distance_miles);
    return [{
      name, kind, distanceKm: miles == null ? null : miles * KM_PER_MILE,
      availableStalls: num(s.available_stalls), totalStalls: num(s.total_stalls), closed: bool(s.site_closed) ?? false,
      lat: num(loc?.lat), lon: num(loc?.long ?? loc?.lon),
    }];
  }).sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity));
  return [...list("superchargers", "supercharger"), ...list("destination_charging", "destination")];
}

export function releaseNotesFrom(raw: unknown): ReleaseNote[] | null {
  const r = obj(raw);
  if (!Array.isArray(r?.release_notes)) return null;
  return arr(r?.release_notes).flatMap((x) => {
    const n = obj(x);
    const title = str(n?.title);
    return n && title ? [{ title, subtitle: str(n.subtitle), description: str(n.description), version: str(n.customer_version) }] : [];
  });
}

export function keyStatusFrom(raw: unknown, vins: string[]): KeyStatus[] | null {
  const r = obj(raw);
  if (!Array.isArray(r?.key_paired_vins) && !Array.isArray(r?.unpaired_vins) && !obj(r?.vehicle_info)) return null;
  const paired = new Set(arr(r?.key_paired_vins).map(str).filter((v): v is string => !!v));
  const unpaired = new Set(arr(r?.unpaired_vins).map(str).filter((v): v is string => !!v));
  const info = obj(r?.vehicle_info);
  return vins.map((vin) => {
    const i = obj(info?.[vin]);
    return {
      vin, paired: paired.has(vin) ? true : unpaired.has(vin) ? false : null,
      protocolRequired: bool(i?.vehicle_command_protocol_required), firmware: str(i?.firmware_version),
    };
  });
}
