// TeslaLink's data model, ported from the Swift core (Packages/TeslaLinkCore/Sources/TeslaLinkCore/
// Domain). Everything is metric (km, kWh, kW, °C, bar); the UI converts for display. Times are
// epoch milliseconds so records stay plain JSON between the poller, the database and the browser.

export type RecordID = number;
/** Epoch milliseconds. */
export type Millis = number;

// MARK: Snapshot (one normalized vehicle_data response)

/** Connectivity as reported by the non-waking vehicle endpoint. */
export type OnlineState = "online" | "asleep" | "offline";

/** "P" park, "D" drive, "R" reverse, "N" neutral. Anything but park means moving or about to. */
export type ShiftState = "P" | "D" | "R" | "N";
export const shiftIsMoving = (s: ShiftState | null | undefined): boolean => s != null && s !== "P";

export type ChargingState = "Disconnected" | "NoPower" | "Starting" | "Charging" | "Complete" | "Stopped";
export const chargingIsActive = (s: ChargingState | null | undefined): boolean => s === "Starting" || s === "Charging";

/** Where a data point came from. The server only has the vehicle; the iPhone app adds phone GPS. */
export type PositionSource = "vehicle" | "phone" | "inferred";

export interface DoorState {
  driverFront: boolean;
  passengerFront: boolean;
  driverRear: boolean;
  passengerRear: boolean;
  frontTrunk: boolean;
  rearTrunk: boolean;
}
export const closedDoors = (): DoorState => ({
  driverFront: false, passengerFront: false, driverRear: false, passengerRear: false, frontTrunk: false, rearTrunk: false,
});
export const anyDoorOpen = (d: DoorState): boolean => d.driverFront || d.passengerFront || d.driverRear || d.passengerRear;
export const anyTrunkOpen = (d: DoorState): boolean => d.frontTrunk || d.rearTrunk;

export interface TirePressures {
  frontLeft?: number | null;
  frontRight?: number | null;
  rearLeft?: number | null;
  rearRight?: number | null;
}

export type VehicleModel = "models" | "model3" | "modelx" | "modely" | "cybertruck" | "unknown";
export const vehicleModelName: Record<VehicleModel, string> = {
  models: "Model S", model3: "Model 3", modelx: "Model X", modely: "Model Y", cybertruck: "Cybertruck", unknown: "Tesla",
};

export interface VehicleConfig {
  model: VehicleModel;
  trimBadging?: string | null;
  exteriorColor?: string | null;
  wheelType?: string | null;
  optionCodes: string[];
}

/** A normalized, metric view of one vehicle_data response. Everything downstream (state machine,
 *  summarizers, analytics) works on this, never on raw API JSON, so the source can be swapped
 *  (Fleet API polling now, Fleet Telemetry later, a simulated car in the tests). */
export interface VehicleSnapshot {
  vin: string;
  timestamp: Millis;
  onlineState: OnlineState;

  // Drive
  shiftState?: ShiftState | null;
  speedKmh?: number | null;
  powerKw?: number | null;
  odometerKm?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  heading?: number | null;
  elevationM?: number | null;

  // Battery / charge
  batteryLevel?: number | null;
  usableBatteryLevel?: number | null;
  ratedRangeKm?: number | null;
  idealRangeKm?: number | null;
  estimatedRangeKm?: number | null;
  chargingState?: ChargingState | null;
  chargeLimitSoc?: number | null;
  chargeEnergyAddedKwh?: number | null;
  chargerPowerKw?: number | null;
  chargerVoltage?: number | null;
  chargerActualCurrent?: number | null;
  chargerPhases?: number | null;
  fastChargerPresent?: boolean | null;
  fastChargerType?: string | null;
  minutesToFullCharge?: number | null;
  chargePortDoorOpen?: boolean | null;

  // Climate
  outsideTempC?: number | null;
  insideTempC?: number | null;
  isClimateOn?: boolean | null;
  isPreconditioning?: boolean | null;
  climateKeeperMode?: string | null;

  // Body / security
  locked?: boolean | null;
  sentryMode?: boolean | null;
  isUserPresent?: boolean | null;
  doorsOpen: DoorState;
  windowsOpen?: boolean | null;
  tirePressureBar?: TirePressures | null;
  softwareVersion?: string | null;
  softwareUpdateStatus?: string | null;
  softwareUpdateDownloadPercent?: number | null;

  // Config (for the car render)
  config?: VehicleConfig | null;
}

export const hasPosition = (s: VehicleSnapshot): boolean => s.latitude != null && s.longitude != null;

/** In gear (D, R, N), or rolling while the car reports no gear at all. Tesla sometimes sends no
 *  shift state; a speed above zero still means the car is driving. */
export const snapshotIsMoving = (s: VehicleSnapshot): boolean =>
  shiftIsMoving(s.shiftState) || (s.shiftState == null && (s.speedKmh ?? 0) > 0);

// MARK: Logged records

export interface Vehicle {
  vin: string;
  displayName: string;
  config?: VehicleConfig | null;
  /** Derived kWh per rated km (EfficiencyEstimator). null until enough charges are logged. */
  efficiencyKwhPerKm?: number | null;
}

export interface Position {
  id?: RecordID | null;
  vin: string;
  driveID?: RecordID | null;
  timestamp: Millis;
  latitude: number;
  longitude: number;
  elevationM?: number | null;
  speedKmh?: number | null;
  powerKw?: number | null;
  odometerKm?: number | null;
  batteryLevel?: number | null;
  ratedRangeKm?: number | null;
  outsideTempC?: number | null;
  insideTempC?: number | null;
  source: PositionSource;
}

