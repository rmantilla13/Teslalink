import Foundation

// TeslaLink's server rows (Supabase / PostgREST, schema in web/supabase/migrations) and their
// mapping onto the core domain models, mirroring web/src/data/rows.ts. Rows are snake_case with
// ISO timestamps; JSON columns written by the TypeScript logger use epoch milliseconds. The app
// reads these under row-level security (people see only their own rows) and writes only places.
//
// Names carry a `Server` prefix: the app has SwiftUI views called DriveRow and ChargeRow.
//
// Reading is lenient: a nullable column that's missing or of the wrong type reads as nil, numbers
// may be integers or decimals, and a malformed JSON column (snapshot, place, config, route) reads
// as nil instead of losing the row. Only the columns a row can't do without (ids, the VIN, start
// times, coordinates) are required.

// MARK: vehicles

public struct ServerVehicleRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int64
    public var userID: String?
    public var vin: String
    public var displayName: String
    public var config: VehicleConfig?
    public var efficiencyKwhPerKm: Double?
    /// The logger's state (`driving`, `charging`, `online`, `asleep`, `suspended`, `offline`,
    /// `updating`), or nil before the first reading. See `ServerCarStatus.state`.
    public var latestState: String?
    public var latestSnapshot: VehicleSnapshot?
    /// When the server last heard from the car.
    public var lastSeenAt: Date?
    /// Why the car isn't being left to sleep, in lower-case words ("sentry mode").
    public var sleepBlocker: String?
    public var pollError: String?
    public var pollingEnabled: Bool
    public var nextPollAt: Date?
    public var createdAt: Date?
    public var latestPlace: ServerPlace?
    /// The Tesla account the car is logged through; nil once that account is disconnected.
    public var accountID: String?

    public init(id: Int64, userID: String? = nil, vin: String, displayName: String, config: VehicleConfig? = nil,
                efficiencyKwhPerKm: Double? = nil, latestState: String? = nil, latestSnapshot: VehicleSnapshot? = nil,
                lastSeenAt: Date? = nil, sleepBlocker: String? = nil, pollError: String? = nil, pollingEnabled: Bool = true,
                nextPollAt: Date? = nil, createdAt: Date? = nil, latestPlace: ServerPlace? = nil, accountID: String? = nil) {
        self.id = id
        self.userID = userID
        self.vin = vin
        self.displayName = displayName
        self.config = config
        self.efficiencyKwhPerKm = efficiencyKwhPerKm
        self.latestState = latestState
        self.latestSnapshot = latestSnapshot
        self.lastSeenAt = lastSeenAt
        self.sleepBlocker = sleepBlocker
        self.pollError = pollError
        self.pollingEnabled = pollingEnabled
        self.nextPollAt = nextPollAt
        self.createdAt = createdAt
        self.latestPlace = latestPlace
        self.accountID = accountID
    }

    enum Keys: String, CodingKey {
        case id, vin, config
        case userID = "user_id", displayName = "display_name", efficiencyKwhPerKm = "efficiency_kwh_per_km"
        case latestState = "latest_state", latestSnapshot = "latest_snapshot", lastSeenAt = "last_seen_at"
        case sleepBlocker = "sleep_blocker", pollError = "poll_error", pollingEnabled = "polling_enabled"
        case nextPollAt = "next_poll_at", createdAt = "created_at", latestPlace = "latest_place", accountID = "account_id"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.required(c.lenientInt64(.id), .id)
        vin = try c.required(c.lenientString(.vin), .vin)
        userID = c.lenientString(.userID)
        displayName = c.lenientString(.displayName) ?? vin
        config = c.lenient(ServerVehicleConfig.self, .config)?.value
        efficiencyKwhPerKm = c.lenientDouble(.efficiencyKwhPerKm)
        latestState = c.lenientString(.latestState)
        latestSnapshot = c.lenient(ServerSnapshot.self, .latestSnapshot)?.snapshot
        if latestSnapshot?.vin.isEmpty == true { latestSnapshot?.vin = vin }
        lastSeenAt = c.serverDate(.lastSeenAt)
        sleepBlocker = c.lenientString(.sleepBlocker)
        pollError = c.lenientString(.pollError)
        pollingEnabled = c.lenientBool(.pollingEnabled) ?? true
        nextPollAt = c.serverDate(.nextPollAt)
        createdAt = c.serverDate(.createdAt)
        latestPlace = c.lenient(ServerPlace.self, .latestPlace)
        accountID = c.lenientString(.accountID)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeOrNull(userID, forKey: .userID)
        try c.encode(vin, forKey: .vin)
        try c.encode(displayName, forKey: .displayName)
        try c.encodeOrNull(config, forKey: .config)
        try c.encodeOrNull(efficiencyKwhPerKm, forKey: .efficiencyKwhPerKm)
        try c.encodeOrNull(latestState, forKey: .latestState)
        try c.encodeOrNull(latestSnapshot.map { ServerSnapshot($0) }, forKey: .latestSnapshot)
        try c.encodeServerDate(lastSeenAt, forKey: .lastSeenAt)
        try c.encodeOrNull(sleepBlocker, forKey: .sleepBlocker)
        try c.encodeOrNull(pollError, forKey: .pollError)
        try c.encode(pollingEnabled, forKey: .pollingEnabled)
        try c.encodeServerDate(nextPollAt, forKey: .nextPollAt)
        try c.encodeServerDate(createdAt, forKey: .createdAt)
        try c.encodeOrNull(latestPlace, forKey: .latestPlace)
        try c.encodeOrNull(accountID, forKey: .accountID)
    }

    /// `vehicleFromRow`.
    public var vehicle: Vehicle {
        Vehicle(vin: vin, displayName: displayName, config: config, efficiencyKwhPerKm: efficiencyKwhPerKm)
    }

    /// `LiveSource.status`: what the Car screen shows between polls.
    public var carStatus: ServerCarStatus { ServerCarStatus(vin: vin, row: self) }
}

