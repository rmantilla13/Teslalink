import Foundation

/// A `VehicleSnapshot` in the JSON shape the TypeScript logger writes to `vehicles.latest_snapshot`
/// (web/src/core/models.ts): the same camelCase field names as the Swift model, but `timestamp` in
/// epoch milliseconds. Reading is lenient: missing fields, nulls, unknown enum values (a new
/// charging state, say) and integers written as decimals never fail; only a snapshot without a
/// readable timestamp does. `VehicleSnapshot`'s own Codable (used by the on-device LogStore) is
/// left as it is.
public struct ServerSnapshot: Codable, Sendable, Equatable {
    public var snapshot: VehicleSnapshot

    public init(_ snapshot: VehicleSnapshot) { self.snapshot = snapshot }

    enum Keys: String, CodingKey {
        case vin, timestamp, onlineState
        case shiftState, speedKmh, powerKw, odometerKm, latitude, longitude, heading, elevationM
        case batteryLevel, usableBatteryLevel, ratedRangeKm, idealRangeKm, estimatedRangeKm, chargingState, chargeLimitSoc
        case chargeEnergyAddedKwh, chargerPowerKw, chargerVoltage, chargerActualCurrent, chargerPhases, fastChargerPresent
        case fastChargerType, minutesToFullCharge, chargePortDoorOpen
        case outsideTempC, insideTempC, isClimateOn, isPreconditioning, climateKeeperMode
        case locked, sentryMode, isUserPresent, doorsOpen, windowsOpen, tirePressureBar, softwareVersion
        case softwareUpdateStatus, softwareUpdateDownloadPercent
        case config
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        var s = VehicleSnapshot(
            vin: c.lenientString(.vin) ?? "",
            timestamp: try c.required(c.millisDate(.timestamp), .timestamp),
            onlineState: c.lenientEnum(OnlineState.self, .onlineState) ?? .online)

        s.shiftState = c.lenientEnum(ShiftState.self, .shiftState)
        s.speedKmh = c.lenientDouble(.speedKmh)
        s.powerKw = c.lenientDouble(.powerKw)
        s.odometerKm = c.lenientDouble(.odometerKm)
        s.latitude = c.lenientDouble(.latitude)
        s.longitude = c.lenientDouble(.longitude)
        s.heading = c.lenientDouble(.heading)
        s.elevationM = c.lenientDouble(.elevationM)

        s.batteryLevel = c.lenientInt(.batteryLevel)
        s.usableBatteryLevel = c.lenientInt(.usableBatteryLevel)
        s.ratedRangeKm = c.lenientDouble(.ratedRangeKm)
        s.idealRangeKm = c.lenientDouble(.idealRangeKm)
        s.estimatedRangeKm = c.lenientDouble(.estimatedRangeKm)
        s.chargingState = c.lenientEnum(ChargingState.self, .chargingState)
        s.chargeLimitSoc = c.lenientInt(.chargeLimitSoc)
        s.chargeEnergyAddedKwh = c.lenientDouble(.chargeEnergyAddedKwh)
        s.chargerPowerKw = c.lenientDouble(.chargerPowerKw)
        s.chargerVoltage = c.lenientDouble(.chargerVoltage)
        s.chargerActualCurrent = c.lenientDouble(.chargerActualCurrent)
        s.chargerPhases = c.lenientInt(.chargerPhases)
        s.fastChargerPresent = c.lenientBool(.fastChargerPresent)
        s.fastChargerType = c.lenientString(.fastChargerType)
        s.minutesToFullCharge = c.lenientInt(.minutesToFullCharge)
        s.chargePortDoorOpen = c.lenientBool(.chargePortDoorOpen)

        s.outsideTempC = c.lenientDouble(.outsideTempC)
        s.insideTempC = c.lenientDouble(.insideTempC)
        s.isClimateOn = c.lenientBool(.isClimateOn)
        s.isPreconditioning = c.lenientBool(.isPreconditioning)
        s.climateKeeperMode = c.lenientString(.climateKeeperMode)

        s.locked = c.lenientBool(.locked)
        s.sentryMode = c.lenientBool(.sentryMode)
        s.isUserPresent = c.lenientBool(.isUserPresent)
        s.doorsOpen = c.lenient(ServerDoorState.self, .doorsOpen)?.value ?? DoorState()
        s.windowsOpen = c.lenientBool(.windowsOpen)
        s.tirePressureBar = c.lenient(ServerTirePressures.self, .tirePressureBar)?.value
        s.softwareVersion = c.lenientString(.softwareVersion)
        s.softwareUpdateStatus = c.lenientString(.softwareUpdateStatus)
        s.softwareUpdateDownloadPercent = c.lenientInt(.softwareUpdateDownloadPercent)

