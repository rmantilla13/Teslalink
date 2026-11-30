import { describe, expect, it } from "vitest";
import { chargingSitesFrom, keyStatusFrom, releaseNotesFrom } from "./extras";

describe("Fleet API extras", () => {
  it("reads nearby charging sites, nearest first, Superchargers before destination chargers", () => {
    const sites = chargingSitesFrom({
      congestion_sync_time_utc_secs: 1, timestamp: 2,
      superchargers: [
        { name: "Far, CA", type: "supercharger", distance_miles: 9.5, available_stalls: 2, total_stalls: 12, site_closed: false, location: { lat: 37.1, long: -122.1 } },
        { name: "Near, CA", type: "supercharger", distance_miles: 1.25, available_stalls: 0, total_stalls: 8, site_closed: false, location: { lat: 37.2, long: -122.2 } },
        { type: "supercharger", distance_miles: 3 }, // no name: left out
      ],
      destination_charging: [{ name: "Hotel", type: "destination", distance_miles: 0.5, location: { lat: 37.3, long: -122.3 } }],
    })!;
    expect(sites.map((s) => s.name)).toEqual(["Near, CA", "Far, CA", "Hotel"]);
    expect(sites[0]).toMatchObject({ kind: "supercharger", availableStalls: 0, totalStalls: 8, closed: false, lat: 37.2, lon: -122.2 });
    expect(sites[0].distanceKm).toBeCloseTo(2.0117, 3);
    expect(sites[2]).toMatchObject({ kind: "destination", availableStalls: null, totalStalls: null });
    expect(chargingSitesFrom({ superchargers: [], destination_charging: [] })).toEqual([]); // genuinely none
    expect(chargingSitesFrom(null)).toBeNull(); // not the answer TeslaLink expects
    expect(chargingSitesFrom({ superchargers: "nope" })).toBeNull();
  });

  it("reads release notes and skips entries without a title", () => {
    const notes = releaseNotesFrom({ release_notes: [
      { title: "Navigation", subtitle: "Improved routing", description: "Routes now…", customer_version: "2026.44.1", icon: "nav" },
      { description: "untitled" },
    ] });
    expect(notes).toEqual([{ title: "Navigation", subtitle: "Improved routing", description: "Routes now…", version: "2026.44.1" }]);
    expect(releaseNotesFrom({ release_notes: [] })).toEqual([]);
    expect(releaseNotesFrom({})).toBeNull();
  });

  it("says per car whether TeslaLink's key is on it", () => {
    const status = keyStatusFrom({
      key_paired_vins: ["VIN_A"], unpaired_vins: ["VIN_B"],
      vehicle_info: { VIN_A: { vehicle_command_protocol_required: true, firmware_version: "2026.44.1" } },
    }, ["VIN_A", "VIN_B", "VIN_C"]);
    expect(status).toEqual([
      { vin: "VIN_A", paired: true, protocolRequired: true, firmware: "2026.44.1" },
      { vin: "VIN_B", paired: false, protocolRequired: null, firmware: null },
      { vin: "VIN_C", paired: null, protocolRequired: null, firmware: null },
    ]);
    expect(keyStatusFrom({ something_else: true }, ["VIN_A"])).toBeNull();
  });
});