// MARK: drives

public struct ServerDriveRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int64
    public var userID: String?
    public var vehicleID: Int64
    public var startDate: Date
    public var endDate: Date?
    public var startLatitude: Double?
    public var startLongitude: Double?
    public var endLatitude: Double?
    public var endLongitude: Double?
    public var startAddress: String?
    public var endAddress: String?
    public var startGeofenceID: Int64?
    public var endGeofenceID: Int64?
    public var distanceKm: Double?
    public var durationMin: Double?
    public var startOdometerKm: Double?
    public var endOdometerKm: Double?
    public var startBatteryLevel: Int?
    public var endBatteryLevel: Int?
    public var startRatedRangeKm: Double?
    public var endRatedRangeKm: Double?
    public var speedMaxKmh: Double?
    public var powerMaxKw: Double?
    public var powerMinKw: Double?
    public var ascentM: Double?
    public var descentM: Double?
    public var outsideTempAvgC: Double?
    public var insideTempAvgC: Double?
    public var energyUsedKwh: Double?
    public var isInferred: Bool
    /// `start_estimated` (20261201120000_drive_tracking.sql): first seen already moving, so the
    /// start was filled in from the last parked reading. Missing (before that migration) reads false.
    public var startEstimated: Bool = false
    /// `energy_estimated`: the energy figure rests on a model's typical consumption or an
    /// extrapolated start reading. Missing reads false.
    public var energyEstimated: Bool = false
    public var routePreview: [RoutePoint]?

    public init(id: Int64, userID: String? = nil, vehicleID: Int64, startDate: Date, isInferred: Bool = false) {
        self.id = id
        self.userID = userID
        self.vehicleID = vehicleID
        self.startDate = startDate
        self.isInferred = isInferred
    }

    enum Keys: String, CodingKey {
        case id
        case userID = "user_id", vehicleID = "vehicle_id", startDate = "start_date", endDate = "end_date"
        case startLatitude = "start_latitude", startLongitude = "start_longitude"
        case endLatitude = "end_latitude", endLongitude = "end_longitude"
        case startAddress = "start_address", endAddress = "end_address"
        case startGeofenceID = "start_geofence_id", endGeofenceID = "end_geofence_id"
        case distanceKm = "distance_km", durationMin = "duration_min"
        case startOdometerKm = "start_odometer_km", endOdometerKm = "end_odometer_km"
        case startBatteryLevel = "start_battery_level", endBatteryLevel = "end_battery_level"
        case startRatedRangeKm = "start_rated_range_km", endRatedRangeKm = "end_rated_range_km"
        case speedMaxKmh = "speed_max_kmh", powerMaxKw = "power_max_kw", powerMinKw = "power_min_kw"
        case ascentM = "ascent_m", descentM = "descent_m"
        case outsideTempAvgC = "outside_temp_avg_c", insideTempAvgC = "inside_temp_avg_c"
        case energyUsedKwh = "energy_used_kwh", isInferred = "is_inferred", routePreview = "route_preview"
        case startEstimated = "start_estimated", energyEstimated = "energy_estimated"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.required(c.lenientInt64(.id), .id)
        userID = c.lenientString(.userID)
        vehicleID = try c.required(c.lenientInt64(.vehicleID), .vehicleID)
        startDate = try c.required(c.serverDate(.startDate), .startDate)
        endDate = c.serverDate(.endDate)
        startLatitude = c.lenientDouble(.startLatitude)
        startLongitude = c.lenientDouble(.startLongitude)
        endLatitude = c.lenientDouble(.endLatitude)
        endLongitude = c.lenientDouble(.endLongitude)
        startAddress = c.lenientString(.startAddress)
        endAddress = c.lenientString(.endAddress)
        startGeofenceID = c.lenientInt64(.startGeofenceID)
        endGeofenceID = c.lenientInt64(.endGeofenceID)
        distanceKm = c.lenientDouble(.distanceKm)
        durationMin = c.lenientDouble(.durationMin)
        startOdometerKm = c.lenientDouble(.startOdometerKm)
        endOdometerKm = c.lenientDouble(.endOdometerKm)
        startBatteryLevel = c.lenientInt(.startBatteryLevel)
        endBatteryLevel = c.lenientInt(.endBatteryLevel)
        startRatedRangeKm = c.lenientDouble(.startRatedRangeKm)
        endRatedRangeKm = c.lenientDouble(.endRatedRangeKm)
        speedMaxKmh = c.lenientDouble(.speedMaxKmh)
        powerMaxKw = c.lenientDouble(.powerMaxKw)
        powerMinKw = c.lenientDouble(.powerMinKw)
        ascentM = c.lenientDouble(.ascentM)
        descentM = c.lenientDouble(.descentM)
        outsideTempAvgC = c.lenientDouble(.outsideTempAvgC)
        insideTempAvgC = c.lenientDouble(.insideTempAvgC)
        energyUsedKwh = c.lenientDouble(.energyUsedKwh)
        isInferred = c.lenientBool(.isInferred) ?? false
        startEstimated = c.lenientBool(.startEstimated) ?? false
        energyEstimated = c.lenientBool(.energyEstimated) ?? false
        routePreview = c.lenient(ServerRoutePreview.self, .routePreview)?.value
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeOrNull(userID, forKey: .userID)
        try c.encode(vehicleID, forKey: .vehicleID)
        try c.encodeServerDate(startDate, forKey: .startDate)
        try c.encodeServerDate(endDate, forKey: .endDate)
        try c.encodeOrNull(startLatitude, forKey: .startLatitude)
        try c.encodeOrNull(startLongitude, forKey: .startLongitude)
        try c.encodeOrNull(endLatitude, forKey: .endLatitude)
        try c.encodeOrNull(endLongitude, forKey: .endLongitude)
        try c.encodeOrNull(startAddress, forKey: .startAddress)
        try c.encodeOrNull(endAddress, forKey: .endAddress)
        try c.encodeOrNull(startGeofenceID, forKey: .startGeofenceID)
        try c.encodeOrNull(endGeofenceID, forKey: .endGeofenceID)
        try c.encodeOrNull(distanceKm, forKey: .distanceKm)
        try c.encodeOrNull(durationMin, forKey: .durationMin)
        try c.encodeOrNull(startOdometerKm, forKey: .startOdometerKm)
        try c.encodeOrNull(endOdometerKm, forKey: .endOdometerKm)
        try c.encodeOrNull(startBatteryLevel, forKey: .startBatteryLevel)
        try c.encodeOrNull(endBatteryLevel, forKey: .endBatteryLevel)
        try c.encodeOrNull(startRatedRangeKm, forKey: .startRatedRangeKm)
        try c.encodeOrNull(endRatedRangeKm, forKey: .endRatedRangeKm)
        try c.encodeOrNull(speedMaxKmh, forKey: .speedMaxKmh)
        try c.encodeOrNull(powerMaxKw, forKey: .powerMaxKw)
        try c.encodeOrNull(powerMinKw, forKey: .powerMinKw)
        try c.encodeOrNull(ascentM, forKey: .ascentM)
        try c.encodeOrNull(descentM, forKey: .descentM)
        try c.encodeOrNull(outsideTempAvgC, forKey: .outsideTempAvgC)
        try c.encodeOrNull(insideTempAvgC, forKey: .insideTempAvgC)
        try c.encodeOrNull(energyUsedKwh, forKey: .energyUsedKwh)
        try c.encode(isInferred, forKey: .isInferred)
        try c.encode(startEstimated, forKey: .startEstimated)
        try c.encode(energyEstimated, forKey: .energyEstimated)
        try c.encodeOrNull(routePreview, forKey: .routePreview)
    }

    /// `driveFromRow`. The VIN comes from the vehicles row (`ServerRows.vinsByVehicleID`).
    public func drive(vin: String) -> Drive {
        var d = Drive(id: id, vin: vin, startDate: startDate, isInferred: isInferred)
        d.endDate = endDate
        d.startLatitude = startLatitude
        d.startLongitude = startLongitude
        d.endLatitude = endLatitude
        d.endLongitude = endLongitude
        d.startAddress = startAddress
        d.endAddress = endAddress
        d.startGeofenceID = startGeofenceID
        d.endGeofenceID = endGeofenceID
        d.distanceKm = distanceKm
        d.durationMin = durationMin
        d.startOdometerKm = startOdometerKm
        d.endOdometerKm = endOdometerKm
        d.startBatteryLevel = startBatteryLevel
        d.endBatteryLevel = endBatteryLevel
        d.startRatedRangeKm = startRatedRangeKm
        d.endRatedRangeKm = endRatedRangeKm
        d.speedMaxKmh = speedMaxKmh
        d.powerMaxKw = powerMaxKw
        d.powerMinKw = powerMinKw
        d.ascentM = ascentM
        d.descentM = descentM
        d.outsideTempAvgC = outsideTempAvgC
        d.insideTempAvgC = insideTempAvgC
        d.energyUsedKwh = energyUsedKwh
        d.startEstimated = startEstimated
        d.energyEstimated = energyEstimated
        d.routePreview = routePreview
        return d
    }
}

