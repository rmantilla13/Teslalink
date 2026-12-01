import XCTest
@testable import TeslaLinkCore

// The server's rows (Supabase / PostgREST) decoded into the core models. Fixtures: redacted real
// rows in Fixtures/server-rows.json, plus charge and charge-sample rows built from the shapes in
// web/src/data/rows.ts (chargeToRow, sampleToRow), since there were no real charges yet.

private let testVIN = "5YJ30123456789ABC"

private func epoch(_ seconds: Double) -> Date { Date(timeIntervalSince1970: seconds) }

private struct FixtureFile: Decodable {
    let vehicle: ServerVehicleRow
    let drive: ServerDriveRow
    let openDrive: ServerDriveRow
    let position: ServerPositionRow
    let geofence: ServerGeofenceRow
    let state: ServerStateRow

    enum CodingKeys: String, CodingKey {
        case vehicle, drive, position, geofence, state
        case openDrive = "open_drive"
    }
}

private func fixtureData() throws -> Data {
    let url = try XCTUnwrap(Bundle.module.url(forResource: "server-rows", withExtension: "json", subdirectory: "Fixtures"))
    return try Data(contentsOf: url)
}

private func fixtures(_ decoder: JSONDecoder = JSONDecoder()) throws -> FixtureFile {
    try decoder.decode(FixtureFile.self, from: fixtureData())
}

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(type, from: Data(json.utf8))
}

/// The raw JSON object of one fixture row, to tweak before decoding.
private func fixtureObject(_ key: String) throws -> [String: Any] {
    let root = try XCTUnwrap(try JSONSerialization.jsonObject(with: fixtureData()) as? [String: Any])
    return try XCTUnwrap(root[key] as? [String: Any])
}

private func decode<T: Decodable>(_ type: T.Type, object: [String: Any]) throws -> T {
    try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: object))
}

private func roundTrip<T: Codable>(_ value: T) throws -> T {
    try JSONDecoder().decode(T.self, from: ServerRows.makeEncoder().encode(value))
}

