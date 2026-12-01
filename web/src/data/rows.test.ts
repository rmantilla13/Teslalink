import { describe, expect, it } from "vitest";
import { chargeToRow, driveFromRow, driveToRow, geofenceToRow, type DriveRow } from "./rows";

const VIN = "5YJ3E1EA0TEST0001";

/** A drives row as the database returns it, before 20261201120000_drive_tracking.sql. */
const legacyDrive = (): DriveRow => ({
  id: 7, user_id: "u", vehicle_id: 1, start_date: "2026-11-30T19:05:41Z", end_date: "2026-11-30T19:21:41Z",
  start_latitude: null, start_longitude: null, end_latitude: null, end_longitude: null,
  start_address: null, end_address: null, start_geofence_id: null, end_geofence_id: null,
  distance_km: 6.5, duration_min: null, start_odometer_km: 1000, end_odometer_km: 1006.5,
  start_battery_level: 80, end_battery_level: 78, start_rated_range_km: 350, end_rated_range_km: 343,
  speed_max_kmh: null, power_max_kw: null, power_min_kw: null, ascent_m: null, descent_m: null,
  outside_temp_avg_c: null, inside_temp_avg_c: null, energy_used_kwh: null, is_inferred: true, route_preview: null,
});

describe("row converters", () => {
  it("never write the id, which Postgres refuses on identity columns", () => {
    // Before this, every update of a running drive or charge failed on the server.
    expect(driveToRow({ id: 2, vin: "V", startDate: 1, isInferred: false }, "u", 1)).not.toHaveProperty("id");
    expect(chargeToRow({ id: 3, vin: "V", startDate: 1, sampleCount: 0 }, "u", 1)).not.toHaveProperty("id");
    expect(geofenceToRow({ id: 4, name: "Home", latitude: 1, longitude: 2, radiusM: 50 }, "u")).not.toHaveProperty("id");
  });

  it("read a drive without the estimate columns as nothing estimated", () => {
    // The site reads rows written before the migration (and databases without it).
    const d = driveFromRow(legacyDrive(), VIN);
    expect(d.startEstimated).toBe(false);
    expect(d.energyEstimated).toBe(false);
    expect(d.durationMin).toBeNull();
  });

  it("carry the estimate flags both ways", () => {
    const d = driveFromRow({ ...legacyDrive(), is_inferred: false, start_estimated: true, energy_estimated: true }, VIN);
    expect(d.startEstimated).toBe(true);
    expect(d.energyEstimated).toBe(true);
    const row = driveToRow(d, "u", 1);
    expect(row.start_estimated).toBe(true);
    expect(row.energy_estimated).toBe(true);
    expect(driveToRow({ vin: VIN, startDate: 1, isInferred: false }, "u", 1)).toMatchObject({ start_estimated: false, energy_estimated: false });
  });
});