// MARK: positions

public struct ServerPositionRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int64
    public var userID: String?
    public var vehicleID: Int64
    public var driveID: Int64?
    public var ts: Date
    public var latitude: Double
    public var longitude: Double
    public var elevationM: Double?
    public var speedKmh: Double?
    public var powerKw: Double?
    public var odometerKm: Double?
    public var batteryLevel: Int?
    public var ratedRangeKm: Double?
    public var outsideTempC: Double?
    public var insideTempC: Double?
    public var source: PositionSource

    public init(id: Int64, userID: String? = nil, vehicleID: Int64, driveID: Int64? = nil, ts: Date,
                latitude: Double, longitude: Double, elevationM: Double? = nil, speedKmh: Double? = nil,
                powerKw: Double? = nil, odometerKm: Double? = nil, batteryLevel: Int? = nil, ratedRangeKm: Double? = nil,
                outsideTempC: Double? = nil, insideTempC: Double? = nil, source: PositionSource = .vehicle) {
        self.id = id
        self.userID = userID
        self.vehicleID = vehicleID
        self.driveID = driveID
        self.ts = ts
        self.latitude = latitude
        self.longitude = longitude
        self.elevationM = elevationM
        self.speedKmh = speedKmh
        self.powerKw = powerKw
        self.odometerKm = odometerKm
        self.batteryLevel = batteryLevel
        self.ratedRangeKm = ratedRangeKm
        self.outsideTempC = outsideTempC
        self.insideTempC = insideTempC
        self.source = source
    }

    enum Keys: String, CodingKey {
        case id, ts, latitude, longitude, source
        case userID = "user_id", vehicleID = "vehicle_id", driveID = "drive_id", elevationM = "elevation_m"
        case speedKmh = "speed_kmh", powerKw = "power_kw", odometerKm = "odometer_km", batteryLevel = "battery_level"
        case ratedRangeKm = "rated_range_km", outsideTempC = "outside_temp_c", insideTempC = "inside_temp_c"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.required(c.lenientInt64(.id), .id)
        userID = c.lenientString(.userID)
        vehicleID = try c.required(c.lenientInt64(.vehicleID), .vehicleID)
        driveID = c.lenientInt64(.driveID)
        ts = try c.required(c.serverDate(.ts), .ts)
        latitude = try c.required(c.lenientDouble(.latitude), .latitude)
        longitude = try c.required(c.lenientDouble(.longitude), .longitude)
        elevationM = c.lenientDouble(.elevationM)
        speedKmh = c.lenientDouble(.speedKmh)
        powerKw = c.lenientDouble(.powerKw)
        odometerKm = c.lenientDouble(.odometerKm)
        batteryLevel = c.lenientInt(.batteryLevel)
        ratedRangeKm = c.lenientDouble(.ratedRangeKm)
        outsideTempC = c.lenientDouble(.outsideTempC)
        insideTempC = c.lenientDouble(.insideTempC)
        source = c.lenientEnum(PositionSource.self, .source) ?? .vehicle
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeOrNull(userID, forKey: .userID)
        try c.encode(vehicleID, forKey: .vehicleID)
        try c.encodeOrNull(driveID, forKey: .driveID)
        try c.encodeServerDate(ts, forKey: .ts)
        try c.encode(latitude, forKey: .latitude)
        try c.encode(longitude, forKey: .longitude)
        try c.encodeOrNull(elevationM, forKey: .elevationM)
        try c.encodeOrNull(speedKmh, forKey: .speedKmh)
        try c.encodeOrNull(powerKw, forKey: .powerKw)
        try c.encodeOrNull(odometerKm, forKey: .odometerKm)
        try c.encodeOrNull(batteryLevel, forKey: .batteryLevel)
        try c.encodeOrNull(ratedRangeKm, forKey: .ratedRangeKm)
        try c.encodeOrNull(outsideTempC, forKey: .outsideTempC)
        try c.encodeOrNull(insideTempC, forKey: .insideTempC)
        try c.encode(source, forKey: .source)
    }

    /// `positionFromRow`.
    public func position(vin: String) -> Position {
        Position(id: id, vin: vin, driveID: driveID, timestamp: ts, latitude: latitude, longitude: longitude,
                 elevationM: elevationM, speedKmh: speedKmh, powerKw: powerKw, odometerKm: odometerKm,
                 batteryLevel: batteryLevel, ratedRangeKm: ratedRangeKm, outsideTempC: outsideTempC,
                 insideTempC: insideTempC, source: source)
    }
}

