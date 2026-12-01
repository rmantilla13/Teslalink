import XCTest
@testable import TeslaLinkCore

// The server's drive tracking rules (web/src/core/analytics.ts, models.ts), as the app reads them:
// the estimated-start and estimated-energy flags, what counts towards a period's efficiency and
// time, battery health and parked drain.

private let vin = "5YJ3E1EA0TEST0001"

final class DriveModelTests: XCTestCase {
    let t0 = Date(timeIntervalSince1970: 1_796_000_000)

    func testLocalCodingRoundTripsEveryField() throws {
        var d = Drive(id: 7, vin: vin, startDate: t0, isInferred: true)
        d.endDate = t0.addingTimeInterval(900)
        d.startLatitude = 1; d.startLongitude = 2; d.endLatitude = 3; d.endLongitude = 4
        d.startAddress = "1 Test Road"; d.endAddress = "2 Test Road"
        d.startGeofenceID = 1; d.endGeofenceID = 2
        d.distanceKm = 12.5; d.durationMin = 15
        d.startOdometerKm = 1000; d.endOdometerKm = 1012.5
        d.startBatteryLevel = 80; d.endBatteryLevel = 77
        d.startRatedRangeKm = 350; d.endRatedRangeKm = 335
        d.speedMaxKmh = 110; d.powerMaxKw = 90; d.powerMinKw = -40
        d.ascentM = 12; d.descentM = 8
        d.outsideTempAvgC = 18; d.insideTempAvgC = 21
        d.energyUsedKwh = 1.9
        d.startEstimated = true; d.energyEstimated = true
        d.routePreview = [RoutePoint(lat: 1, lon: 2), RoutePoint(lat: 3, lon: 4)]
        XCTAssertEqual(try JSONDecoder().decode(Drive.self, from: JSONEncoder().encode(d)), d)
    }

    func testDriveStoredBeforeTheFlagsReadsThemAsFalse() throws {
        // The demo keeps its drives on the device, written before these keys existed.
        var d = Drive(id: 3, vin: vin, startDate: t0)
        d.startEstimated = true; d.energyEstimated = true
        var object = try XCTUnwrap(try JSONSerialization.jsonObject(with: JSONEncoder().encode(d)) as? [String: Any])
        XCTAssertEqual(object["startEstimated"] as? Bool, true)
        object["startEstimated"] = nil
        object["energyEstimated"] = nil
        let legacy = try JSONDecoder().decode(Drive.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertFalse(legacy.startEstimated)
        XCTAssertFalse(legacy.energyEstimated)
        XCTAssertEqual(legacy.id, 3)
        XCTAssertEqual(legacy.startDate, t0)
    }

    func testDriveSavedInTheLocalStoreKeepsItsFlags() async throws {
        let store = try LogStore.inMemory()
        var d = Drive(vin: vin, startDate: t0)
        d.startEstimated = true
        let saved = try await store.save(d)
        let read = try await store.drive(id: try XCTUnwrap(saved.id))
        XCTAssertEqual(read?.startEstimated, true)
        XCTAssertEqual(read?.energyEstimated, false)
    }

    func testEfficiencyNeedsAKilometre() {
        var d = Drive(vin: vin, startDate: t0)
        d.energyUsedKwh = 0.1; d.distanceKm = 0.8
        XCTAssertNil(d.efficiencyWhPerKm, "a parking move's rated km rounds the figure into nonsense")
        d.distanceKm = 1
        XCTAssertEqual(try XCTUnwrap(d.efficiencyWhPerKm), 100, accuracy: 1e-9)
    }

    func testInferredDriveHasNoAverageSpeed() {
        var d = Drive(vin: vin, startDate: t0, isInferred: true)
        d.distanceKm = 7; d.durationMin = 980 // the whole overnight window, from an older row
        XCTAssertNil(d.averageSpeedKmh)
        d.isInferred = false
        d.durationMin = 0
        XCTAssertNil(d.averageSpeedKmh)
        d.durationMin = nil
        XCTAssertNil(d.averageSpeedKmh)
        d.durationMin = 10.5
        XCTAssertEqual(try XCTUnwrap(d.averageSpeedKmh), 40, accuracy: 1e-9)
    }

    func testSummarizerStoresNoElevationWithoutReadings() {
        // The Fleet API never reports elevation: ascent is unknown, not zero.
        let ps = (0..<5).map { i in
            Position(vin: vin, timestamp: t0.addingTimeInterval(Double(i) * 15), latitude: 10 + Double(i) * 0.001, longitude: 20,
                     speedKmh: 40, odometerKm: 1000 + Double(i) * 0.2, batteryLevel: 80, ratedRangeKm: 350 - Double(i) * 0.3)
        }
        let d = DriveSummarizer.summarize(Drive(vin: vin, startDate: t0), positions: ps, efficiencyKwhPerKm: 0.131)
        XCTAssertNil(d.ascentM)
        XCTAssertNil(d.descentM)
    }
}

final class PeriodRulesTests: XCTestCase {
    let t0 = Date(timeIntervalSince1970: 1_796_000_000)