        s.config = c.lenient(ServerVehicleConfig.self, .config)?.value
        snapshot = s
    }

    /// Writes the TypeScript shape back (timestamp in epoch milliseconds; nil fields left out).
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        let s = snapshot
        try c.encode(s.vin, forKey: .vin)
        try c.encode(ServerDate.millis(s.timestamp), forKey: .timestamp)
        try c.encode(s.onlineState, forKey: .onlineState)

        try c.encodeIfPresent(s.shiftState, forKey: .shiftState)
        try c.encodeIfPresent(s.speedKmh, forKey: .speedKmh)
        try c.encodeIfPresent(s.powerKw, forKey: .powerKw)
        try c.encodeIfPresent(s.odometerKm, forKey: .odometerKm)
        try c.encodeIfPresent(s.latitude, forKey: .latitude)
        try c.encodeIfPresent(s.longitude, forKey: .longitude)
        try c.encodeIfPresent(s.heading, forKey: .heading)
        try c.encodeIfPresent(s.elevationM, forKey: .elevationM)

        try c.encodeIfPresent(s.batteryLevel, forKey: .batteryLevel)
        try c.encodeIfPresent(s.usableBatteryLevel, forKey: .usableBatteryLevel)
        try c.encodeIfPresent(s.ratedRangeKm, forKey: .ratedRangeKm)
        try c.encodeIfPresent(s.idealRangeKm, forKey: .idealRangeKm)
        try c.encodeIfPresent(s.estimatedRangeKm, forKey: .estimatedRangeKm)
        try c.encodeIfPresent(s.chargingState, forKey: .chargingState)
        try c.encodeIfPresent(s.chargeLimitSoc, forKey: .chargeLimitSoc)
        try c.encodeIfPresent(s.chargeEnergyAddedKwh, forKey: .chargeEnergyAddedKwh)
        try c.encodeIfPresent(s.chargerPowerKw, forKey: .chargerPowerKw)
        try c.encodeIfPresent(s.chargerVoltage, forKey: .chargerVoltage)
        try c.encodeIfPresent(s.chargerActualCurrent, forKey: .chargerActualCurrent)
        try c.encodeIfPresent(s.chargerPhases, forKey: .chargerPhases)
        try c.encodeIfPresent(s.fastChargerPresent, forKey: .fastChargerPresent)
        try c.encodeIfPresent(s.fastChargerType, forKey: .fastChargerType)
        try c.encodeIfPresent(s.minutesToFullCharge, forKey: .minutesToFullCharge)
        try c.encodeIfPresent(s.chargePortDoorOpen, forKey: .chargePortDoorOpen)

        try c.encodeIfPresent(s.outsideTempC, forKey: .outsideTempC)
        try c.encodeIfPresent(s.insideTempC, forKey: .insideTempC)
        try c.encodeIfPresent(s.isClimateOn, forKey: .isClimateOn)
        try c.encodeIfPresent(s.isPreconditioning, forKey: .isPreconditioning)
        try c.encodeIfPresent(s.climateKeeperMode, forKey: .climateKeeperMode)

        try c.encodeIfPresent(s.locked, forKey: .locked)
        try c.encodeIfPresent(s.sentryMode, forKey: .sentryMode)
        try c.encodeIfPresent(s.isUserPresent, forKey: .isUserPresent)
        try c.encode(s.doorsOpen, forKey: .doorsOpen)
        try c.encodeIfPresent(s.windowsOpen, forKey: .windowsOpen)
        try c.encodeIfPresent(s.tirePressureBar, forKey: .tirePressureBar)
        try c.encodeIfPresent(s.softwareVersion, forKey: .softwareVersion)
        try c.encodeIfPresent(s.softwareUpdateStatus, forKey: .softwareUpdateStatus)
        try c.encodeIfPresent(s.softwareUpdateDownloadPercent, forKey: .softwareUpdateDownloadPercent)

        try c.encodeIfPresent(s.config, forKey: .config)
    }
}

extension VehicleSnapshot {
    /// Reads a snapshot in the server's JSON shape (`vehicles.latest_snapshot`).
    public init(serverJSON data: Data) throws {
        self = try JSONDecoder().decode(ServerSnapshot.self, from: data).snapshot
    }

    /// This snapshot in the server's JSON shape.
    public func serverJSON() throws -> Data {
        try ServerRows.makeEncoder().encode(ServerSnapshot(self))
    }
}

// MARK: Lenient nested JSON (decode-only helpers; the domain types encode to the same shape)