// MARK: charges

public struct ServerChargeRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int64
    public var userID: String?
    public var vehicleID: Int64
    public var startDate: Date
    public var endDate: Date?
    public var latitude: Double?
    public var longitude: Double?
    public var address: String?
    public var geofenceID: Int64?
    public var startBatteryLevel: Int?
    public var endBatteryLevel: Int?
    public var startRatedRangeKm: Double?
    public var endRatedRangeKm: Double?
    public var startIdealRangeKm: Double?
    public var endIdealRangeKm: Double?
    public var energyAddedKwh: Double?
    public var energyUsedKwh: Double?
    public var powerMaxKw: Double?
    public var durationMin: Double?
    public var outsideTempAvgC: Double?
    public var fastChargerType: String?
    public var cost: Double?
    public var sampleCount: Int

    public init(id: Int64, userID: String? = nil, vehicleID: Int64, startDate: Date, sampleCount: Int = 0) {
        self.id = id
        self.userID = userID
        self.vehicleID = vehicleID
        self.startDate = startDate
        self.sampleCount = sampleCount
    }

    enum Keys: String, CodingKey {
        case id, latitude, longitude, address, cost
        case userID = "user_id", vehicleID = "vehicle_id", startDate = "start_date", endDate = "end_date"
        case geofenceID = "geofence_id", startBatteryLevel = "start_battery_level", endBatteryLevel = "end_battery_level"
        case startRatedRangeKm = "start_rated_range_km", endRatedRangeKm = "end_rated_range_km"
        case startIdealRangeKm = "start_ideal_range_km", endIdealRangeKm = "end_ideal_range_km"
        case energyAddedKwh = "energy_added_kwh", energyUsedKwh = "energy_used_kwh", powerMaxKw = "power_max_kw"
        case durationMin = "duration_min", outsideTempAvgC = "outside_temp_avg_c", fastChargerType = "fast_charger_type"
        case sampleCount = "sample_count"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.required(c.lenientInt64(.id), .id)
        userID = c.lenientString(.userID)
        vehicleID = try c.required(c.lenientInt64(.vehicleID), .vehicleID)
        startDate = try c.required(c.serverDate(.startDate), .startDate)
        endDate = c.serverDate(.endDate)
        latitude = c.lenientDouble(.latitude)
        longitude = c.lenientDouble(.longitude)
        address = c.lenientString(.address)
        geofenceID = c.lenientInt64(.geofenceID)
        startBatteryLevel = c.lenientInt(.startBatteryLevel)
        endBatteryLevel = c.lenientInt(.endBatteryLevel)
        startRatedRangeKm = c.lenientDouble(.startRatedRangeKm)
        endRatedRangeKm = c.lenientDouble(.endRatedRangeKm)
        startIdealRangeKm = c.lenientDouble(.startIdealRangeKm)
        endIdealRangeKm = c.lenientDouble(.endIdealRangeKm)
        energyAddedKwh = c.lenientDouble(.energyAddedKwh)
        energyUsedKwh = c.lenientDouble(.energyUsedKwh)
        powerMaxKw = c.lenientDouble(.powerMaxKw)
        durationMin = c.lenientDouble(.durationMin)
        outsideTempAvgC = c.lenientDouble(.outsideTempAvgC)
        fastChargerType = c.lenientString(.fastChargerType)
        cost = c.lenientDouble(.cost)
        sampleCount = c.lenientInt(.sampleCount) ?? 0
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeOrNull(userID, forKey: .userID)
        try c.encode(vehicleID, forKey: .vehicleID)
        try c.encodeServerDate(startDate, forKey: .startDate)
        try c.encodeServerDate(endDate, forKey: .endDate)
        try c.encodeOrNull(latitude, forKey: .latitude)
        try c.encodeOrNull(longitude, forKey: .longitude)
        try c.encodeOrNull(address, forKey: .address)
        try c.encodeOrNull(geofenceID, forKey: .geofenceID)
        try c.encodeOrNull(startBatteryLevel, forKey: .startBatteryLevel)
        try c.encodeOrNull(endBatteryLevel, forKey: .endBatteryLevel)
        try c.encodeOrNull(startRatedRangeKm, forKey: .startRatedRangeKm)
        try c.encodeOrNull(endRatedRangeKm, forKey: .endRatedRangeKm)
        try c.encodeOrNull(startIdealRangeKm, forKey: .startIdealRangeKm)
        try c.encodeOrNull(endIdealRangeKm, forKey: .endIdealRangeKm)
        try c.encodeOrNull(energyAddedKwh, forKey: .energyAddedKwh)
        try c.encodeOrNull(energyUsedKwh, forKey: .energyUsedKwh)
        try c.encodeOrNull(powerMaxKw, forKey: .powerMaxKw)
        try c.encodeOrNull(durationMin, forKey: .durationMin)
        try c.encodeOrNull(outsideTempAvgC, forKey: .outsideTempAvgC)
        try c.encodeOrNull(fastChargerType, forKey: .fastChargerType)
        try c.encodeOrNull(cost, forKey: .cost)
        try c.encode(sampleCount, forKey: .sampleCount)
    }

    /// `chargeFromRow`.
    public func chargeSession(vin: String) -> ChargeSession {
        var s = ChargeSession(id: id, vin: vin, startDate: startDate)
        s.endDate = endDate
        s.latitude = latitude
        s.longitude = longitude
        s.address = address
        s.geofenceID = geofenceID
        s.startBatteryLevel = startBatteryLevel
        s.endBatteryLevel = endBatteryLevel
        s.startRatedRangeKm = startRatedRangeKm
        s.endRatedRangeKm = endRatedRangeKm
        s.startIdealRangeKm = startIdealRangeKm
        s.endIdealRangeKm = endIdealRangeKm
        s.energyAddedKwh = energyAddedKwh
        s.energyUsedKwh = energyUsedKwh
        s.powerMaxKw = powerMaxKw
        s.durationMin = durationMin
        s.outsideTempAvgC = outsideTempAvgC
        s.fastChargerType = fastChargerType
        s.cost = cost
        s.sampleCount = sampleCount
        return s
    }
}

