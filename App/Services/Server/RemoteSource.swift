import Foundation
import Supabase
import TeslaLinkCore

/// What TeslaLink's server logged, read from Supabase with the signed-in person's session
/// (web/src/data/liveSource.ts). Row-level security limits every query to their own rows; the
/// server writes the history, people read it and edit their places.
actor RemoteSource: DataSource {
    private typealias Table = ServerRows.Table

    private let client: SupabaseClient
    /// The signed-in person (lower-case UUID), for writing places and filtering live updates.
    /// nil while signed out: reads come back empty under row-level security, writes are refused.
    let userID: String?

    /// The vehicles rows, in the order the cars were added; nil until read (or after `reload`).
    private var vehicleRows: [ServerVehicleRow]?
    private var channel: RealtimeChannelV2?
    private var listeners: [Task<Void, Never>] = []
    private var joining: Task<Void, Never>?

    init(client: SupabaseClient, userID: String?) {
        self.client = client
        self.userID = userID
    }

    /// Fails when the session can't be had (an expired token whose refresh failed). Without this the
    /// SDK sends such a request with only the publishable key, and row-level security quietly
    /// answers with no rows, which would read as "no cars" or an empty export instead of an error.
    private func requireSession() async throws {
        _ = try await client.auth.session
    }

    // MARK: Vehicles

    private func rows() async throws -> [ServerVehicleRow] {
        if let vehicleRows { return vehicleRows }
        try await requireSession()
        let response = try await client.from(Table.vehicles).select(ServerRows.vehicleColumns).order("created_at").execute()
        let rows = try ServerRows.decode([ServerVehicleRow].self, from: response.data)
        vehicleRows = rows
        return rows
    }

    private func vehicleID(_ vin: String) async throws -> Int64? {
        try await rows().first { $0.vin == vin }?.id
    }

    private func vin(ofVehicle id: Int64) async throws -> String {
        try await rows().first { $0.id == id }?.vin ?? ""
    }

    func vehicles() async throws -> [Vehicle] {
        try await rows().map(\.vehicle)
    }

    func status(vin: String) async throws -> ServerCarStatus {
        ServerCarStatus(vin: vin, row: try await rows().first { $0.vin == vin })
    }

    // MARK: History

    /// All rows of a query, a page at a time (PostgREST returns at most 1,000 per request).
    private func all<Row: Decodable>(_ type: Row.Type, limit: Int?,
                                     _ build: (_ from: Int, _ to: Int) -> PostgrestTransformBuilder) async throws -> [Row] {
        try await requireSession()
        let limit = limit ?? .max
        var out: [Row] = []
        var from = 0
        while out.count < limit {
            let response = try await build(from, from + ServerRows.pageSize - 1).execute()
            let page = try ServerRows.decode([Row].self, from: response.data)
            out += page
            if page.count < ServerRows.pageSize { break }
            from += ServerRows.pageSize
        }
        return Array(out.prefix(limit))
    }

    /// A per-car history table between `query`'s dates, ordered by start date.
    private func history<Row: Decodable>(_ type: Row.Type, table: String, vehicleID: Int64, query: RangeQuery,
                                         newestFirst: Bool) async throws -> [Row] {
        try await all(type, limit: query.limit) { a, b in
            var q = client.from(table).select().eq("vehicle_id", value: Int(vehicleID))
            if let from = query.from { q = q.gte("start_date", value: ServerDate.string(from: from)) }
            if let to = query.to { q = q.lt("start_date", value: ServerDate.string(from: to)) }
            return q.order("start_date", ascending: !newestFirst).range(from: a, to: b)
        }
    }

    func drives(vin: String, query: RangeQuery) async throws -> [Drive] {
        guard let id = try await vehicleID(vin) else { return [] }
        return try await history(ServerDriveRow.self, table: Table.drives, vehicleID: id, query: query, newestFirst: true)
            .map { $0.drive(vin: vin) }
    }

    func drive(id: RecordID) async throws -> Drive? {
        try await requireSession()
        let response = try await client.from(Table.drives).select().eq("id", value: Int(id)).limit(1).execute()
        guard let row = try ServerRows.decode([ServerDriveRow].self, from: response.data).first else { return nil }
        return row.drive(vin: try await vin(ofVehicle: row.vehicleID))
    }

    func positions(driveID: RecordID) async throws -> [Position] {
        let rows = try await all(ServerPositionRow.self, limit: nil) { a, b in
            client.from(Table.positions).select().eq("drive_id", value: Int(driveID)).order("ts").range(from: a, to: b)
        }
        guard let first = rows.first else { return [] }
        let vin = try await vin(ofVehicle: first.vehicleID)
        return rows.map { $0.position(vin: vin) }
    }

    func charges(vin: String, query: RangeQuery) async throws -> [ChargeSession] {
        guard let id = try await vehicleID(vin) else { return [] }
        return try await history(ServerChargeRow.self, table: Table.charges, vehicleID: id, query: query, newestFirst: true)
            .map { $0.chargeSession(vin: vin) }
    }

    func charge(id: RecordID) async throws -> ChargeSession? {
        try await requireSession()
        let response = try await client.from(Table.charges).select().eq("id", value: Int(id)).limit(1).execute()
        guard let row = try ServerRows.decode([ServerChargeRow].self, from: response.data).first else { return nil }
        return row.chargeSession(vin: try await vin(ofVehicle: row.vehicleID))
    }

    func samples(chargeID: RecordID) async throws -> [ChargeSample] {
        try await all(ServerChargeSampleRow.self, limit: nil) { a, b in
            client.from(Table.chargeSamples).select().eq("charge_id", value: Int(chargeID)).order("ts").range(from: a, to: b)
        }
        .map(\.chargeSample)
    }

    func states(vin: String, query: RangeQuery) async throws -> [StateRecord] {
        guard let id = try await vehicleID(vin) else { return [] }
        return try await history(ServerStateRow.self, table: Table.states, vehicleID: id, query: query, newestFirst: false)
            .map { $0.stateRecord(vin: vin) }
    }

    // MARK: Places

    func geofences() async throws -> [Geofence] {
        try await requireSession()
        let response = try await client.from(Table.geofences).select().order("name").execute()
        return try ServerRows.decode([ServerGeofenceRow].self, from: response.data).map(\.geofence)
    }

    func saveGeofence(_ geofence: Geofence) async throws -> Geofence {
        guard let userID else { throw UserFacingError("Sign in to save places.") }
        try await requireSession()
        let row = ServerGeofenceWrite(geofence: geofence, userID: userID)
        let response = if let id = geofence.id {
            try await client.from(Table.geofences).update(row).eq("id", value: Int(id)).select().single().execute()
        } else {
            try await client.from(Table.geofences).insert(row).select().single().execute()
        }
        return try ServerRows.decode(ServerGeofenceRow.self, from: response.data).geofence
    }

    func deleteGeofence(id: RecordID) async throws {
        try await requireSession()
        try await client.from(Table.geofences).delete().eq("id", value: Int(id)).execute()
    }

    // MARK: Export

    func exportJSON() async throws -> Data {
        let tables = [Table.vehicles, Table.geofences, Table.drives, Table.positions, Table.charges, Table.chargeSamples,
                      Table.states, Table.softwareUpdates]
        var out: [String: ServerJSONValue] = ["exportedAt": .string(ServerDate.string(from: Date()))]
        for table in tables {
            let rows = try await all(ServerJSONValue.self, limit: nil) { a, b in
                client.from(table).select(table == Table.vehicles ? ServerRows.vehicleColumns : "*").order("id").range(from: a, to: b)
            }
            out[table] = .array(rows)
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return try encoder.encode(out)
    }

    // MARK: Live updates

    func reload() async {
        vehicleRows = nil
    }

    /// Listens for the server's writes to the person's cars, drives and charges (the tables in the
    /// `supabase_realtime` publication). Each change also drops the cached vehicles rows. Returns at
    /// once: the channel joins in the background, and a failed join is tried again on the next start.
    func start(onChange: @escaping @Sendable () -> Void) async {
        guard let userID, channel == nil else { return }
        // A name of its own each time: the client hands back an existing channel with the same
        // name, and the last one may still be on its way out.
        let channel = client.channel("teslalink-\(userID)-\(UUID().uuidString.prefix(8))")
        self.channel = channel
        // Streams are registered before subscribing, or the first changes are missed.
        let streams = [Table.vehicles, Table.drives, Table.charges].map { table in
            channel.postgresChange(AnyAction.self, schema: "public", table: table, filter: .eq("user_id", value: userID))
        }
        listeners = streams.map { stream in
            Task { [weak self] in
                for await _ in stream {
                    await self?.reload()
                    onChange()
                }
            }
        }
        joining = Task { [weak self] in
            do {
                try await channel.subscribeWithError()
            } catch {
                // Without live updates the app still reloads when it comes to the front.
                await self?.dropChannel(channel)
            }
        }
    }

    func stop() async {
        joining?.cancel()
        joining = nil
        guard let channel else { return }
        await dropChannel(channel)
    }

    private func dropChannel(_ dropped: RealtimeChannelV2) async {
        guard channel === dropped else { return }
        listeners.forEach { $0.cancel() }
        listeners = []
        channel = nil
        await client.removeChannel(dropped)
    }
}
