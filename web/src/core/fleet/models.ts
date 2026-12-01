// Port of API/FleetAPIModels.swift: raw Fleet API payloads and their normalization to the metric
// VehicleSnapshot everything downstream uses. Every field is optional: Tesla omits fields freely
// depending on firmware, model and the car's state.

import { closedDoors, type ChargingState, type OnlineState, type ShiftState, type VehicleModel, type VehicleSnapshot } from "../models.js";

export const KM_PER_MILE = 1.609344;

export interface VehicleSummary {
  id?: number | null;
  vehicle_id?: number | null;
  vin: string;
  display_name?: string | null;
  state?: string | null;
  option_codes?: string | null;
}

export interface RawVehicleData {
  vin: string;
  display_name?: string | null;
  state?: string | null;
  option_codes?: string | null;
  charge_state?: {
    battery_level?: number; usable_battery_level?: number; battery_range?: number; ideal_battery_range?: number; est_battery_range?: number;
    charging_state?: string; charge_limit_soc?: number; charge_energy_added?: number; charger_power?: number; charger_voltage?: number;
    charger_actual_current?: number; charger_phases?: number | null; fast_charger_present?: boolean; fast_charger_type?: string;
    minutes_to_full_charge?: number; charge_port_door_open?: boolean; timestamp?: number;
  } | null;
  climate_state?: { inside_temp?: number; outside_temp?: number; is_climate_on?: boolean; is_preconditioning?: boolean; climate_keeper_mode?: string } | null;
  drive_state?: { shift_state?: string | null; speed?: number | null; power?: number; latitude?: number; longitude?: number; heading?: number; timestamp?: number } | null;
  vehicle_state?: {
    odometer?: number; locked?: boolean; sentry_mode?: boolean; is_user_present?: boolean;
    df?: number; dr?: number; pf?: number; pr?: number; ft?: number; rt?: number;
    fd_window?: number; fp_window?: number; rd_window?: number; rp_window?: number;
    tpms_pressure_fl?: number; tpms_pressure_fr?: number; tpms_pressure_rl?: number; tpms_pressure_rr?: number;
    car_version?: string; software_update?: { status?: string; download_perc?: number; version?: string } | null; timestamp?: number;
  } | null;
  vehicle_config?: { car_type?: string; trim_badging?: string; exterior_color?: string; wheel_type?: string } | null;
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  token_type?: string;
}

const SHIFT = new Set(["P", "D", "R", "N"]);
const CHARGING = new Set(["Disconnected", "NoPower", "Starting", "Charging", "Complete", "Stopped"]);
const MODELS = new Set(["models", "model3", "modelx", "modely", "cybertruck"]);

export function onlineState(s: string | null | undefined): OnlineState | null {
  return s === "online" || s === "asleep" || s === "offline" ? s : null;
}

/** The 4th VIN character encodes the model line. */
export function modelFromVIN(vin: string): VehicleModel {
  switch (vin.toUpperCase()[3]) {
    case "S": return "models";
    case "3": return "model3";
    case "X": return "modelx";
    case "Y": return "modely";
    case "C": return "cybertruck";
    default: return "unknown";
  }
}

// VIN position 10 is the model year. The letters skip I, O, Q, U and Z (and 0 is never used), so
// the year is a lookup, not character arithmetic: A = 2010 … R = 2024, S = 2025, T = 2026.
const YEAR_LETTERS = "ABCDEFGHJKLMNPRSTVWXY";

/** The model year from the 10th VIN character, or null when it isn't a 2010–2030 code. */
export function modelYearFromVIN(vin: string): number | null {
  if (vin.length !== 17) return null;
  const i = YEAR_LETTERS.indexOf(vin.toUpperCase()[9]);
  return i < 0 ? null : 2010 + i;
}

const mul =(v: number | null | undefined, k: number) => (v == null ? null : v * k);