// MARK: charge_samples

public struct ServerChargeSampleRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int64
    public var userID: String?
    public var chargeID: Int64
    public var ts: Date
    public var batteryLevel: Int?
    public var usableBatteryLevel: Int?
    public var ratedRangeKm: Double?
    public var idealRangeKm: Double?
    public var chargeEnergyAddedKwh: Double?
    public var chargerPowerKw: Double?
    public var chargerVoltage: Double?
    public var chargerActualCurrent: Double?
    public var chargerPhases: Int?
    public var outsideTempC: Double?
    public var fastChargerType: String?

    public init(id: Int64, userID: String? = nil, chargeID: Int64, ts: Date) {
        self.id = id
        self.userID = userID
        self.chargeID = chargeID
        self.ts = ts
    }

    enum Keys: String, CodingKey {
        case id, ts
        case userID = "user_id", chargeID = "charge_id", batteryLevel = "battery_level"
        case usableBatteryLevel = "usable_battery_level", ratedRangeKm = "rated_range_km", idealRangeKm = "ideal_range_km"
        case chargeEnergyAddedKwh = "charge_energy_added_kwh", chargerPowerKw = "charger_power_kw"
        case chargerVoltage = "charger_voltage", chargerActualCurrent = "charger_actual_current"
        case chargerPhases = "charger_phases", outsideTempC = "outside_temp_c", fastChargerType = "fast_charger_type"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.required(c.lenientInt64(.id), .id)
        userID = c.lenientString(.userID)
        chargeID = try c.required(c.lenientInt64(.chargeID), .chargeID)
        ts = try c.required(c.serverDate(.ts), .ts)
        batteryLevel = c.lenientInt(.batteryLevel)
        usableBatteryLevel = c.lenientInt(.usableBatteryLevel)
        ratedRangeKm = c.lenientDouble(.ratedRangeKm)
        idealRangeKm = c.lenientDouble(.idealRangeKm)
        chargeEnergyAddedKwh = c.lenientDouble(.chargeEnergyAddedKwh)
        chargerPowerKw = c.lenientDouble(.chargerPowerKw)
        chargerVoltage = c.lenientDouble(.chargerVoltage)
        chargerActualCurrent = c.lenientDouble(.chargerActualCurrent)
        chargerPhases = c.lenientInt(.chargerPhases)
        outsideTempC = c.lenientDouble(.outsideTempC)
        fastChargerType = c.lenientString(.fastChargerType)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeOrNull(userID, forKey: .userID)
        try c.encode(chargeID, forKey: .chargeID)
        try c.encodeServerDate(ts, forKey: .ts)
        try c.encodeOrNull(batteryLevel, forKey: .batteryLevel)
        try c.encodeOrNull(usableBatteryLevel, forKey: .usableBatteryLevel)
        try c.encodeOrNull(ratedRangeKm, forKey: .ratedRangeKm)
        try c.encodeOrNull(idealRangeKm, forKey: .idealRangeKm)
        try c.encodeOrNull(chargeEnergyAddedKwh, forKey: .chargeEnergyAddedKwh)
        try c.encodeOrNull(chargerPowerKw, forKey: .chargerPowerKw)
        try c.encodeOrNull(chargerVoltage, forKey: .chargerVoltage)
        try c.encodeOrNull(chargerActualCurrent, forKey: .chargerActualCurrent)
        try c.encodeOrNull(chargerPhases, forKey: .chargerPhases)
        try c.encodeOrNull(outsideTempC, forKey: .outsideTempC)
        try c.encodeOrNull(fastChargerType, forKey: .fastChargerType)
    }

    /// `sampleFromRow`.
    public var chargeSample: ChargeSample {
        ChargeSample(id: id, sessionID: chargeID, timestamp: ts, batteryLevel: batteryLevel,
                     usableBatteryLevel: usableBatteryLevel, ratedRangeKm: ratedRangeKm, idealRangeKm: idealRangeKm,
                     chargeEnergyAddedKwh: chargeEnergyAddedKwh, chargerPowerKw: chargerPowerKw,
                     chargerVoltage: chargerVoltage, chargerActualCurrent: chargerActualCurrent,
                     chargerPhases: chargerPhases, outsideTempC: outsideTempC, fastChargerType: fastChargerType)
    }
}