export interface ChargeSample {
  id?: RecordID | null;
  sessionID: RecordID;
  timestamp: Millis;
  batteryLevel?: number | null;
  usableBatteryLevel?: number | null;
  ratedRangeKm?: number | null;
  idealRangeKm?: number | null;
  chargeEnergyAddedKwh?: number | null;
  chargerPowerKw?: number | null;
  chargerVoltage?: number | null;
  chargerActualCurrent?: number | null;
  chargerPhases?: number | null;
  outsideTempC?: number | null;
  fastChargerType?: string | null;
}

export interface RoutePoint {
  lat: number;
  lon: number;
}

export interface Drive {
  id?: RecordID | null;
  vin: string;
  startDate: Millis;
  endDate?: Millis | null;
  startLatitude?: number | null;
  startLongitude?: number | null;
  endLatitude?: number | null;
  endLongitude?: number | null;
  startAddress?: string | null;
  endAddress?: string | null;
  startGeofenceID?: RecordID | null;
  endGeofenceID?: RecordID | null;
  distanceKm?: number | null;
  durationMin?: number | null;
  startOdometerKm?: number | null;
  endOdometerKm?: number | null;
  startBatteryLevel?: number | null;
  endBatteryLevel?: number | null;
  startRatedRangeKm?: number | null;
  endRatedRangeKm?: number | null;
  speedMaxKmh?: number | null;
  powerMaxKw?: number | null;
  powerMinKw?: number | null;
  /** null when the car reported no elevation (the Fleet API never does; phone GPS can). */
  ascentM?: number | null;
  descentM?: number | null;
  outsideTempAvgC?: number | null;
  insideTempAvgC?: number | null;
  /** Rated range lost × the car's consumption per rated km. null when that can't be known. */
  energyUsedKwh?: number | null;
  /** True when reconstructed from sparse snapshots rather than followed live: the car was seen
   *  parked in two places and never moving. Its time is a window, not a duration. */
  isInferred: boolean;
  /** The drive was first seen already moving: its start (time, place, odometer) was filled in
   *  from the last parked reading. */
  startEstimated?: boolean;
  /** Energy used rests on an estimate: a model's typical consumption rather than the car's own,
   *  or a start battery reading extrapolated from the rest of the drive. */
  energyEstimated?: boolean;
  /** A simplified route (at most ~32 points) for list thumbnails. */
  routePreview?: RoutePoint[] | null;
}

export const driveIsOpen = (d: Drive): boolean => d.endDate == null;
/** Below a kilometre, a rated km lost or gained rounds the figure into nonsense. */
export const driveEfficiencyWhPerKm = (d: Drive): number | null =>
  d.energyUsedKwh != null && d.distanceKm != null && d.distanceKm >= 1 ? (d.energyUsedKwh * 1000) / d.distanceKm : null;
/** null for an inferred drive: its time is the window it happened in, not how long it took. */
export const driveAverageSpeedKmh = (d: Drive): number | null =>
  !d.isInferred && d.distanceKm != null && d.durationMin != null && d.durationMin > 0 ? d.distanceKm / (d.durationMin / 60) : null;

export interface ChargeSession {
  id?: RecordID | null;
  vin: string;
  startDate: Millis;
  endDate?: Millis | null;
  latitude?: number | null;
  longitude?: number | null;
  address?: string | null;
  geofenceID?: RecordID | null;
  startBatteryLevel?: number | null;
  endBatteryLevel?: number | null;
  startRatedRangeKm?: number | null;
  endRatedRangeKm?: number | null;
  startIdealRangeKm?: number | null;
  endIdealRangeKm?: number | null;
  energyAddedKwh?: number | null;
  /** Energy drawn from the wall (includes losses). Only reliable with dense sampling. */
  energyUsedKwh?: number | null;
  powerMaxKw?: number | null;
  durationMin?: number | null;
  outsideTempAvgC?: number | null;
  fastChargerType?: string | null;
  cost?: number | null;
  sampleCount: number;
}

export const chargeIsOpen = (c: ChargeSession): boolean => c.endDate == null;
export const chargeIsDCFast = (c: ChargeSession): boolean => c.fastChargerType != null;
export const chargingEfficiency = (c: ChargeSession): number | null => {
  if (c.energyAddedKwh == null || c.energyUsedKwh == null || c.energyUsedKwh <= 0) return null;
  const e = c.energyAddedKwh / c.energyUsedKwh;
  return e > 0 && e <= 1.05 ? Math.min(e, 1) : null;
};

/** A stretch of time in one high-level state, like TeslaMate's states table. */
export type StateKind = "online" | "asleep" | "offline" | "driving" | "charging" | "updating" | "suspended";
export interface StateRecord {
  id?: RecordID | null;
  vin: string;
  kind: StateKind;
  startDate: Millis;
  endDate?: Millis | null;
}

export interface SoftwareUpdate {
  id?: RecordID | null;
  vin: string;
  version: string;
  startDate: Millis;
  endDate?: Millis | null;
}

// MARK: Places and prices

export type TariffBasis =
  /** Billed on energy drawn from the wall (home meter). Falls back to energy added. */
  | "energyUsed"
  /** Billed on energy delivered to the battery (most DC networks). */
  | "energyAdded"
  /** Billed by the minute. */
  | "perMinute";

export interface TariffWindow {
  /** Minutes after local midnight, [start, end). end < start wraps past midnight. */
  startMinute: number;
  endMinute: number;
  pricePerUnit: number;
}

export interface Tariff {
  basis: TariffBasis;
  pricePerUnit: number;
  sessionFee: number;
  /** Optional time-of-use windows that override pricePerUnit. */
  windows: TariffWindow[];
  currencyCode: string;
}

export interface Geofence {
  id?: RecordID | null;
  name: string;
  latitude: number;
  longitude: number;
  radiusM: number;
  tariff?: Tariff | null;
}