    private func drive(km: Double?, minutes: Double?, kwh: Double?, inferred: Bool = false) -> Drive {
        var d = Drive(vin: vin, startDate: t0, isInferred: inferred)
        d.endDate = t0.addingTimeInterval(600)
        d.distanceKm = km; d.durationMin = minutes; d.energyUsedKwh = kwh
        return d
    }

    func testPeriodStatsCountOnlyFollowedDrivesForEfficiencyAndTime() {
        let drives = [
            drive(km: 10, minutes: 15, kwh: 1.5),
            // An older inferred row: the whole overnight window as its duration, with range-based energy.
            drive(km: 7, minutes: 980, kwh: 1.0, inferred: true),
            // A parking move: real time, but too short for its energy to mean anything.
            drive(km: 0.4, minutes: 16, kwh: 0.1),
            // No consumption figure yet: distance and time, no energy.
            drive(km: 5, minutes: 9, kwh: nil),
        ]
        let s = PeriodStats(drives: drives, charges: [])
        XCTAssertEqual(s.driveCount, 4)
        XCTAssertEqual(s.distanceKm, 22.4, accuracy: 1e-9, "the odometer moved that far, inferred drives included")
        XCTAssertEqual(s.drivingHours, 40.0 / 60, accuracy: 1e-9, "an inferred drive's window isn't time behind the wheel")
        XCTAssertEqual(s.energyUsedKwh, 2.6, accuracy: 1e-9)
        XCTAssertEqual(s.energyDistanceKm, 10, accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(s.efficiencyWhPerKm), 150, accuracy: 1e-9)
    }

    func testPeriodEfficiencyNeedsAKilometreWithEnergy() {
        let s = PeriodStats(drives: [drive(km: 0.4, minutes: 3, kwh: 0.1), drive(km: 30, minutes: 25, kwh: nil)], charges: [])
        XCTAssertEqual(s.energyDistanceKm, 0)
        XCTAssertNil(s.efficiencyWhPerKm)
        XCTAssertNil(PeriodStats().efficiencyWhPerKm)
    }

    func testHealthNeedsFourPointsAndSeparateWindows() {
        func series(_ ranges: [Double]) -> [DegradationEstimator.Point] {
            ranges.enumerated().map { i, r in .init(date: t0.addingTimeInterval(Double(i) * 86_400), rangeAt100Km: r, capacityKwh: nil) }
        }
        XCTAssertNil(DegradationEstimator.healthPercent(series([440, 430, 420])))
        // Two first points against two last ones: (380, 390) over (400, 410), not every point against itself.
        XCTAssertEqual(try XCTUnwrap(DegradationEstimator.healthPercent(series([400, 410, 380, 390]))), 385.0 / 405 * 100, accuracy: 1e-9)
        // A long history still uses five points at each end.
        let long = series([400, 400, 400, 400, 400, 390, 390, 380, 380, 380, 380, 380])
        XCTAssertEqual(try XCTUnwrap(DegradationEstimator.healthPercent(long)), 95, accuracy: 1e-9)
    }

    private func stop(hours: Double) -> [Drive] {
        var a = Drive(vin: vin, startDate: t0); a.endDate = t0.addingTimeInterval(600)
        a.endRatedRangeKm = 300; a.endBatteryLevel = 70
        var b = Drive(vin: vin, startDate: t0.addingTimeInterval(600 + hours * 3600)); b.endDate = b.startDate.addingTimeInterval(600)
        b.startRatedRangeKm = 297; b.startBatteryLevel = 69
        return [a, b]
    }

    func testParkingSkipsShortStopsByDefault() {
        XCTAssertTrue(VampireDrainAnalyzer.periods(drives: stop(hours: 2), charges: [], efficiencyKwhPerKm: nil).isEmpty)
        XCTAssertEqual(VampireDrainAnalyzer.periods(drives: stop(hours: 2), charges: [], efficiencyKwhPerKm: nil, minHours: 1).count, 1)
        XCTAssertEqual(VampireDrainAnalyzer.periods(drives: stop(hours: 3), charges: [], efficiencyKwhPerKm: nil).count, 1)
    }