// MARK: states

public struct ServerStateRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int64
    public var userID: String?
    public var vehicleID: Int64
    /// An unknown kind reads as `.online`, as the site's `carState` does.
    public var kind: StateRecord.Kind
    public var startDate: Date
    public var endDate: Date?

    public init(id: Int64, userID: String? = nil, vehicleID: Int64, kind: StateRecord.Kind, startDate: Date, endDate: Date? = nil) {
        self.id = id
        self.userID = userID
        self.vehicleID = vehicleID
        self.kind = kind
        self.startDate = startDate
        self.endDate = endDate
    }

    enum Keys: String, CodingKey {
        case id, kind
        case userID = "user_id", vehicleID = "vehicle_id", startDate = "start_date", endDate = "end_date"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.required(c.lenientInt64(.id), .id)
        userID = c.lenientString(.userID)
        vehicleID = try c.required(c.lenientInt64(.vehicleID), .vehicleID)
        kind = c.lenientEnum(StateRecord.Kind.self, .kind) ?? .online
        startDate = try c.required(c.serverDate(.startDate), .startDate)
        endDate = c.serverDate(.endDate)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeOrNull(userID, forKey: .userID)
        try c.encode(vehicleID, forKey: .vehicleID)
        try c.encode(kind, forKey: .kind)
        try c.encodeServerDate(startDate, forKey: .startDate)
        try c.encodeServerDate(endDate, forKey: .endDate)
    }

    /// `stateFromRow`.
    public func stateRecord(vin: String) -> StateRecord {
        StateRecord(id: id, vin: vin, kind: kind, startDate: startDate, endDate: endDate)
    }
}