/** Normalizes a Fleet API payload (imperial units) to a metric snapshot. */
export function snapshotFromVehicleData(v: RawVehicleData, receivedAt: number): VehicleSnapshot {
  const stamps = [v.drive_state?.timestamp, v.charge_state?.timestamp, v.vehicle_state?.timestamp].filter((t): t is number => t != null);
  const s: VehicleSnapshot = {
    vin: v.vin, timestamp: stamps.length ? Math.max(...stamps) : receivedAt,
    onlineState: onlineState(v.state) ?? "online", doorsOpen: closedDoors(),
  };
  const d = v.drive_state;
  if (d) {
    s.shiftState = d.shift_state && SHIFT.has(d.shift_state) ? (d.shift_state as ShiftState) : null;
    // Tesla leaves speed out when it has none to give. Only Park says the car is standing still;
    // with no gear reported the speed stays unknown, or a car on the move would read as parked.
    s.speedKmh = d.speed != null ? d.speed * KM_PER_MILE : s.shiftState === "P" ? 0 : null;
    s.powerKw = d.power ?? null;
    s.latitude = d.latitude ?? null;
    s.longitude = d.longitude ?? null;
    s.heading = d.heading ?? null;
  }
  const c = v.charge_state;
  if (c) {
    s.batteryLevel = c.battery_level ?? null;
    s.usableBatteryLevel = c.usable_battery_level ?? null;
    s.ratedRangeKm = mul(c.battery_range, KM_PER_MILE);
    s.idealRangeKm = mul(c.ideal_battery_range, KM_PER_MILE);
    s.estimatedRangeKm = mul(c.est_battery_range, KM_PER_MILE);
    s.chargingState = c.charging_state && CHARGING.has(c.charging_state) ? (c.charging_state as ChargingState) : null;
    s.chargeLimitSoc = c.charge_limit_soc ?? null;
    s.chargeEnergyAddedKwh = c.charge_energy_added ?? null;
    s.chargerPowerKw = c.charger_power ?? null;
    // Unplugged cars still report a couple of volts of noise; only a connected charger has a reading.
    const plugged = s.chargingState != null && s.chargingState !== "Disconnected";
    s.chargerVoltage = plugged ? c.charger_voltage ?? null : null;
    s.chargerActualCurrent = plugged ? c.charger_actual_current ?? null : null;
    s.chargerPhases = c.charger_phases ?? null;
    s.fastChargerPresent = c.fast_charger_present ?? null;
    // "<invalid>" is how Tesla says there's no fast charger.
    s.fastChargerType = c.fast_charger_type && !/^<.*>$/.test(c.fast_charger_type) ? c.fast_charger_type : null;
    s.minutesToFullCharge = c.minutes_to_full_charge ?? null;
    s.chargePortDoorOpen = c.charge_port_door_open ?? null;
  }
  const cl = v.climate_state;
  if (cl) {
    s.insideTempC = cl.inside_temp ?? null;
    s.outsideTempC = cl.outside_temp ?? null;
    s.isClimateOn = cl.is_climate_on ?? null;
    s.isPreconditioning = cl.is_preconditioning ?? null;
    s.climateKeeperMode = cl.climate_keeper_mode ?? null;
  }
  const vs = v.vehicle_state;
  if (vs) {
    const open = (x: number | undefined) => (x ?? 0) > 0;
    s.odometerKm = mul(vs.odometer, KM_PER_MILE);
    s.locked = vs.locked ?? null;
    s.sentryMode = vs.sentry_mode ?? null;
    s.isUserPresent = vs.is_user_present ?? null;
    s.doorsOpen = { driverFront: open(vs.df), passengerFront: open(vs.pf), driverRear: open(vs.dr), passengerRear: open(vs.pr), frontTrunk: open(vs.ft), rearTrunk: open(vs.rt) };
    const windows = [vs.fd_window, vs.fp_window, vs.rd_window, vs.rp_window].filter((w): w is number => w != null);
    s.windowsOpen = windows.length ? windows.some((w) => w > 0) : null;
    s.tirePressureBar = { frontLeft: vs.tpms_pressure_fl ?? null, frontRight: vs.tpms_pressure_fr ?? null, rearLeft: vs.tpms_pressure_rl ?? null, rearRight: vs.tpms_pressure_rr ?? null };
    s.softwareVersion = vs.car_version ?? null;
    s.softwareUpdateStatus = vs.software_update?.status ? vs.software_update.status : null;
    s.softwareUpdateDownloadPercent = vs.software_update?.download_perc ?? null;
  }
  const carType = (v.vehicle_config?.car_type ?? "").toLowerCase();
  s.config = {
    model: MODELS.has(carType) ? (carType as VehicleModel) : modelFromVIN(v.vin),
    trimBadging: v.vehicle_config?.trim_badging ?? null, exteriorColor: v.vehicle_config?.exterior_color ?? null,
    wheelType: v.vehicle_config?.wheel_type ?? null,
    optionCodes: (v.option_codes ?? "").split(",").filter(Boolean),
  };
  return s;
}
