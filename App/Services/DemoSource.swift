import Foundation
import TeslaLinkCore

/// Demo mode: a simulated car with a month of generated history, on the phone and offline. The
/// on-device logger survives only to drive this car (its charge in progress, its readings), so
/// simulator screenshots show a living car without a server or a Tesla account.
actor DemoSource: DataSource {
    private let store: LogStore
    /// The seeded history and the logger polling the simulated car, made once.
    private var setup: Task<VehicleLogger, Error>?
    private var loop: Task<Void, Never>?

    init() {
        store = Self.openStore()
    }

    /// The demo starts from a fresh file each launch. Its simulated charge is logged like a real
    /// one, so a kept file gained another finished session on every launch, and the seeded
    /// history (30 days ending "now") went stale.
    private static func openStore() -> LogStore {
        let folder = URL.applicationSupportDirectory.appending(path: "TeslaLink", directoryHint: .isDirectory)
        let files = FileManager.default
        try? files.createDirectory(at: folder, withIntermediateDirectories: true)
        // Earlier demo files go, with their -wal and -shm. The new one gets a name of its own: SQLite
        // deletes a store's -wal and -shm by name when it closes, and an earlier store can still be open.
        for name in (try? files.contentsOfDirectory(atPath: folder.path)) ?? [] where name.hasPrefix("demo") {
            try? files.removeItem(at: folder.appending(path: name))
        }
        let url = folder.appending(path: "demo-\(UUID().uuidString).sqlite")
        do {
            return try LogStore(path: url.path)
        } catch {
            fatalError("Couldn't open the demo database: \(error)")
        }
    }

    private func logger() async throws -> VehicleLogger {
        if let setup { return try await setup.value }
        let store = store
        let task = Task<VehicleLogger, Error> {
            try await DemoData.seed(store)
            var fast = LoggerSettings()
            fast.chargingInterval = 5
            fast.onlineInterval = 10
            fast.drivingInterval = 5
            let car = await DemoCar(store: store)
            return await VehicleLogger(vin: DemoData.vin, source: car, store: store, settings: fast)
        }
        setup = task
        return try await task.value
    }

    /// Reads the simulated car now (pull to refresh).
    func pollNow() async {
        guard let logger = try? await logger() else { return }
        await logger.poll(force: true)
        await keepConfigCurrent(logger)
    }

    /// Paint, wheels and model from the latest reading, for the car picture.
    private func keepConfigCurrent(_ logger: VehicleLogger) async {
        guard let config = await logger.latest?.config,
              var car = try? await store.vehicle(vin: DemoData.vin), car.config != config else { return }
        car.config = config
        try? await store.upsert(car)
    }

    // MARK: DataSource

    func vehicles() async throws -> [Vehicle] {
        _ = try await logger()
        return try await store.vehicles()
    }

    func status(vin: String) async throws -> ServerCarStatus {
        let logger = try await logger()
        guard vin == DemoData.vin else { return ServerCarStatus(vin: vin, row: nil) }
        let snapshot = await logger.latest
        return ServerCarStatus(vin: vin,
                               state: await logger.state.kind ?? .online,
                               snapshot: snapshot,
                               updatedAt: snapshot?.timestamp,
                               // The server's words: the blocker's label in lower case.
                               sleepBlocker: await logger.sleepBlocker?.label.lowercased(),
                               nextPollAt: await logger.nextDueDate,
                               pollError: await logger.lastError,
                               logging: true)
    }

    func drives(vin: String, query: RangeQuery) async throws -> [Drive] {
        _ = try await logger()
        return try await store.drives(vin: vin, from: query.from ?? .distantPast, to: query.to ?? .distantFuture,
                                      limit: query.limit ?? 10_000)
    }

    func drive(id: RecordID) async throws -> Drive? { try await store.drive(id: id) }

    func positions(driveID: RecordID) async throws -> [Position] { try await store.positions(driveID: driveID) }

    func charges(vin: String, query: RangeQuery) async throws -> [ChargeSession] {
        _ = try await logger()
        return try await store.charges(vin: vin, from: query.from ?? .distantPast, to: query.to ?? .distantFuture,
                                       limit: query.limit ?? 10_000)
    }

    func charge(id: RecordID) async throws -> ChargeSession? { try await store.charge(id: id) }

    func samples(chargeID: RecordID) async throws -> [ChargeSample] { try await store.samples(sessionID: chargeID) }

    func states(vin: String, query: RangeQuery) async throws -> [StateRecord] {
        _ = try await logger()
        let all = try await store.states(vin: vin, from: query.from ?? .distantPast, to: query.to ?? .distantFuture)
        return query.limit.map { Array(all.prefix($0)) } ?? all
    }

    func geofences() async throws -> [Geofence] {
        _ = try await logger()
        return try await store.geofences()
    }

    func saveGeofence(_ geofence: Geofence) async throws -> Geofence { try await store.save(geofence) }

    func deleteGeofence(id: RecordID) async throws { try await store.deleteGeofence(id: id) }

    func exportJSON() async throws -> Data { try await store.exportJSON() }

    func reload() async {}

    func start(onChange: @escaping @Sendable () -> Void) async {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            guard let self, let logger = try? await self.logger() else { return }
            // The seeded history is there now: show it before the first reading.
            onChange()
            var last: ServerCarStatus?
            while !Task.isCancelled {
                await logger.poll(force: last == nil)
                await self.keepConfigCurrent(logger)
                let now = try? await self.status(vin: DemoData.vin)
                if now != last {
                    last = now
                    onChange()
                }
                let wait = min(max(await logger.nextDueDate.timeIntervalSinceNow, 1), 10)
                try? await Task.sleep(for: .seconds(wait))
            }
        }
    }

    func stop() async {
        loop?.cancel()
        loop = nil
    }
}
