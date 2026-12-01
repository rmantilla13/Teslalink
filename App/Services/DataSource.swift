import Foundation
import TeslaLinkCore

/// A window of history to read. nil bounds are open; nil `limit` reads everything.
struct RangeQuery: Sendable, Equatable {
    var from: Date?
    var to: Date?
    var limit: Int?

    init(from: Date? = nil, to: Date? = nil, limit: Int? = nil) {
        self.from = from
        self.to = to
        self.limit = limit
    }
}

/// What the screens read, wherever it comes from (web/src/data/source.ts `DataSource`):
///
/// - `RemoteSource`: what TeslaLink's server logged, read from Supabase with the signed-in
///   person's session (row-level security keeps it to their own rows).
/// - `DemoSource`: the simulated car and its generated history, on the phone, offline.
///
/// History is newest first (drives, charges) or oldest first (positions, samples, states), as on
/// the website. People can't change logged history; they can only edit their places.
protocol DataSource: AnyObject, Sendable {
    /// The cars, in the order they were added.
    func vehicles() async throws -> [Vehicle]
    /// How the car is doing (state, latest snapshot, place). A car that isn't in the list gets an
    /// empty status: online, no snapshot, not logging.
    func status(vin: String) async throws -> ServerCarStatus

    func drives(vin: String, query: RangeQuery) async throws -> [Drive]
    func drive(id: RecordID) async throws -> Drive?
    /// A drive's route, oldest first.
    func positions(driveID: RecordID) async throws -> [Position]

    func charges(vin: String, query: RangeQuery) async throws -> [ChargeSession]
    func charge(id: RecordID) async throws -> ChargeSession?
    /// A charging session's readings, oldest first.
    func samples(chargeID: RecordID) async throws -> [ChargeSample]

    /// Stretches of time in one state (driving, asleep...), oldest first.
    func states(vin: String, query: RangeQuery) async throws -> [StateRecord]

    /// Places the person named (Home, Work), by name.
    func geofences() async throws -> [Geofence]
    /// Adds a place (no `id`) or changes one; returns it as saved.
    func saveGeofence(_ geofence: Geofence) async throws -> Geofence
    func deleteGeofence(id: RecordID) async throws

    /// Everything readable, as one JSON document to share.
    func exportJSON() async throws -> Data

    /// Forgets cached rows, so the next read is fresh.
    func reload() async
    /// Starts live updates (the server's realtime changes, or the simulated car); `onChange` runs
    /// whenever new data may exist. Returns promptly (connecting carries on in the background).
    /// Calling it again while running does nothing.
    func start(onChange: @escaping @Sendable () -> Void) async
    /// Stops live updates (the app went to the background, signed out or switched source).
    func stop() async
}

// The labels the screens use.
extension DataSource {
    func drives(vin: String, from: Date? = nil, to: Date? = nil, limit: Int? = nil) async throws -> [Drive] {
        try await drives(vin: vin, query: RangeQuery(from: from, to: to, limit: limit))
    }

    func charges(vin: String, from: Date? = nil, to: Date? = nil, limit: Int? = nil) async throws -> [ChargeSession] {
        try await charges(vin: vin, query: RangeQuery(from: from, to: to, limit: limit))
    }

    func states(vin: String, from: Date? = nil, to: Date? = nil) async throws -> [StateRecord] {
        try await states(vin: vin, query: RangeQuery(from: from, to: to))
    }

    func vehicle(vin: String) async throws -> Vehicle? {
        try await vehicles().first { $0.vin == vin }
    }

    /// The newest charge without an end. Whether it's charging *now* depends on the car's state:
    /// see `ServerCarStatus.liveCharge(in:)`.
    func openCharge(vin: String) async throws -> ChargeSession? {
        try await charges(vin: vin, limit: 20).filter(\.isOpen).max { $0.startDate < $1.startDate }
    }

    /// Place names by id, for drive and charge rows.
    func placeNames() async throws -> [RecordID: String] {
        Dictionary(try await geofences().compactMap { g in g.id.map { ($0, g.name) } }, uniquingKeysWith: { first, _ in first })
    }
}

/// Nothing to read: signed out, or a build that doesn't know its server.
actor EmptySource: DataSource {
    func vehicles() async throws -> [Vehicle] { [] }
    func status(vin: String) async throws -> ServerCarStatus { ServerCarStatus(vin: vin, row: nil) }
    func drives(vin: String, query: RangeQuery) async throws -> [Drive] { [] }
    func drive(id: RecordID) async throws -> Drive? { nil }
    func positions(driveID: RecordID) async throws -> [Position] { [] }
    func charges(vin: String, query: RangeQuery) async throws -> [ChargeSession] { [] }
    func charge(id: RecordID) async throws -> ChargeSession? { nil }
    func samples(chargeID: RecordID) async throws -> [ChargeSample] { [] }
    func states(vin: String, query: RangeQuery) async throws -> [StateRecord] { [] }
    func geofences() async throws -> [Geofence] { [] }
    func saveGeofence(_ geofence: Geofence) async throws -> Geofence { throw UserFacingError("Sign in to save places.") }
    func deleteGeofence(id: RecordID) async throws { throw UserFacingError("Sign in to change places.") }
    func exportJSON() async throws -> Data { Data("{}".utf8) }
    func reload() async {}
    func start(onChange: @escaping @Sendable () -> Void) async {}
    func stop() async {}
}