/// `doorsOpen`: a missing flag counts as shut.
struct ServerDoorState: Decodable {
    var value: DoorState
    enum Keys: String, CodingKey { case driverFront, passengerFront, driverRear, passengerRear, frontTrunk, rearTrunk }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        value = DoorState(
            driverFront: c.lenientBool(.driverFront) ?? false, passengerFront: c.lenientBool(.passengerFront) ?? false,
            driverRear: c.lenientBool(.driverRear) ?? false, passengerRear: c.lenientBool(.passengerRear) ?? false,
            frontTrunk: c.lenientBool(.frontTrunk) ?? false, rearTrunk: c.lenientBool(.rearTrunk) ?? false)
    }
}

struct ServerTirePressures: Decodable {
    var value: TirePressures
    enum Keys: String, CodingKey { case frontLeft, frontRight, rearLeft, rearRight }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        value = TirePressures(frontLeft: c.lenientDouble(.frontLeft), frontRight: c.lenientDouble(.frontRight),
                              rearLeft: c.lenientDouble(.rearLeft), rearRight: c.lenientDouble(.rearRight))
    }
}

/// `vehicles.config` and `latest_snapshot.config`: an unknown model reads as `.unknown`, missing
/// option codes as none.
struct ServerVehicleConfig: Decodable {
    var value: VehicleConfig
    enum Keys: String, CodingKey { case model, trimBadging, exteriorColor, wheelType, optionCodes }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let codes = c.lenient([ServerJSONValue].self, .optionCodes)?.compactMap(\.stringValue) ?? []
        value = VehicleConfig(model: c.lenientEnum(VehicleModel.self, .model) ?? .unknown,
                              trimBadging: c.lenientString(.trimBadging), exteriorColor: c.lenientString(.exteriorColor),
                              wheelType: c.lenientString(.wheelType), optionCodes: codes)
    }
}

/// `geofences.tariff` (TypeScript `Tariff`). Only a missing price makes it unreadable; an unknown
/// basis reads as `energyUsed`, a window without its numbers is skipped.
struct ServerTariff: Decodable {
    var value: Tariff
    enum Keys: String, CodingKey { case basis, pricePerUnit, sessionFee, windows, currencyCode }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let windows = (c.lenient([ServerJSONValue].self, .windows) ?? []).compactMap { w -> Tariff.Window? in
            guard let start = w["startMinute"]?.doubleValue, let end = w["endMinute"]?.doubleValue,
                  let price = w["pricePerUnit"]?.doubleValue, start.isFinite, end.isFinite, price.isFinite else { return nil }
            return Tariff.Window(startMinute: Int(start.rounded()), endMinute: Int(end.rounded()), pricePerUnit: price)
        }
        value = Tariff(basis: c.lenientEnum(Tariff.Basis.self, .basis) ?? .energyUsed,
                       pricePerUnit: try c.required(c.lenientDouble(.pricePerUnit), .pricePerUnit),
                       sessionFee: c.lenientDouble(.sessionFee) ?? 0,
                       windows: windows,
                       currencyCode: c.lenientString(.currencyCode) ?? "USD")
    }
}

/// `drives.route_preview`: points without both numbers are skipped.
struct ServerRoutePreview: Decodable {
    var value: [RoutePoint]
    init(from decoder: Decoder) throws {
        let items = try decoder.singleValueContainer().decode([ServerJSONValue].self)
        value = items.compactMap { p in
            guard let lat = p["lat"]?.doubleValue, let lon = p["lon"]?.doubleValue else { return nil }
            return RoutePoint(lat: lat, lon: lon)
        }
    }
}

/// Where the car is, in words: the last reverse-geocoded position the poller stored in
/// `vehicles.latest_place` (`{lat, lon, address, at}`, `at` in epoch milliseconds). It can lag
/// behind the car, so check it's near the latest position before showing it
/// (`ServerCarStatus.addressNear`).
public struct ServerPlace: Codable, Sendable, Hashable {
    public var lat: Double
    public var lon: Double
    public var address: String
    /// When the address was looked up.
    public var at: Date?

    public init(lat: Double, lon: Double, address: String, at: Date? = nil) {
        self.lat = lat
        self.lon = lon
        self.address = address
        self.at = at
    }

    enum Keys: String, CodingKey { case lat, lon, address, at }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        lat = try c.required(c.lenientDouble(.lat), .lat)
        lon = try c.required(c.lenientDouble(.lon), .lon)
        address = c.lenientString(.address) ?? ""
        at = c.millisDate(.at)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(lat, forKey: .lat)
        try c.encode(lon, forKey: .lon)
        try c.encode(address, forKey: .address)
        try c.encodeIfPresent(at.map(ServerDate.millis), forKey: .at)
    }
}
