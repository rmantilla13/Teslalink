import type { ChargeSession, Geofence, RecordID } from "../core/models";

/** A place's name: the geofence the user named, else the street part of the address. */
export function placeName(geofenceID: RecordID | null | undefined, address: string | null | undefined, fences: Map<RecordID, Geofence>): string {
  const fence = geofenceID != null ? fences.get(geofenceID) : undefined;
  if (fence) return fence.name;
  if (address) return address.split(",").slice(0, 2).join(",").trim();
  return "Unknown place";
}

export const fenceMap = (fences: Geofence[]): Map<RecordID, Geofence> =>
  new Map(fences.filter((f) => f.id != null).map((f) => [f.id as RecordID, f]));

/** The currency a session was priced in: its place's tariff's. */
export function currencyOf(c: ChargeSession, fences: Map<RecordID, Geofence>): string {
  return (c.geofenceID != null ? fences.get(c.geofenceID)?.tariff?.currencyCode : undefined) ?? "USD";
}

/** The currency for a set of sessions' totals: that of the first one with a cost, else of any
 *  place with prices, else US dollars. */
export function currencyFor(charges: ChargeSession[], fences: Map<RecordID, Geofence>): string {
  const priced = charges.find((c) => c.cost != null && c.geofenceID != null && fences.get(c.geofenceID)?.tariff);
  if (priced) return currencyOf(priced, fences);
  return [...fences.values()].find((f) => f.tariff?.currencyCode)?.tariff?.currencyCode ?? "USD";
}