private func jsonObject<T: Encodable>(_ value: T) throws -> [String: Any] {
    try XCTUnwrap(try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
}

// MARK: Timestamps

final class ServerDateTests: XCTestCase {
    func testPostgRESTTimestamps() throws {
        let micro = try XCTUnwrap(ServerDate.parse("2026-11-30T17:51:11.587879+00:00"))
        XCTAssertEqual(micro.timeIntervalSince1970, 1_796_061_071.587879, accuracy: 1e-6)
        let milli = try XCTUnwrap(ServerDate.parse("2026-11-30T21:10:11.317+00:00"))
        XCTAssertEqual(milli.timeIntervalSince1970, 1_796_073_011.317, accuracy: 1e-6)
        let whole = try XCTUnwrap(ServerDate.parse("2026-11-30T22:00:00+00:00"))
        XCTAssertEqual(whole.timeIntervalSince1970, 1_796_076_000)
    }

    func testFractionalDigitsZeroToSixAndBeyond() throws {
        let base = 1_796_073_011.0
        let cases: [(String, Double)] = [
            ("2026-11-30T21:10:11Z", 0), ("2026-11-30T21:10:11.3Z", 0.3), ("2026-11-30T21:10:11.31Z", 0.31),
            ("2026-11-30T21:10:11.317Z", 0.317), ("2026-11-30T21:10:11.3171Z", 0.3171), ("2026-11-30T21:10:11.31712Z", 0.31712),
            ("2026-11-30T21:10:11.317123Z", 0.317123), ("2026-11-30T21:10:11.317123456Z", 0.317123456),
        ]
        for (text, fraction) in cases {
            let d = try XCTUnwrap(ServerDate.parse(text), text)
            XCTAssertEqual(d.timeIntervalSince1970, base + fraction, accuracy: 1e-6, text)
        }
    }

    func testOffsetsAndSeparators() throws {
        let utc = try XCTUnwrap(ServerDate.parse("2026-11-30T21:10:11.317Z"))
        for text in ["2026-11-30T21:10:11.317+00:00", "2026-11-30T21:10:11.317+0000", "2026-11-30T21:10:11.317+00",
                     "2026-11-30 21:10:11.317+00", "2026-11-30t21:10:11.317z", "2026-11-30T21:10:11.317",
                     " 2026-11-30T21:10:11.317Z ", "2026-11-30T21:10:11,317Z", "2026-11-30T21:10:11.317-00:00"] {
            XCTAssertEqual(try XCTUnwrap(ServerDate.parse(text), text).timeIntervalSince1970, utc.timeIntervalSince1970, accuracy: 1e-9, text)
        }
        // A sign error can't hide behind +00:00: 21:10 at +05:30 is 15:40 UTC, at -08:00 it's 05:10 the next day.
        let india = try XCTUnwrap(ServerDate.parse("2026-11-30T21:10:11.317+05:30"))
        XCTAssertEqual(india.timeIntervalSince1970, utc.timeIntervalSince1970 - 5.5 * 3600, accuracy: 1e-6)
        let pacific = try XCTUnwrap(ServerDate.parse("2026-11-30T21:10:11.317-08:00"))
        XCTAssertEqual(pacific.timeIntervalSince1970, utc.timeIntervalSince1970 + 8 * 3600, accuracy: 1e-6)
        XCTAssertEqual(ServerDate.parse("2026-11-30T21:10:11.317-0800"), pacific)
        XCTAssertEqual(ServerDate.parse("2026-11-30T21:10:11.317-08"), pacific)
        XCTAssertEqual(ServerDate.parse("2026-11-30T21:10:11.317+05:30:00"), india)
        XCTAssertEqual(ServerDate.parse("2026-11-30T21:10Z")?.timeIntervalSince1970, 1_796_073_000)
    }

    func testDatesOnlyLeapDaysAndYearEdges() {
        XCTAssertEqual(ServerDate.parse("2026-11-30")?.timeIntervalSince1970, 1_795_996_800)
        XCTAssertEqual(ServerDate.parse("2028-02-29T12:00:00Z")?.timeIntervalSince1970, 1_835_438_400)
        XCTAssertEqual(ServerDate.parse("1970-01-01T00:00:00Z")?.timeIntervalSince1970, 0)
        XCTAssertEqual(ServerDate.parse("1969-12-31T23:59:59.5Z")?.timeIntervalSince1970, -0.5)
        XCTAssertEqual(ServerDate.parse("2000-03-01T00:00:00Z")?.timeIntervalSince1970, 951_868_800)
        XCTAssertEqual(ServerDate.parse("2026-11-30T24:00:00Z")?.timeIntervalSince1970, 1_796_083_200)
    }

    func testRejectsWhatIsntATimestamp() {
        for text in ["", "nope", "infinity", "2026-13-01T00:00:00Z", "2026-02-29T00:00:00Z", "2026-11-31", "2026-11-30T25:00:00Z",
                     "2026-11-30T21:60:00Z", "2026-11-30T21:10:11.Z", "2026-11-30T21:10:11+5", "2026-11-30T21:10:11 UTC",
                     "2026-11-30T21:10:11.317Zjunk", "26-11-30", "2026/11/30", "1796073011317"] {
            XCTAssertNil(ServerDate.parse(text), text)
        }
    }

    func testFormatsLikeToISOStringAndKeepsMicroseconds() throws {
        XCTAssertEqual(ServerDate.string(from: epoch(1_796_073_011.317)), "2026-11-30T21:10:11.317Z")
        XCTAssertEqual(ServerDate.string(from: epoch(1_796_076_000)), "2026-11-30T22:00:00.000Z")
        XCTAssertEqual(ServerDate.string(from: epoch(-0.5)), "1969-12-31T23:59:59.500Z")
        XCTAssertEqual(ServerDate.string(from: epoch(1_835_438_400)), "2028-02-29T12:00:00.000Z")
        let micro = try XCTUnwrap(ServerDate.parse("2026-11-30T17:51:11.587879+00:00"))
        XCTAssertEqual(ServerDate.string(from: micro), "2026-11-30T17:51:11.587879Z")
        for text in ["2026-11-30T17:51:11.587879+00:00", "2026-11-30T21:10:11.317+00:00", "2026-11-30T21:29:41.779+00:00",
                     "2026-11-30T14:05:00.5-08:00", "2026-11-30T22:00:00+00:00"] {
            let d = try XCTUnwrap(ServerDate.parse(text))
            XCTAssertEqual(ServerDate.parse(ServerDate.string(from: d)), d, text)
        }
    }

    func testMillis() {
        let d = ServerDate.fromMillis(1_796_074_181_779)
        XCTAssertEqual(d.timeIntervalSince1970, 1_796_074_181.779, accuracy: 1e-6)
        XCTAssertEqual(ServerDate.millis(d), 1_796_074_181_779)
    }
}

// MARK: The fixture rows

final class ServerRowsFixtureTests: XCTestCase {
    func testVehicleRowWithSnapshot() throws {
        let v = try fixtures().vehicle
        XCTAssertEqual(v.id, 2)
        XCTAssertEqual(v.userID, "00000000-0000-0000-0000-000000000001")
        XCTAssertEqual(v.accountID, "00000000-0000-0000-0000-000000000002")
        XCTAssertEqual(v.vin, testVIN)
        XCTAssertEqual(v.displayName, "Harley")
        XCTAssertEqual(v.config, VehicleConfig(model: .model3))
        XCTAssertNil(v.efficiencyKwhPerKm)
        XCTAssertEqual(v.latestState, "offline")
        XCTAssertNil(v.sleepBlocker)
        XCTAssertNil(v.pollError)
        XCTAssertTrue(v.pollingEnabled)
        XCTAssertEqual(try XCTUnwrap(v.lastSeenAt).timeIntervalSince1970, 1_796_074_181.779, accuracy: 1e-6)
        XCTAssertEqual(try XCTUnwrap(v.createdAt).timeIntervalSince1970, 1_796_061_071.587879, accuracy: 1e-6)
        XCTAssertEqual(v.nextPollAt, ServerDate.parse("2026-11-30T23:49:41.384Z"))

        let place = try XCTUnwrap(v.latestPlace)
        XCTAssertEqual(place.address, "12 Example Street, Springfield")
        XCTAssertEqual(place.lat, 37.401234)
        XCTAssertEqual(place.lon, -122.101234)
        XCTAssertEqual(try XCTUnwrap(place.at).timeIntervalSince1970, 1_796_072_967.451, accuracy: 1e-6)

        XCTAssertEqual(v.vehicle, Vehicle(vin: testVIN, displayName: "Harley", config: VehicleConfig(model: .model3)))
    }

    func testSnapshotFields() throws {
        let s = try XCTUnwrap(try fixtures().vehicle.latestSnapshot)
        XCTAssertEqual(s.vin, testVIN)
        XCTAssertEqual(s.timestamp.timeIntervalSince1970, 1_796_074_181.779, accuracy: 1e-6)
        XCTAssertEqual(s.onlineState, .online)
        XCTAssertEqual(s.shiftState, .park)
        XCTAssertEqual(s.speedKmh, 0)
        XCTAssertEqual(s.powerKw, 0)
        XCTAssertEqual(s.odometerKm, 45543.388162402945)
        XCTAssertEqual(s.latitude, 37.401234)
        XCTAssertEqual(s.longitude, -122.101234)
        XCTAssertEqual(s.heading, 267)
        XCTAssertNil(s.elevationM)
        XCTAssertEqual(s.batteryLevel, 81)
        XCTAssertEqual(s.usableBatteryLevel, 81)
        XCTAssertEqual(s.ratedRangeKm, 333.08592768)
        XCTAssertEqual(s.idealRangeKm, 333.08592768)
        XCTAssertNil(s.estimatedRangeKm)
        XCTAssertEqual(s.chargingState, .disconnected)
        XCTAssertEqual(s.chargeLimitSoc, 100)
        XCTAssertEqual(s.chargeEnergyAddedKwh, 15.24)
        XCTAssertEqual(s.chargerPowerKw, 0)
        XCTAssertNil(s.chargerVoltage)
        XCTAssertNil(s.chargerActualCurrent)
        XCTAssertNil(s.chargerPhases)
        XCTAssertEqual(s.fastChargerPresent, false)
        XCTAssertNil(s.fastChargerType)
        XCTAssertEqual(s.minutesToFullCharge, 0)
        XCTAssertEqual(s.chargePortDoorOpen, false)
        XCTAssertEqual(s.outsideTempC, 24.5)
        XCTAssertEqual(s.insideTempC, 25.3)
        XCTAssertEqual(s.isClimateOn, false)
        XCTAssertEqual(s.isPreconditioning, false)
        XCTAssertEqual(s.climateKeeperMode, "off")
        XCTAssertEqual(s.locked, true)
        XCTAssertEqual(s.sentryMode, false)
        XCTAssertEqual(s.isUserPresent, false)
        XCTAssertEqual(s.doorsOpen, DoorState())
        XCTAssertEqual(s.windowsOpen, false)
        XCTAssertEqual(s.tirePressureBar, TirePressures(frontLeft: 3.1, frontRight: 3.1, rearLeft: 3.1, rearRight: 3.1))
        XCTAssertEqual(s.softwareVersion, "2026.44.1")
        XCTAssertNil(s.softwareUpdateStatus)
        XCTAssertEqual(s.softwareUpdateDownloadPercent, 0)
        XCTAssertEqual(s.config, VehicleConfig(model: .model3, trimBadging: "50", exteriorColor: "UltraRed", wheelType: "Glider18"))
    }

    func testCarStatusFromTheVehicleRow() throws {
        let v = try fixtures().vehicle
        let status = v.carStatus
        XCTAssertEqual(status.vin, testVIN)
        XCTAssertEqual(status.state, .offline)
        XCTAssertTrue(status.isAsleep)
        XCTAssertEqual(status.snapshot, v.latestSnapshot)
        XCTAssertEqual(status.updatedAt, v.lastSeenAt)
        XCTAssertEqual(status.nextPollAt, v.nextPollAt)
        XCTAssertEqual(status.since, v.createdAt)
        XCTAssertNil(status.sleepBlocker)
        XCTAssertNil(status.pollError)
        XCTAssertTrue(status.logging)
        XCTAssertEqual(status.place?.address, "12 Example Street, Springfield")
        XCTAssertEqual(ServerCarStatus(vin: testVIN, row: v), status)
    }

    func testClosedDriveWithRoutePreview() throws {
        let r = try fixtures().drive
        XCTAssertEqual(r.id, 5)
        XCTAssertEqual(r.vehicleID, 2)
        XCTAssertEqual(r.startDate.timeIntervalSince1970, 1_796_072_021.068, accuracy: 1e-6)
        XCTAssertEqual(try XCTUnwrap(r.endDate).timeIntervalSince1970, 1_796_073_011.317, accuracy: 1e-6)
        XCTAssertEqual(r.routePreview, [RoutePoint(lat: 37.383745, lon: -122.132758), RoutePoint(lat: 37.382216, lon: -122.133161),
                                        RoutePoint(lat: 37.401234, lon: -122.101234)])

        let d = r.drive(vin: testVIN)
        XCTAssertEqual(d.id, 5)
        XCTAssertEqual(d.vin, testVIN)
        XCTAssertFalse(d.isOpen)
        XCTAssertFalse(d.isInferred)
        XCTAssertEqual(d.startDate, r.startDate)
        XCTAssertEqual(d.endDate, r.endDate)
        XCTAssertEqual(d.startLatitude, 37.383745)
        XCTAssertEqual(d.startLongitude, -122.132758)
        XCTAssertEqual(d.endLatitude, 37.401234)
        XCTAssertEqual(d.endLongitude, -122.101234)
        XCTAssertEqual(d.startAddress, "400 Sample Avenue, Springfield")
        XCTAssertEqual(d.endAddress, "12 Example Street, Springfield")
        XCTAssertNil(d.startGeofenceID)
        XCTAssertEqual(d.endGeofenceID, 1)
        XCTAssertEqual(d.distanceKm, 8.36299954820424)
        XCTAssertEqual(d.durationMin, 16.50415)
        XCTAssertEqual(d.startOdometerKm, 45535.0251628547)
        XCTAssertEqual(d.endOdometerKm, 45543.3881624029)
        XCTAssertEqual(d.startBatteryLevel, 84)
        XCTAssertEqual(d.endBatteryLevel, 81)
        XCTAssertEqual(d.startRatedRangeKm, 347.50564992)
        XCTAssertEqual(d.endRatedRangeKm, 334.8240192)
        XCTAssertEqual(d.speedMaxKmh, 125.528832)
        XCTAssertEqual(d.powerMaxKw, 67)
        XCTAssertEqual(d.powerMinKw, -34)
        XCTAssertEqual(d.ascentM, 0)
        XCTAssertEqual(d.descentM, 0)
        XCTAssertEqual(d.outsideTempAvgC, 24.9230769230769)
        XCTAssertEqual(d.insideTempAvgC, 21)
        XCTAssertEqual(d.energyUsedKwh, 2.10807861111111)
        XCTAssertEqual(d.routePreview, r.routePreview)
        XCTAssertEqual(try XCTUnwrap(d.efficiencyWhPerKm), 252.07, accuracy: 0.01)
    }

    func testOpenDriveWithNulls() throws {
        let r = try fixtures().openDrive
        let d = r.drive(vin: testVIN)
        XCTAssertEqual(d.id, 6)
        XCTAssertTrue(d.isOpen)
        XCTAssertEqual(d.startDate.timeIntervalSince1970, 1_796_076_000)
        XCTAssertEqual(d.startLatitude, 37.401234)
        XCTAssertEqual(d.startGeofenceID, 1)
        XCTAssertEqual(d.startOdometerKm, 45543.4)
        XCTAssertEqual(d.startBatteryLevel, 81)
        XCTAssertEqual(d.startRatedRangeKm, 334.8)
        for value in [d.endLatitude, d.endLongitude, d.distanceKm, d.durationMin, d.endOdometerKm, d.endRatedRangeKm,
                      d.speedMaxKmh, d.powerMaxKw, d.powerMinKw, d.ascentM, d.descentM, d.outsideTempAvgC, d.insideTempAvgC, d.energyUsedKwh] {
            XCTAssertNil(value)
        }
        XCTAssertNil(d.endAddress)
        XCTAssertNil(d.startAddress)
        XCTAssertNil(d.endGeofenceID)
        XCTAssertNil(d.endBatteryLevel)
        XCTAssertNil(d.routePreview)
    }

    func testDriveTrackingFlags() throws {
        // Rows from before 20261201120000_drive_tracking.sql have neither column.
        let old = try fixtures().drive
        XCTAssertFalse(old.startEstimated)
        XCTAssertFalse(old.energyEstimated)
        XCTAssertFalse(old.drive(vin: testVIN).startEstimated)
        XCTAssertEqual(try jsonObject(old)["start_estimated"] as? Bool, false)
        XCTAssertEqual(try jsonObject(old)["energy_estimated"] as? Bool, false)

        // A drive first seen already moving, with energy from a model's typical consumption, and
        // no elevation (the Fleet API reports none).
        var object = try fixtureObject("drive")
        object["start_estimated"] = true
        object["energy_estimated"] = true
        object["ascent_m"] = NSNull()
        object["descent_m"] = NSNull()
        let r = try decode(ServerDriveRow.self, object: object)
        XCTAssertTrue(r.startEstimated)
        XCTAssertTrue(r.energyEstimated)
        let d = r.drive(vin: testVIN)
        XCTAssertTrue(d.startEstimated)
        XCTAssertTrue(d.energyEstimated)
        XCTAssertNil(d.ascentM)
        XCTAssertNil(d.descentM)
        XCTAssertEqual(try roundTrip(r), r)
        let encoded = try jsonObject(r)
        XCTAssertEqual(encoded["start_estimated"] as? Bool, true)
        XCTAssertEqual(encoded["energy_estimated"] as? Bool, true)
        XCTAssertTrue(encoded["ascent_m"] is NSNull)

        // Lenient like the other columns: null or the wrong type reads as false.
        object["start_estimated"] = NSNull()
        object["energy_estimated"] = "yes"
        let lenient = try decode(ServerDriveRow.self, object: object)
        XCTAssertFalse(lenient.startEstimated)
        XCTAssertFalse(lenient.energyEstimated)
    }

    func testPosition() throws {
        let r = try fixtures().position
        XCTAssertEqual(r.vehicleID, 2)
        let p = r.position(vin: testVIN)
        XCTAssertEqual(p, Position(id: 52, vin: testVIN, driveID: 5, timestamp: r.ts, latitude: 37.383745, longitude: -122.132758,
                                   elevationM: nil, speedKmh: 0, powerKw: 2, odometerKm: 45535.0251628547, batteryLevel: 84,
                                   ratedRangeKm: 347.50564992, outsideTempC: 24.5, insideTempC: 21, source: .vehicle))
        XCTAssertEqual(r.ts.timeIntervalSince1970, 1_796_072_021.068, accuracy: 1e-6)
    }

    func testGeofence() throws {
        let r = try fixtures().geofence
        XCTAssertEqual(r.geofence, Geofence(id: 1, name: "Home", latitude: 37.4012, longitude: -122.1012, radiusM: 50, tariff: nil))
        XCTAssertEqual(try XCTUnwrap(r.createdAt).timeIntervalSince1970, ServerDate.parse("2026-11-30T17:52:46.557918Z")!.timeIntervalSince1970)
    }

    func testState() throws {
        let r = try fixtures().state
        XCTAssertEqual(r.stateRecord(vin: testVIN), StateRecord(id: 9, vin: testVIN, kind: .offline,
                                                                  startDate: ServerDate.parse("2026-11-30T21:34:41.382Z")!, endDate: nil))
    }

    func testDecodingIgnoresTheDecodersStrategies() throws {
        // supabase-swift decodes with its own date strategy; the rows never ask the decoder for a Date.
        let plain = try fixtures()
        for strategy in [JSONDecoder.DateDecodingStrategy.iso8601, .secondsSince1970, .millisecondsSince1970] {
            let d = JSONDecoder()
            d.dateDecodingStrategy = strategy
            let f = try fixtures(d)
            XCTAssertEqual(f.vehicle, plain.vehicle)
            XCTAssertEqual(f.drive, plain.drive)
            XCTAssertEqual(f.position, plain.position)
            XCTAssertEqual(f.state, plain.state)
        }
    }

    func testRowsRoundTrip() throws {
        let f = try fixtures()
        XCTAssertEqual(try roundTrip(f.vehicle), f.vehicle)
        XCTAssertEqual(try roundTrip(f.drive), f.drive)
        XCTAssertEqual(try roundTrip(f.openDrive), f.openDrive)
        XCTAssertEqual(try roundTrip(f.position), f.position)
        XCTAssertEqual(try roundTrip(f.geofence), f.geofence)
        XCTAssertEqual(try roundTrip(f.state), f.state)
        // Rows encode as the server sends them: snake_case, ISO dates, every column (null when empty).
        let drive = try jsonObject(f.openDrive)
        XCTAssertEqual(drive["start_date"] as? String, "2026-11-30T22:00:00.000Z")
        XCTAssertTrue(drive["end_date"] is NSNull)
        XCTAssertTrue(drive["route_preview"] is NSNull)
    }

    func testVINsByVehicleID() throws {
        let f = try fixtures()
        let vins = ServerRows.vinsByVehicleID([f.vehicle])
        XCTAssertEqual(vins, [2: testVIN])
        XCTAssertEqual(f.drive.drive(vin: vins[f.drive.vehicleID] ?? "").vin, testVIN)
    }
}

// MARK: Charges and charge samples (shapes from chargeToRow / sampleToRow)

// Integers in double columns, decimals, a Pacific-time start and a UTC end.
private let closedChargeJSON = """
{"id": 7, "user_id": "00000000-0000-0000-0000-000000000001", "vehicle_id": 2,
 "start_date": "2026-11-30T14:05:00.5-08:00", "end_date": "2026-12-01T01:35:00Z",
 "latitude": 37.401234, "longitude": -122.101234, "address": "12 Example Street, Springfield", "geofence_id": 1,
 "start_battery_level": 40, "end_battery_level": 90, "start_rated_range_km": 165, "end_rated_range_km": 371.25,
 "start_ideal_range_km": 165.5, "end_ideal_range_km": 371.25, "energy_added_kwh": 37, "energy_used_kwh": 40.6875,
 "power_max_kw": 11.5, "duration_min": 210, "outside_temp_avg_c": 12.4, "fast_charger_type": null,
 "cost": 9.36, "sample_count": 120}
"""

private let openChargeJSON = """
{"id": 8, "user_id": "00000000-0000-0000-0000-000000000001", "vehicle_id": 2,
 "start_date": "2026-12-01T09:00:00.123456+00:00", "end_date": null,
 "latitude": 37.383745, "longitude": -122.132758, "address": null, "geofence_id": null,
 "start_battery_level": 20, "end_battery_level": null, "start_rated_range_km": 82.6, "end_rated_range_km": null,
 "start_ideal_range_km": null, "end_ideal_range_km": null, "energy_added_kwh": null, "energy_used_kwh": null,
 "power_max_kw": null, "duration_min": null, "outside_temp_avg_c": null, "fast_charger_type": "Supercharger",
 "cost": null, "sample_count": 0}
"""

private let acSampleJSON = """
{"id": 300, "user_id": "00000000-0000-0000-0000-000000000001", "charge_id": 7, "ts": "2026-11-30T22:15:00.654321+00:00",
 "battery_level": 55, "usable_battery_level": 54, "rated_range_km": 227.1, "ideal_range_km": 227.1,
 "charge_energy_added_kwh": 11.25, "charger_power_kw": 11, "charger_voltage": 241.5, "charger_actual_current": 48,
 "charger_phases": 1.0, "outside_temp_c": 12, "fast_charger_type": null}
"""

private let dcSampleJSON = """
{"id": 301, "user_id": "00000000-0000-0000-0000-000000000001", "charge_id": 8, "ts": "2026-12-01T09:01:00Z",
 "battery_level": 22, "usable_battery_level": null, "rated_range_km": null, "ideal_range_km": null,
 "charge_energy_added_kwh": 1.4, "charger_power_kw": 148.25, "charger_voltage": null, "charger_actual_current": null,
 "charger_phases": null, "outside_temp_c": null, "fast_charger_type": "Supercharger"}
"""

final class ServerChargeRowsTests: XCTestCase {
    func testClosedCharge() throws {
        let r = try decode(ServerChargeRow.self, closedChargeJSON)
        XCTAssertEqual(r.vehicleID, 2)
        let c = r.chargeSession(vin: testVIN)
        XCTAssertEqual(c.id, 7)
        XCTAssertEqual(c.vin, testVIN)
        XCTAssertEqual(c.startDate, ServerDate.parse("2026-11-30T22:05:00.5Z"))
        XCTAssertEqual(c.endDate?.timeIntervalSince1970, ServerDate.parse("2026-12-01T01:35:00+00:00")?.timeIntervalSince1970)
        XCTAssertFalse(c.isOpen)
        XCTAssertFalse(c.isDCFast)
        XCTAssertEqual(c.latitude, 37.401234)
        XCTAssertEqual(c.longitude, -122.101234)
        XCTAssertEqual(c.address, "12 Example Street, Springfield")
        XCTAssertEqual(c.geofenceID, 1)
        XCTAssertEqual(c.startBatteryLevel, 40)
        XCTAssertEqual(c.endBatteryLevel, 90)
        XCTAssertEqual(c.startRatedRangeKm, 165)
        XCTAssertEqual(c.endRatedRangeKm, 371.25)
        XCTAssertEqual(c.startIdealRangeKm, 165.5)
        XCTAssertEqual(c.endIdealRangeKm, 371.25)
        XCTAssertEqual(c.energyAddedKwh, 37)
        XCTAssertEqual(c.energyUsedKwh, 40.6875)
        XCTAssertEqual(c.powerMaxKw, 11.5)
        XCTAssertEqual(c.durationMin, 210)
        XCTAssertEqual(c.outsideTempAvgC, 12.4)
        XCTAssertNil(c.fastChargerType)
        XCTAssertEqual(c.cost, 9.36)
        XCTAssertEqual(c.sampleCount, 120)
        XCTAssertEqual(try XCTUnwrap(c.chargingEfficiency), 37 / 40.6875, accuracy: 1e-9)
        XCTAssertEqual(try roundTrip(r), r)
    }

    func testOpenCharge() throws {
        let c = try decode(ServerChargeRow.self, openChargeJSON).chargeSession(vin: testVIN)
        XCTAssertTrue(c.isOpen)
        XCTAssertTrue(c.isDCFast)
        XCTAssertEqual(c.fastChargerType, "Supercharger")
        XCTAssertEqual(c.startBatteryLevel, 20)
        XCTAssertNil(c.address)
        XCTAssertNil(c.geofenceID)
        XCTAssertNil(c.energyAddedKwh)
        XCTAssertNil(c.cost)
        XCTAssertEqual(c.sampleCount, 0)
        XCTAssertEqual(c.startDate.timeIntervalSince1970, 1_796_115_600.123456, accuracy: 1e-6)
    }

    func testChargeSamples() throws {
        let ac = try decode(ServerChargeSampleRow.self, acSampleJSON)
        XCTAssertEqual(ac.chargeSample, ChargeSample(id: 300, sessionID: 7, timestamp: ac.ts, batteryLevel: 55, usableBatteryLevel: 54,
                                                     ratedRangeKm: 227.1, idealRangeKm: 227.1, chargeEnergyAddedKwh: 11.25,
                                                     chargerPowerKw: 11, chargerVoltage: 241.5, chargerActualCurrent: 48,
                                                     chargerPhases: 1, outsideTempC: 12, fastChargerType: nil))
        XCTAssertEqual(ac.ts.timeIntervalSince1970, ServerDate.parse("2026-11-30T22:15:00Z")!.timeIntervalSince1970 + 0.654321, accuracy: 1e-6)
        XCTAssertEqual(try roundTrip(ac), ac)

        let dc = try decode(ServerChargeSampleRow.self, dcSampleJSON).chargeSample
        XCTAssertEqual(dc.sessionID, 8)
        XCTAssertEqual(dc.chargerPowerKw, 148.25)
        XCTAssertEqual(dc.fastChargerType, "Supercharger")
        XCTAssertNil(dc.usableBatteryLevel)
        XCTAssertNil(dc.chargerPhases)
    }

    func testMissingRequiredColumnsFail() {
        XCTAssertThrowsError(try decode(ServerChargeRow.self, #"{"id": 1, "vehicle_id": 2}"#))
        XCTAssertThrowsError(try decode(ServerChargeSampleRow.self, #"{"id": 1, "charge_id": 2, "ts": "not a time"}"#))
        XCTAssertThrowsError(try decode(ServerDriveRow.self, #"{"vehicle_id": 2, "start_date": "2026-11-30T22:00:00Z"}"#))
    }
}

// MARK: Snapshots

final class ServerSnapshotTests: XCTestCase {
    func testFixtureSnapshotRoundTrips() throws {
        let s = try XCTUnwrap(try fixtures().vehicle.latestSnapshot)
        let data = try s.serverJSON()
        XCTAssertEqual(try VehicleSnapshot(serverJSON: data), s)
        // Timestamps go back out as epoch milliseconds, the way the TypeScript logger wrote them.
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((object["timestamp"] as? NSNumber)?.int64Value, 1_796_074_181_779)
        XCTAssertEqual(object["onlineState"] as? String, "online")
        XCTAssertEqual(object["shiftState"] as? String, "P")
        XCTAssertEqual(object["chargingState"] as? String, "Disconnected")
    }

    func testEveryFieldRoundTrips() throws {
        var s = VehicleSnapshot(vin: testVIN, timestamp: ServerDate.fromMillis(1_796_074_181_779), onlineState: .online)
        s.shiftState = .drive; s.speedKmh = 88.5; s.powerKw = 42; s.odometerKm = 45_600.25; s.latitude = 37.4; s.longitude = -122.1
        s.heading = 90; s.elevationM = 12.5
        s.batteryLevel = 70; s.usableBatteryLevel = 69; s.ratedRangeKm = 290; s.idealRangeKm = 291; s.estimatedRangeKm = 250
        s.chargingState = .charging; s.chargeLimitSoc = 90; s.chargeEnergyAddedKwh = 3.5; s.chargerPowerKw = 150
        s.chargerVoltage = 400; s.chargerActualCurrent = 375; s.chargerPhases = 3; s.fastChargerPresent = true
        s.fastChargerType = "Supercharger"; s.minutesToFullCharge = 25; s.chargePortDoorOpen = true
        s.outsideTempC = -2.5; s.insideTempC = 19; s.isClimateOn = true; s.isPreconditioning = true; s.climateKeeperMode = "dog"
        s.locked = false; s.sentryMode = true; s.isUserPresent = true
        s.doorsOpen = DoorState(driverFront: true, passengerFront: false, driverRear: true, passengerRear: false, frontTrunk: true, rearTrunk: false)
        s.windowsOpen = true; s.tirePressureBar = TirePressures(frontLeft: 2.9, frontRight: 2.95, rearLeft: nil, rearRight: 3.0)
        s.softwareVersion = "2026.44.1"; s.softwareUpdateStatus = "downloading"; s.softwareUpdateDownloadPercent = 40
        s.config = VehicleConfig(model: .modelY, trimBadging: "74d", exteriorColor: "PearlWhite", wheelType: "Gemini19", optionCodes: ["MDLY", "PPSW"])
        XCTAssertEqual(try VehicleSnapshot(serverJSON: s.serverJSON()), s)
    }

    func testLenientSnapshot() throws {
        let s = try VehicleSnapshot(serverJSON: Data("""
        {"vin": "\(testVIN)", "timestamp": 1796074181779, "onlineState": "napping", "shiftState": "X",
         "chargingState": "Fooing", "batteryLevel": 81.0, "chargeLimitSoc": "90", "speedKmh": "fast",
         "doorsOpen": {"rearTrunk": true}, "tirePressureBar": null, "config": {"model": "roadster"},
         "somethingNew": {"nested": [1, 2, 3]}}
        """.utf8))
        XCTAssertEqual(s.onlineState, .online)
        XCTAssertNil(s.shiftState)
        XCTAssertNil(s.chargingState)
        XCTAssertEqual(s.batteryLevel, 81)
        XCTAssertEqual(s.chargeLimitSoc, 90)
        XCTAssertNil(s.speedKmh)
        XCTAssertEqual(s.doorsOpen, DoorState(rearTrunk: true))
        XCTAssertNil(s.tirePressureBar)
        XCTAssertEqual(s.config, VehicleConfig(model: .unknown))

        // Missing doorsOpen means shut; an ISO timestamp is read too.
        let minimal = try VehicleSnapshot(serverJSON: Data(#"{"vin": "V", "timestamp": "2026-11-30T21:29:41.779Z"}"#.utf8))
        XCTAssertEqual(minimal.doorsOpen, DoorState())
        XCTAssertEqual(minimal.timestamp.timeIntervalSince1970, 1_796_074_181.779, accuracy: 1e-6)
        XCTAssertEqual(minimal.onlineState, .online)

        // Without a timestamp it isn't a snapshot.
        XCTAssertThrowsError(try VehicleSnapshot(serverJSON: Data(#"{"vin": "V"}"#.utf8)))
    }

    func testABrokenSnapshotDoesNotLoseTheCar() throws {
        var v = try fixtureObject("vehicle")
        v["latest_snapshot"] = ["vin": testVIN, "batteryLevel": 50]   // no timestamp
        v["latest_place"] = ["address": "nowhere"]                    // no coordinates
        v["config"] = "not an object"
        let row = try decode(ServerVehicleRow.self, object: v)
        XCTAssertEqual(row.vin, testVIN)
        XCTAssertNil(row.latestSnapshot)
        XCTAssertNil(row.latestPlace)
        XCTAssertNil(row.config)
        XCTAssertEqual(row.latestState, "offline")
    }

    func testSnapshotWithoutVINTakesTheRowsVIN() throws {
        var v = try fixtureObject("vehicle")
        v["latest_snapshot"] = ["timestamp": 1_796_074_181_779]
        XCTAssertEqual(try decode(ServerVehicleRow.self, object: v).latestSnapshot?.vin, testVIN)
    }

    func testLegacyLogStoreCodingIsUnchanged() throws {
        // The on-device store still uses VehicleSnapshot's own Codable (dates as Foundation's default).
        let s = try XCTUnwrap(try fixtures().vehicle.latestSnapshot)
        XCTAssertEqual(try JSONDecoder().decode(VehicleSnapshot.self, from: JSONEncoder().encode(s)), s)
    }
}

// MARK: Places (geofences) and what the app writes

final class ServerGeofenceTests: XCTestCase {
    let tariff = Tariff(basis: .energyUsed, pricePerUnit: 0.32, sessionFee: 0.5,
                        windows: [.init(startMinute: 0, endMinute: 420, pricePerUnit: 0.12), .init(startMinute: 1380, endMinute: 360, pricePerUnit: 0.1)],
                        currencyCode: "USD")

    func testGeofenceWithTariffWindows() throws {
        let r = try decode(ServerGeofenceRow.self, """
        {"id": 3, "user_id": "00000000-0000-0000-0000-000000000001", "name": "Work", "latitude": 37.383745, "longitude": -122.132758,
         "radius_m": 120, "created_at": "2026-11-30T17:52:46.557918+00:00",
         "tariff": {"basis": "energyUsed", "pricePerUnit": 0.32, "sessionFee": 0.5, "currencyCode": "USD",
                    "windows": [{"startMinute": 0, "endMinute": 420, "pricePerUnit": 0.12}, {"startMinute": 1380, "endMinute": 360, "pricePerUnit": 0.1}]}}
        """)
        XCTAssertEqual(r.geofence, Geofence(id: 3, name: "Work", latitude: 37.383745, longitude: -122.132758, radiusM: 120, tariff: tariff))
        XCTAssertEqual(try roundTrip(r), r)
    }

    func testLenientTariff() throws {
        let r = try decode(ServerGeofenceRow.self, """
        {"id": 4, "name": "Supercharger", "latitude": 37.4, "longitude": -122.1, "radius_m": 80,
         "tariff": {"basis": "perKiss", "pricePerUnit": 0.48, "windows": [{"startMinute": 60}, {"startMinute": 0, "endMinute": 60, "pricePerUnit": 0.4}]}}
        """)
        XCTAssertEqual(r.tariff, Tariff(basis: .energyUsed, pricePerUnit: 0.48, sessionFee: 0,
                                        windows: [.init(startMinute: 0, endMinute: 60, pricePerUnit: 0.4)], currencyCode: "USD"))
        // A tariff without a price reads as no tariff, not a lost place.
        let noPrice = try decode(ServerGeofenceRow.self, #"{"id": 5, "name": "Gym", "latitude": 1, "longitude": 2, "radius_m": 50, "tariff": {"basis": "energyAdded"}}"#)
        XCTAssertNil(noPrice.tariff)
        XCTAssertEqual(noPrice.name, "Gym")
    }

    func testInsertRowNeverSendsTheID() throws {
        let place = Geofence(id: 4, name: "Home", latitude: 37.4012, longitude: -122.1012, radiusM: 50)
        let row = try jsonObject(ServerGeofenceWrite(geofence: place, userID: "00000000-0000-0000-0000-000000000001"))
        XCTAssertNil(row["id"])
        XCTAssertNil(row["created_at"])
        XCTAssertEqual(Set(row.keys), ["user_id", "name", "latitude", "longitude", "radius_m", "tariff"])
        XCTAssertEqual(row["user_id"] as? String, "00000000-0000-0000-0000-000000000001")
        XCTAssertEqual(row["name"] as? String, "Home")
        XCTAssertEqual(row["latitude"] as? Double, 37.4012)
        XCTAssertEqual(row["longitude"] as? Double, -122.1012)
        XCTAssertEqual(row["radius_m"] as? Double, 50)
        // No price is sent as null, so an update clears a removed price.
        XCTAssertTrue(row["tariff"] is NSNull)
    }

    func testWriteRowCarriesTheTariffInTheSitesShape() throws {
        let place = Geofence(name: "Work", latitude: 37.383745, longitude: -122.132758, radiusM: 120, tariff: tariff)
        let write = ServerGeofenceWrite(geofence: place, userID: "00000000-0000-0000-0000-000000000001")
        let row = try jsonObject(write)
        let t = try XCTUnwrap(row["tariff"] as? [String: Any])
        XCTAssertEqual(Set(t.keys), ["basis", "pricePerUnit", "sessionFee", "windows", "currencyCode"])
        XCTAssertEqual(t["basis"] as? String, "energyUsed")
        let windows = try XCTUnwrap(t["windows"] as? [[String: Any]])
        XCTAssertEqual(Set(windows[0].keys), ["startMinute", "endMinute", "pricePerUnit"])

        // What the server stores reads back as the same place.
        var stored = row
        stored["id"] = 9
        XCTAssertEqual(try decode(ServerGeofenceRow.self, object: stored).geofence,
                       Geofence(id: 9, name: "Work", latitude: 37.383745, longitude: -122.132758, radiusM: 120, tariff: tariff))
    }
}

// MARK: Car commands' history

final class ServerVehicleCommandTests: XCTestCase {
    func testFullAndPartialRows() throws {
        let full = try decode(ServerVehicleCommandRow.self, """
        {"id": 11, "user_id": "00000000-0000-0000-0000-000000000001", "vehicle_id": 2, "command": "set_temps",
         "params": {"celsius": 21.5}, "requested_at": "2026-11-30T21:00:00.25+00:00", "finished_at": "2026-11-30T21:00:03.5+00:00",
         "outcome": "not_paired", "detail": "Add TeslaLink's key to the car first.", "requests": 2}
        """)
        XCTAssertEqual(full.outcome, .notPaired)
        XCTAssertEqual(full.outcome.label, "Key not on the car")
        XCTAssertEqual(full.params?["celsius"]?.doubleValue, 21.5)
        XCTAssertEqual(full.vehicleID, 2)
        XCTAssertEqual(full.requests, 2)
        XCTAssertEqual(try XCTUnwrap(full.finishedAt).timeIntervalSince(full.requestedAt), 3.25, accuracy: 1e-6)
        XCTAssertEqual(try roundTrip(full), full)

        // The columns the server's own history query selects.
        let partial = try decode(ServerVehicleCommandRow.self, #"{"id": 12, "command": "door_lock", "outcome": "ok", "detail": null, "requested_at": "2026-11-30T21:05:00Z"}"#)
        XCTAssertEqual(partial.outcome, .ok)
        XCTAssertNil(partial.vehicleID)
        XCTAssertNil(partial.params)
        XCTAssertNil(partial.requests)

        // An outcome this build doesn't know may or may not have run.
        let future = try decode(ServerVehicleCommandRow.self, #"{"id": 13, "command": "honk_horn", "outcome": "queued", "requested_at": "2026-11-30T21:05:00Z"}"#)
        XCTAssertEqual(future.outcome, .maybe)
    }
}

// MARK: The Car screen's logic

final class ServerCarStatusTests: XCTestCase {
    let here = (lat: 37.401234, lon: -122.101234)

    func snapshot(lat: Double?, lon: Double?) -> VehicleSnapshot {
        var s = VehicleSnapshot(vin: testVIN, timestamp: ServerDate.fromMillis(1_796_074_181_779))
        s.latitude = lat
        s.longitude = lon
        return s
    }

    /// A point `meters` north of `here`.
    func north(_ meters: Double) -> (lat: Double, lon: Double) { (here.lat + meters / 111_195, here.lon) }

    func testCarStateWords() {
        XCTAssertEqual(ServerCarStatus.carState(nil), .online)
        XCTAssertEqual(ServerCarStatus.carState("start"), .online)
        XCTAssertEqual(ServerCarStatus.carState("something new"), .online)
        XCTAssertEqual(ServerCarStatus.carState("online"), .online)
        for kind in [StateRecord.Kind.driving, .charging, .updating, .asleep, .suspended, .offline] {
            XCTAssertEqual(ServerCarStatus.carState(kind.rawValue), kind)
        }
    }

    func testStatusWithoutARowOrAccount() throws {
        let none = ServerCarStatus(vin: testVIN, row: nil)
        XCTAssertEqual(none.state, .online)
        XCTAssertFalse(none.logging)
        XCTAssertNil(none.snapshot)
        XCTAssertNil(none.place)

        var row = try fixtures().vehicle
        row.accountID = nil
        XCTAssertFalse(row.carStatus.logging)
        row.accountID = "00000000-0000-0000-0000-000000000002"
        row.pollingEnabled = false
        XCTAssertFalse(row.carStatus.logging)
        row.latestPlace?.address = ""
        XCTAssertNil(row.carStatus.place)
        row.latestState = nil
        XCTAssertEqual(row.carStatus.state, .online)
    }

    func testAddressNear() {
        let place = ServerPlace(lat: here.lat, lon: here.lon, address: "12 Example Street, Springfield")
        let car = snapshot(lat: here.lat, lon: here.lon)
        XCTAssertEqual(ServerCarStatus.addressNear(car, place, meters: 200), place.address)
        let p500 = north(500)
        let away = snapshot(lat: p500.lat, lon: p500.lon)
        XCTAssertNil(ServerCarStatus.addressNear(away, place, meters: ServerCarStatus.parkedAddressRadiusM))
        XCTAssertEqual(ServerCarStatus.nearPlace(away, place), place.address)
        let p2900 = north(2900), p3100 = north(3100)
        XCTAssertEqual(ServerCarStatus.nearPlace(snapshot(lat: p2900.lat, lon: p2900.lon), place), place.address)
        XCTAssertNil(ServerCarStatus.nearPlace(snapshot(lat: p3100.lat, lon: p3100.lon), place))
        XCTAssertNil(ServerCarStatus.addressNear(nil, place, meters: 200))
        XCTAssertNil(ServerCarStatus.addressNear(snapshot(lat: nil, lon: nil), place, meters: 200))
        XCTAssertNil(ServerCarStatus.addressNear(car, nil, meters: 200))
    }

    func testWhereParked() throws {
        let f = try fixtures()
        let home = f.geofence.geofence
        let drives = [f.drive.drive(vin: testVIN), f.openDrive.drive(vin: testVIN)]
        let place = ServerPlace(lat: here.lat, lon: here.lon, address: "12 Example Street, Springfield")

        // Inside a named place.
        XCTAssertEqual(ServerCarStatus.whereParked(snapshot(lat: here.lat, lon: here.lon), fences: [home], drives: drives, place: place), "Home")
        // Not in a place: the address looked up within 200 m.
        let p150 = north(150)
        XCTAssertEqual(ServerCarStatus.whereParked(snapshot(lat: p150.lat, lon: p150.lon), fences: [home], drives: drives, place: place), place.address)
        // Too far from the address: where the last finished drive ended (here, a named place).
        let p900 = north(900)
        let far = snapshot(lat: p900.lat, lon: p900.lon)
        XCTAssertEqual(ServerCarStatus.whereParked(far, fences: [home], drives: drives, place: place), "Home")
        // Without the place, the street part of that drive's end address.
        XCTAssertEqual(ServerCarStatus.whereParked(far, fences: [], drives: drives, place: place), "12 Example Street, Springfield")
        XCTAssertNil(ServerCarStatus.whereParked(far, fences: [], drives: [f.openDrive.drive(vin: testVIN)], place: place))
        XCTAssertNil(ServerCarStatus.whereParked(nil, fences: [home], drives: [], place: nil))
    }

    func testPlaceName() {
        let fences = ServerCarStatus.fenceMap([Geofence(id: 1, name: "Home", latitude: 0, longitude: 0)])
        XCTAssertEqual(ServerCarStatus.placeName(geofenceID: 1, address: "12 Example Street, Springfield", fences: fences), "Home")
        XCTAssertEqual(ServerCarStatus.placeName(geofenceID: 2, address: "400 Sample Avenue, Springfield, CA 94000, USA", fences: fences),
                       "400 Sample Avenue, Springfield")
        XCTAssertEqual(ServerCarStatus.placeName(geofenceID: nil, address: nil, fences: fences), "Unknown place")
    }

    func testPlaceLabel() throws {
        var status = try fixtures().vehicle.carStatus
        let home = try fixtures().geofence.geofence
        XCTAssertEqual(status.placeLabel(fences: [home], drives: []), "Home")
        status.state = .driving
        XCTAssertEqual(status.placeLabel(fences: [home], drives: []), "12 Example Street, Springfield")
    }

    func testOpenDrivesAndChargesCountOnlyInTheirState() throws {
        let f = try fixtures()
        let closed = f.drive.drive(vin: testVIN)
        let open = f.openDrive.drive(vin: testVIN)
        var older = open
        older.id = 4
        older.startDate = open.startDate.addingTimeInterval(-86_400)

        var status = ServerCarStatus(vin: testVIN, state: .offline)
        XCTAssertNil(status.liveDrive(in: [closed, open]), "an open drive while offline is one the server hasn't closed yet")
        XCTAssertFalse(ServerCarStatus.driveIsLive(open, state: .offline))
        status.state = .driving
        XCTAssertEqual(status.liveDrive(in: [older, closed, open])?.id, 6)
        XCTAssertTrue(ServerCarStatus.driveIsLive(open, state: .driving))
        XCTAssertFalse(ServerCarStatus.driveIsLive(closed, state: .driving))
        XCTAssertNil(status.liveDrive(in: [closed]))

        let openCharge = try decode(ServerChargeRow.self, openChargeJSON).chargeSession(vin: testVIN)
        let closedCharge = try decode(ServerChargeRow.self, closedChargeJSON).chargeSession(vin: testVIN)
        XCTAssertNil(status.liveCharge(in: [openCharge]), "driving, so an open charge isn't charging now")
        XCTAssertFalse(ServerCarStatus.chargeIsLive(openCharge, state: .driving))
        status.state = .charging
        XCTAssertEqual(status.liveCharge(in: [closedCharge, openCharge])?.id, 8)
        XCTAssertTrue(ServerCarStatus.chargeIsLive(openCharge, state: .charging))
        XCTAssertNil(status.liveDrive(in: [open]))
    }
}
