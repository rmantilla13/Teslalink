// Database rows ↔ core models. Shared by the site (reading with the user's session) and the
// server (the poller's Postgres store), so both agree on the mapping. Rows are snake_case with
// ISO timestamps; models are camelCase with epoch milliseconds.

import type {
  ChargeSample, ChargeSession, Drive, Geofence, Position, PositionSource, StateKind, StateRecord, Tariff, Vehicle, VehicleConfig, VehicleSnapshot,
} from "../core/models.js";

const ms = (iso: string | null | undefined): number | null => (iso == null ? null : Date.parse(iso));
const iso = (t: number | null | undefined): string | null => (t == null ? null : new Date(t).toISOString());

export interface VehicleRow {
  id: number;
  user_id: string;
  vin: string;
  display_name: string;
  config: VehicleConfig | null;
  efficiency_kwh_per_km: number | null;
  latest_state: string | null;
  latest_snapshot: VehicleSnapshot | null;
  last_seen_at: string | null;
  sleep_blocker: string | null;
  poll_error: string | null;
  polling_enabled: boolean;
  next_poll_at: string | null;
  created_at: string;
  latest_place: { lat: number; lon: number; address: string; at: number } | null;
  account_id: string | null;
}

export const vehicleFromRow = (r: VehicleRow): Vehicle => ({
  vin: r.vin, displayName: r.display_name, config: r.config, efficiencyKwhPerKm: r.efficiency_kwh_per_km,
});

export interface DriveRow {
  id: number; user_id: string; vehicle_id: number;
  start_date: string; end_date: string | null;
  start_latitude: number | null; start_longitude: number | null; end_latitude: number | null; end_longitude: number | null;
  start_address: string | null; end_address: string | null; start_geofence_id: number | null; end_geofence_id: number | null;
  distance_km: number | null; duration_min: number | null; start_odometer_km: number | null; end_odometer_km: number | null;
  start_battery_level: number | null; end_battery_level: number | null; start_rated_range_km: number | null; end_rated_range_km: number | null;
  speed_max_kmh: number | null; power_max_kw: number | null; power_min_kw: number | null; ascent_m: number | null; descent_m: number | null;
  outside_temp_avg_c: number | null; inside_temp_avg_c: number | null; energy_used_kwh: number | null; is_inferred: boolean;
  route_preview: { lat: number; lon: number }[] | null;
  // From 20261201120000_drive_tracking.sql. Optional: a database without that migration has no
  // such columns, and older rows read as false (the columns default to false).
  start_estimated?: boolean | null; energy_estimated?: boolean | null;
}

export const driveFromRow = (r: DriveRow, vin: string): Drive => ({
  id: r.id, vin, startDate: ms(r.start_date)!, endDate: ms(r.end_date),
  startLatitude: r.start_latitude, startLongitude: r.start_longitude, endLatitude: r.end_latitude, endLongitude: r.end_longitude,
  startAddress: r.start_address, endAddress: r.end_address, startGeofenceID: r.start_geofence_id, endGeofenceID: r.end_geofence_id,
  distanceKm: r.distance_km, durationMin: r.duration_min, startOdometerKm: r.start_odometer_km, endOdometerKm: r.end_odometer_km,
  startBatteryLevel: r.start_battery_level, endBatteryLevel: r.end_battery_level, startRatedRangeKm: r.start_rated_range_km, endRatedRangeKm: r.end_rated_range_km,
  speedMaxKmh: r.speed_max_kmh, powerMaxKw: r.power_max_kw, powerMinKw: r.power_min_kw, ascentM: r.ascent_m, descentM: r.descent_m,
  outsideTempAvgC: r.outside_temp_avg_c, insideTempAvgC: r.inside_temp_avg_c, energyUsedKwh: r.energy_used_kwh, isInferred: r.is_inferred,
  startEstimated: r.start_estimated ?? false, energyEstimated: r.energy_estimated ?? false,
  routePreview: r.route_preview,
});

