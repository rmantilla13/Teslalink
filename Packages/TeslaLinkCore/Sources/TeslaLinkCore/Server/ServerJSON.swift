import Foundation

/// Where the server's rows live and how to read them.
///
/// Every row type here decodes its own timestamps (from ISO text, or epoch milliseconds inside the
/// logger's JSON) and never asks the decoder for a `Date`, so any `JSONDecoder` works, whatever its
/// date or key strategy. Keep the key strategy at its default: the row types spell out snake_case.
public enum ServerRows {
    /// Table names in TeslaLink's Supabase schema (web/supabase/migrations).
    public enum Table {
        public static let vehicles = "vehicles"
        public static let drives = "drives"
        public static let positions = "positions"
        public static let charges = "charges"
        public static let chargeSamples = "charge_samples"
        public static let states = "states"
        public static let geofences = "geofences"
        public static let vehicleCommands = "vehicle_commands"
        public static let softwareUpdates = "software_updates"
    }

    /// The vehicles columns the site selects (web/src/data/liveSource.ts `VEHICLE_COLUMNS`). The
    /// row also holds the poller's lease and checkpoint, which are noisy and not for people.
    public static let vehicleColumns = "id,user_id,vin,display_name,config,efficiency_kwh_per_km,latest_state,latest_snapshot,last_seen_at,sleep_blocker,poll_error,polling_enabled,next_poll_at,created_at,latest_place,account_id"

    /// PostgREST returns at most this many rows per request by default: page with `range`.
    public static let pageSize = 1000

    /// A plain decoder for these rows (no date or key strategy needed).
    public static func makeDecoder() -> JSONDecoder { JSONDecoder() }

    /// A plain encoder. Rows encode their dates as ISO text themselves.
    public static func makeEncoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys]
        return e
    }

    public static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        try makeDecoder().decode(type, from: data)
    }

    /// vehicle_id → VIN, for turning drive / charge / state rows into domain records.
    public static func vinsByVehicleID(_ vehicles: [ServerVehicleRow]) -> [Int64: String] {
        Dictionary(vehicles.map { ($0.id, $0.vin) }, uniquingKeysWith: { first, _ in first })
    }
}

/// Any JSON value, for `jsonb` columns without a fixed shape (`vehicle_commands.params`).
public enum ServerJSONValue: Codable, Sendable, Hashable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([ServerJSONValue])
    case object([String: ServerJSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([ServerJSONValue].self) { self = .array(a) }
        else if let o = try? c.decode([String: ServerJSONValue].self) { self = .object(o) }
        else { throw DecodingError.dataCorruptedError(in: c, debugDescription: "Not a JSON value") }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    public subscript(key: String) -> ServerJSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    public var doubleValue: Double? { if case .number(let n) = self { return n }; return nil }
    public var stringValue: String? { if case .string(let s) = self { return s }; return nil }
    public var boolValue: Bool? { if case .bool(let b) = self { return b }; return nil }
}

// MARK: Lenient reading

/// Reads values the way the server may send them: numbers as integers or decimals (or numeric
/// text), nulls and missing keys as nil, and a value of the wrong type as nil rather than an error.
extension KeyedDecodingContainer {
    func isPresent(_ key: Key) -> Bool {
        contains(key) && (try? decodeNil(forKey: key)) == false
    }

    func lenientDouble(_ key: Key) -> Double? {
        guard isPresent(key) else { return nil }
        if let d = try? decode(Double.self, forKey: key) { return d.isFinite ? d : nil }
        if let s = try? decode(String.self, forKey: key), let d = Double(s.trimmingCharacters(in: .whitespaces)) {
            return d.isFinite ? d : nil
        }
        return nil
    }

    func lenientInt64(_ key: Key) -> Int64? {
        guard isPresent(key) else { return nil }
        if let i = try? decode(Int64.self, forKey: key) { return i }
        if let d = lenientDouble(key), abs(d) < 9.0e15 { return Int64(d.rounded()) }
        return nil
    }

    func lenientInt(_ key: Key) -> Int? {
        lenientInt64(key).flatMap { Int(exactly: $0) }
    }

    func lenientString(_ key: Key) -> String? {
        guard isPresent(key) else { return nil }
        return try? decode(String.self, forKey: key)
    }

    func lenientBool(_ key: Key) -> Bool? {
        guard isPresent(key) else { return nil }
        if let b = try? decode(Bool.self, forKey: key) { return b }
        if let i = try? decode(Int.self, forKey: key) { return i != 0 }
        if let s = try? decode(String.self, forKey: key) {
            switch s.lowercased() {
            case "true", "t", "1": return true
            case "false", "f", "0": return false
            default: return nil
            }
        }
        return nil
    }

    func lenientEnum<E: RawRepresentable>(_ type: E.Type, _ key: Key) -> E? where E.RawValue == String {
        lenientString(key).flatMap(E.init(rawValue:))
    }

    /// A row timestamp: ISO text (a `timestamptz` column), or epoch milliseconds if a number.
    func serverDate(_ key: Key) -> Date? {
        guard isPresent(key) else { return nil }
        if let s = try? decode(String.self, forKey: key) { return ServerDate.parse(s) }
        if let ms = lenientDouble(key) { return ServerDate.fromMillis(ms) }
        return nil
    }

    /// A timestamp inside the TypeScript logger's JSON: epoch milliseconds, or ISO text if a string.
    func millisDate(_ key: Key) -> Date? {
        guard isPresent(key) else { return nil }
        if let ms = try? decode(Double.self, forKey: key) { return ms.isFinite ? ServerDate.fromMillis(ms) : nil }
        if let s = try? decode(String.self, forKey: key) { return ServerDate.parse(s) ?? Double(s).map(ServerDate.fromMillis) }
        return nil
    }

    /// A value that must be there: a missing key or one that doesn't read is an error.
    func required<T>(_ value: T?, _ key: Key) throws -> T {
        if let value { return value }
        if !contains(key) {
            throw DecodingError.keyNotFound(key, .init(codingPath: codingPath, debugDescription: "Missing \(key.stringValue)"))
        }
        throw DecodingError.dataCorruptedError(forKey: key, in: self, debugDescription: "Unreadable \(key.stringValue)")
    }

    /// Decodes `T` and gives nil instead of an error, so one malformed JSON column doesn't lose the row.
    func lenient<T: Decodable>(_ type: T.Type, _ key: Key) -> T? {
        guard isPresent(key) else { return nil }
        return try? decode(type, forKey: key)
    }
}

extension KeyedEncodingContainer {
    /// Writes a date as ISO text, or null.
    mutating func encodeServerDate(_ date: Date?, forKey key: Key) throws {
        if let date { try encode(ServerDate.string(from: date), forKey: key) } else { try encodeNil(forKey: key) }
    }

    /// Writes a value or an explicit null, as PostgREST rows carry every column.
    mutating func encodeOrNull<T: Encodable>(_ value: T?, forKey key: Key) throws {
        if let value { try encode(value, forKey: key) } else { try encodeNil(forKey: key) }
    }
}