// MARK: geofences (places)

public struct ServerGeofenceRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int64
    public var userID: String?
    public var name: String
    public var latitude: Double
    public var longitude: Double
    public var radiusM: Double
    public var tariff: Tariff?
    public var createdAt: Date?

    public init(id: Int64, userID: String? = nil, name: String, latitude: Double, longitude: Double,
                radiusM: Double = 50, tariff: Tariff? = nil, createdAt: Date? = nil) {
        self.id = id
        self.userID = userID
        self.name = name
        self.latitude = latitude
        self.longitude = longitude
        self.radiusM = radiusM
        self.tariff = tariff
        self.createdAt = createdAt
    }

    enum Keys: String, CodingKey {
        case id, name, latitude, longitude, tariff
        case userID = "user_id", radiusM = "radius_m", createdAt = "created_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.required(c.lenientInt64(.id), .id)
        userID = c.lenientString(.userID)
        name = c.lenientString(.name) ?? ""
        latitude = try c.required(c.lenientDouble(.latitude), .latitude)
        longitude = try c.required(c.lenientDouble(.longitude), .longitude)
        radiusM = c.lenientDouble(.radiusM) ?? 50
        tariff = c.lenient(ServerTariff.self, .tariff)?.value
        createdAt = c.serverDate(.createdAt)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeOrNull(userID, forKey: .userID)
        try c.encode(name, forKey: .name)
        try c.encode(latitude, forKey: .latitude)
        try c.encode(longitude, forKey: .longitude)
        try c.encode(radiusM, forKey: .radiusM)
        try c.encodeOrNull(tariff, forKey: .tariff)
        try c.encodeServerDate(createdAt, forKey: .createdAt)
    }

    /// `geofenceFromRow`.
    public var geofence: Geofence {
        Geofence(id: id, name: name, latitude: latitude, longitude: longitude, radiusM: radiusM, tariff: tariff)
    }
}