// The *ToRow converters never carry the id: the tables' ids are GENERATED ALWAYS identity
// columns, which Postgres refuses to write even with the same value (an update sends the id only
// in its filter). Writing it made every running-total update and every finish of a drive or
// charge fail on the server.
export const driveToRow = (d: Drive, userId: string, vehicleId: number): Omit<DriveRow, "id"> => ({
  user_id: userId, vehicle_id: vehicleId, start_date: iso(d.startDate)!, end_date: iso(d.endDate),
  start_latitude: d.startLatitude ?? null, start_longitude: d.startLongitude ?? null, end_latitude: d.endLatitude ?? null, end_longitude: d.endLongitude ?? null,
  start_address: d.startAddress ?? null, end_address: d.endAddress ?? null, start_geofence_id: d.startGeofenceID ?? null, end_geofence_id: d.endGeofenceID ?? null,
  distance_km: d.distanceKm ?? null, duration_min: d.durationMin ?? null, start_odometer_km: d.startOdometerKm ?? null, end_odometer_km: d.endOdometerKm ?? null,
  start_battery_level: d.startBatteryLevel ?? null, end_battery_level: d.endBatteryLevel ?? null, start_rated_range_km: d.startRatedRangeKm ?? null, end_rated_range_km: d.endRatedRangeKm ?? null,
  speed_max_kmh: d.speedMaxKmh ?? null, power_max_kw: d.powerMaxKw ?? null, power_min_kw: d.powerMinKw ?? null, ascent_m: d.ascentM ?? null, descent_m: d.descentM ?? null,
  outside_temp_avg_c: d.outsideTempAvgC ?? null, inside_temp_avg_c: d.insideTempAvgC ?? null, energy_used_kwh: d.energyUsedKwh ?? null, is_inferred: d.isInferred,
  start_estimated: d.startEstimated ?? false, energy_estimated: d.energyEstimated ?? false,
  route_preview: d.routePreview ?? null,
});

export interface PositionRow {
  id: number; user_id: string; vehicle_id: number; drive_id: number | null; ts: string;
  latitude: number; longitude: number; elevation_m: number | null; speed_kmh: number | null; power_kw: number | null;
  odometer_km: number | null; battery_level: number | null; rated_range_km: number | null; outside_temp_c: number | null; inside_temp_c: number | null;
  source: PositionSource;
}

export const positionFromRow = (r: PositionRow, vin: string): Position => ({
  id: r.id, vin, driveID: r.drive_id, timestamp: ms(r.ts)!, latitude: r.latitude, longitude: r.longitude,
  elevationM: r.elevation_m, speedKmh: r.speed_kmh, powerKw: r.power_kw, odometerKm: r.odometer_km, batteryLevel: r.battery_level,
  ratedRangeKm: r.rated_range_km, outsideTempC: r.outside_temp_c, insideTempC: r.inside_temp_c, source: r.source,
});

export const positionToRow = (p: Position, userId: string, vehicleId: number): Omit<PositionRow, "id"> => ({
  user_id: userId, vehicle_id: vehicleId, drive_id: p.driveID ?? null, ts: iso(p.timestamp)!,
  latitude: p.latitude, longitude: p.longitude, elevation_m: p.elevationM ?? null, speed_kmh: p.speedKmh ?? null, power_kw: p.powerKw ?? null,
  odometer_km: p.odometerKm ?? null, battery_level: p.batteryLevel ?? null, rated_range_km: p.ratedRangeKm ?? null,
  outside_temp_c: p.outsideTempC ?? null, inside_temp_c: p.insideTempC ?? null, source: p.source,
});

export interface ChargeRow {
  id: number; user_id: string; vehicle_id: number; start_date: string; end_date: string | null;
  latitude: number | null; longitude: number | null; address: string | null; geofence_id: number | null;
  start_battery_level: number | null; end_battery_level: number | null; start_rated_range_km: number | null; end_rated_range_km: number | null;
  start_ideal_range_km: number | null; end_ideal_range_km: number | null; energy_added_kwh: number | null; energy_used_kwh: number | null;
  power_max_kw: number | null; duration_min: number | null; outside_temp_avg_c: number | null; fast_charger_type: string | null;
  cost: number | null; sample_count: number;
}

export const chargeFromRow = (r: ChargeRow, vin: string): ChargeSession => ({
  id: r.id, vin, startDate: ms(r.start_date)!, endDate: ms(r.end_date), latitude: r.latitude, longitude: r.longitude,
  address: r.address, geofenceID: r.geofence_id, startBatteryLevel: r.start_battery_level, endBatteryLevel: r.end_battery_level,
  startRatedRangeKm: r.start_rated_range_km, endRatedRangeKm: r.end_rated_range_km, startIdealRangeKm: r.start_ideal_range_km,
  endIdealRangeKm: r.end_ideal_range_km, energyAddedKwh: r.energy_added_kwh, energyUsedKwh: r.energy_used_kwh, powerMaxKw: r.power_max_kw,
  durationMin: r.duration_min, outsideTempAvgC: r.outside_temp_avg_c, fastChargerType: r.fast_charger_type, cost: r.cost, sampleCount: r.sample_count,
});