    func testParkingSleepIsUnknownWhenNoStateCoversTheStop() throws {
        let drives = stop(hours: 10)
        let parkedFrom = try XCTUnwrap(drives[0].endDate)
        // States exist, but only from long before: older history says nothing about this stop.
        let before = [StateRecord(vin: vin, kind: .online, startDate: t0.addingTimeInterval(-86_400), endDate: t0.addingTimeInterval(-3600))]
        XCTAssertNil(try XCTUnwrap(VampireDrainAnalyzer.periods(drives: drives, charges: [], states: before, efficiencyKwhPerKm: nil).first).asleepFraction)
        XCTAssertNil(try XCTUnwrap(VampireDrainAnalyzer.periods(drives: drives, charges: [], efficiencyKwhPerKm: nil).first).asleepFraction)

        // Covered: awake for the first 4 hours, then offline (how these cars sleep).
        let covered = [
            StateRecord(vin: vin, kind: .online, startDate: parkedFrom, endDate: parkedFrom.addingTimeInterval(4 * 3600)),
            StateRecord(vin: vin, kind: .offline, startDate: parkedFrom.addingTimeInterval(4 * 3600), endDate: nil),
        ]
        let p = try XCTUnwrap(VampireDrainAnalyzer.periods(drives: drives, charges: [], states: covered, efficiencyKwhPerKm: nil).first)
        XCTAssertEqual(try XCTUnwrap(p.asleepFraction), 0.6, accuracy: 1e-9)

        // Covered but awake throughout: kept awake, which is known.
        let awake = [StateRecord(vin: vin, kind: .online, startDate: parkedFrom, endDate: nil)]
        XCTAssertEqual(try XCTUnwrap(VampireDrainAnalyzer.periods(drives: drives, charges: [], states: awake, efficiencyKwhPerKm: nil).first).asleepFraction, 0)
    }
}

final class EstimatorParityTests: XCTestCase {
    let t0 = Date(timeIntervalSince1970: 1_796_000_000)

    private func charge(id: RecordID?, kwh: Double, km: Double, dc: Bool = false) -> ChargeSession {
        var c = ChargeSession(id: id, vin: vin, startDate: t0)
        c.endDate = t0.addingTimeInterval(3600)
        c.durationMin = 60; c.startBatteryLevel = 50; c.endBatteryLevel = 80; c.energyAddedKwh = kwh
        c.startRatedRangeKm = 200; c.endRatedRangeKm = 200 + km
        if dc { c.fastChargerType = "Tesla" }
        return c
    }

    private func sample(_ minutes: Double, soc: Int, range: Double, added: Double) -> ChargeSample {
        ChargeSample(sessionID: 1, timestamp: t0.addingTimeInterval(minutes * 60), batteryLevel: soc, ratedRangeKm: range, chargeEnergyAddedKwh: added)
    }

    func testCounterIncreaseSurvivesResets() {
        XCTAssertEqual(EfficiencyEstimator.counterIncrease([]), 0)
        XCTAssertEqual(EfficiencyEstimator.counterIncrease([4]), 0)
        // Grows 5 + 5, restarts from zero to 2, grows 4, then the unplug reset to 0 adds nothing.
        XCTAssertEqual(EfficiencyEstimator.counterIncrease([0, 5, 10, 2, 6, 0]), 16, accuracy: 1e-9)
    }

    func testDCFastChargesGiveNoRatio() {
        XCTAssertNil(EfficiencyEstimator.ratio(charge(id: 1, kwh: 13.1, km: 100, dc: true)))
        XCTAssertEqual(try XCTUnwrap(EfficiencyEstimator.ratio(charge(id: 1, kwh: 13.1, km: 100))), 0.131, accuracy: 1e-12)
    }

    func testRatioFromReadingsStopsAt95Percent() throws {
        let s = [
            sample(0, soc: 50, range: 200, added: 0),
            sample(60, soc: 70, range: 260, added: 8),
            sample(120, soc: 94, range: 332, added: 17.6),
            // Above 95% the pack balances: energy goes in without range to show for it.
            sample(180, soc: 98, range: 344, added: 21),
        ]
        // Out of order on purpose: readings are sorted by time first.
        let r = try XCTUnwrap(EfficiencyEstimator.ratio(charge(id: 1, kwh: 99, km: 1), samples: s.reversed()))
        XCTAssertEqual(r, 17.6 / 132, accuracy: 1e-12, "the readings win over the session totals")
    }

    func testRatioFromReadingsNeedsTenPercent() {
        let s = [sample(0, soc: 50, range: 200, added: 0), sample(30, soc: 58, range: 224, added: 3.1)]
        XCTAssertNil(EfficiencyEstimator.ratio(charge(id: 1, kwh: 13.1, km: 100), samples: s))
        // Without readings the session's totals are judged as before.
        XCTAssertNotNil(EfficiencyEstimator.ratio(charge(id: 1, kwh: 13.1, km: 100), samples: []))
    }

    func testEstimateUsesReadingsAndLeavesOutDC() throws {
        // Three AC charges at 0.131 kWh per rated km by their readings (their totals say otherwise),
        // and three DC charges at 0.1 that would win a tie if they counted.
        var charges = (1...3).map { charge(id: RecordID($0), kwh: 20, km: 100) }
        charges += (4...6).map { charge(id: RecordID($0), kwh: 10, km: 100, dc: true) }
        let readings = [sample(0, soc: 40, range: 150, added: 0), sample(90, soc: 63, range: 250, added: 13.1)]
        let samples = Dictionary(uniqueKeysWithValues: (1...3).map { (RecordID($0), readings) })
        let r = try XCTUnwrap(EfficiencyEstimator.estimate(from: charges, samples: samples))
        XCTAssertEqual(r.kwhPerKm, 0.131)
        XCTAssertEqual(r.confirmations, 3)
        // Totals only: the AC charges' 0.2 still beats the left-out DC ones.
        XCTAssertEqual(EfficiencyEstimator.estimate(from: charges)?.kwhPerKm, 0.2)
    }
}
