import type { Geofence, RecordID } from "../core/models";

/** A place's name: the geofence the user named, else the street part of the address. */
export function placeName(geofenceID: RecordID | null | undefined, address: string | null | undefined, fences: Map<RecordID, Geofence>): string {
  const fence = geofenceID != null ? fences.get(geofenceID) : undefined;
  if (fence) return fence.name;
  if (address) return address.split(",").slice(0, 2).join(",").trim();
  return "Unknown place";
}

export const fenceMap = (fences: Geofence[]): Map<RecordID, Geofence> =>
  new Map(fences.filter((f) => f.id != null).map((f) => [f.id as RecordID, f]));