/// What the app sends to insert or update one of its places (`geofenceToRow`): the only table it
/// writes, under row-level security. Never carries the id (an identity column Postgres refuses to
/// write; an update names it only in its filter, `.eq("id", id)`) or `created_at`. Always carries
/// `user_id` (no default; the insert policy checks it is the signed-in user) and `tariff`, as null
/// when there's no price, so an update clears a removed price.
public struct ServerGeofenceWrite: Encodable, Sendable, Equatable {
    public var userID: String
    public var name: String
    public var latitude: Double
    public var longitude: Double
    public var radiusM: Double
    public var tariff: Tariff?

    /// `userID` is the signed-in user's id (Postgres reads a uuid in either case).
    public init(geofence g: Geofence, userID: String) {
        self.userID = userID
        name = g.name
        latitude = g.latitude
        longitude = g.longitude
        radiusM = g.radiusM
        tariff = g.tariff
    }

    enum Keys: String, CodingKey {
        case name, latitude, longitude, tariff
        case userID = "user_id", radiusM = "radius_m"
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(userID, forKey: .userID)
        try c.encode(name, forKey: .name)
        try c.encode(latitude, forKey: .latitude)
        try c.encode(longitude, forKey: .longitude)
        try c.encode(radiusM, forKey: .radiusM)
        try c.encodeOrNull(tariff, forKey: .tariff)
    }
}

// MARK: vehicle_commands (car controls' history; read-only to people)

/// How a car command ended (`vehicle_commands.outcome`).
public enum VehicleCommandOutcome: String, Codable, Sendable, CaseIterable {
    case pending, ok, failed, maybe
    case notPaired = "not_paired"
    case asleep, refused, error

    /// In the words the site's Controls history uses.
    public var label: String {
        switch self {
        case .pending: "Sending"
        case .ok: "Done"
        case .failed: "The car said no"
        case .maybe: "May have run"
        case .notPaired: "Key not on the car"
        case .asleep: "Car asleep"
        case .refused: "Refused"
        case .error: "Didn't work"
        }
    }
}

/// One command asked for. The server itself selects only some columns (id, command, outcome,
/// detail, requested_at), so everything else is optional here.
public struct ServerVehicleCommandRow: Codable, Sendable, Equatable, Identifiable {
    public var id: Int64
    public var userID: String?
    public var vehicleID: Int64?
    public var command: String
    public var params: ServerJSONValue?
    public var requestedAt: Date
    public var finishedAt: Date?
    /// An outcome this build doesn't know reads as `.maybe`: the command may or may not have run.
    public var outcome: VehicleCommandOutcome
    public var detail: String?
    /// Billed Tesla requests the command took.
    public var requests: Int?

    public init(id: Int64, userID: String? = nil, vehicleID: Int64? = nil, command: String, params: ServerJSONValue? = nil,
                requestedAt: Date, finishedAt: Date? = nil, outcome: VehicleCommandOutcome, detail: String? = nil, requests: Int? = nil) {
        self.id = id
        self.userID = userID
        self.vehicleID = vehicleID
        self.command = command
        self.params = params
        self.requestedAt = requestedAt
        self.finishedAt = finishedAt
        self.outcome = outcome
        self.detail = detail
        self.requests = requests
    }

    enum Keys: String, CodingKey {
        case id, command, params, outcome, detail, requests
        case userID = "user_id", vehicleID = "vehicle_id", requestedAt = "requested_at", finishedAt = "finished_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.required(c.lenientInt64(.id), .id)
        userID = c.lenientString(.userID)
        vehicleID = c.lenientInt64(.vehicleID)
        command = try c.required(c.lenientString(.command), .command)
        params = c.lenient(ServerJSONValue.self, .params)
        requestedAt = try c.required(c.serverDate(.requestedAt), .requestedAt)
        finishedAt = c.serverDate(.finishedAt)
        let raw = try c.required(c.lenientString(.outcome), .outcome)
        outcome = VehicleCommandOutcome(rawValue: raw) ?? .maybe
        detail = c.lenientString(.detail)
        requests = c.lenientInt(.requests)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeOrNull(userID, forKey: .userID)
        try c.encodeOrNull(vehicleID, forKey: .vehicleID)
        try c.encode(command, forKey: .command)
        try c.encodeOrNull(params, forKey: .params)
        try c.encodeServerDate(requestedAt, forKey: .requestedAt)
        try c.encodeServerDate(finishedAt, forKey: .finishedAt)
        try c.encode(outcome, forKey: .outcome)
        try c.encodeOrNull(detail, forKey: .detail)
        try c.encodeOrNull(requests, forKey: .requests)
    }
}