export const chargeToRow = (c: ChargeSession, userId: string, vehicleId: number): Omit<ChargeRow, "id"> => ({
  user_id: userId, vehicle_id: vehicleId, start_date: iso(c.startDate)!, end_date: iso(c.endDate),
  latitude: c.latitude ?? null, longitude: c.longitude ?? null, address: c.address ?? null, geofence_id: c.geofenceID ?? null,
  start_battery_level: c.startBatteryLevel ?? null, end_battery_level: c.endBatteryLevel ?? null,
  start_rated_range_km: c.startRatedRangeKm ?? null, end_rated_range_km: c.endRatedRangeKm ?? null,
  start_ideal_range_km: c.startIdealRangeKm ?? null, end_ideal_range_km: c.endIdealRangeKm ?? null,
  energy_added_kwh: c.energyAddedKwh ?? null, energy_used_kwh: c.energyUsedKwh ?? null, power_max_kw: c.powerMaxKw ?? null,
  duration_min: c.durationMin ?? null, outside_temp_avg_c: c.outsideTempAvgC ?? null, fast_charger_type: c.fastChargerType ?? null,
  cost: c.cost ?? null, sample_count: c.sampleCount,
});

export interface ChargeSampleRow {
  id: number; user_id: string; charge_id: number; ts: string; battery_level: number | null; usable_battery_level: number | null;
  rated_range_km: number | null; ideal_range_km: number | null; charge_energy_added_kwh: number | null; charger_power_kw: number | null;
  charger_voltage: number | null; charger_actual_current: number | null; charger_phases: number | null; outside_temp_c: number | null; fast_charger_type: string | null;
}

export const sampleFromRow = (r: ChargeSampleRow): ChargeSample => ({
  id: r.id, sessionID: r.charge_id, timestamp: ms(r.ts)!, batteryLevel: r.battery_level, usableBatteryLevel: r.usable_battery_level,
  ratedRangeKm: r.rated_range_km, idealRangeKm: r.ideal_range_km, chargeEnergyAddedKwh: r.charge_energy_added_kwh, chargerPowerKw: r.charger_power_kw,
  chargerVoltage: r.charger_voltage, chargerActualCurrent: r.charger_actual_current, chargerPhases: r.charger_phases, outsideTempC: r.outside_temp_c,
  fastChargerType: r.fast_charger_type,
});

export const sampleToRow = (s: ChargeSample, userId: string): Omit<ChargeSampleRow, "id"> => ({
  user_id: userId, charge_id: s.sessionID, ts: iso(s.timestamp)!, battery_level: s.batteryLevel ?? null, usable_battery_level: s.usableBatteryLevel ?? null,
  rated_range_km: s.ratedRangeKm ?? null, ideal_range_km: s.idealRangeKm ?? null, charge_energy_added_kwh: s.chargeEnergyAddedKwh ?? null,
  charger_power_kw: s.chargerPowerKw ?? null, charger_voltage: s.chargerVoltage ?? null, charger_actual_current: s.chargerActualCurrent ?? null,
  charger_phases: s.chargerPhases ?? null, outside_temp_c: s.outsideTempC ?? null, fast_charger_type: s.fastChargerType ?? null,
});

export interface StateRow { id: number; user_id: string; vehicle_id: number; kind: StateKind; start_date: string; end_date: string | null }
export const stateFromRow = (r: StateRow, vin: string): StateRecord => ({ id: r.id, vin, kind: r.kind, startDate: ms(r.start_date)!, endDate: ms(r.end_date) });

export interface GeofenceRow { id: number; user_id: string; name: string; latitude: number; longitude: number; radius_m: number; tariff: Tariff | null }
export const geofenceFromRow = (r: GeofenceRow): Geofence => ({ id: r.id, name: r.name, latitude: r.latitude, longitude: r.longitude, radiusM: r.radius_m, tariff: r.tariff });
export const geofenceToRow = (g: Geofence, userId: string): Omit<GeofenceRow, "id"> => ({
  user_id: userId, name: g.name, latitude: g.latitude, longitude: g.longitude, radius_m: g.radiusM, tariff: g.tariff ?? null,
});
