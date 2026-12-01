import Foundation

/// The car as the server last saw it, for the Car screen: web/src/data/source.ts `CarStatus`, built
/// from the vehicles row the way web/src/data/liveSource.ts `status()` does.
public struct ServerCarStatus: Sendable, Equatable {
    public var vin: String
    /// The car's state in the words the state chip uses. A logger state the app doesn't know,
    /// "start" (connecting) or no state yet reads as `.online`.
    public var state: StateRecord.Kind
    /// The latest full snapshot (battery, location, climate...). nil until the car has reported.
    public var snapshot: VehicleSnapshot?
    /// When the server last heard from the car (`last_seen_at`).
    public var updatedAt: Date?
    /// Why the car isn't being left to sleep (sentry mode, climate, someone in the car...), in
    /// lower-case words, if anything.
    public var sleepBlocker: String?
    /// When the server reads the car next.
    public var nextPollAt: Date?
    /// Why the last reading failed, if it did.
    public var pollError: String?
    /// Whether the server logs this car: off when paused in Settings or its Tesla account is
    /// disconnected.
    public var logging: Bool
    /// When TeslaLink started logging this car.
    public var since: Date?
    /// The car's street address and the point it was looked up for. It can lag behind the car:
    /// use `addressNear` before calling it the car's place. nil without an address.
    public var place: ServerPlace?

    public init(vin: String, state: StateRecord.Kind = .online, snapshot: VehicleSnapshot? = nil, updatedAt: Date? = nil,
                sleepBlocker: String? = nil, nextPollAt: Date? = nil, pollError: String? = nil, logging: Bool = false,
                since: Date? = nil, place: ServerPlace? = nil) {
        self.vin = vin
        self.state = state
        self.snapshot = snapshot
        self.updatedAt = updatedAt
        self.sleepBlocker = sleepBlocker
        self.nextPollAt = nextPollAt
        self.pollError = pollError
        self.logging = logging
        self.since = since
        self.place = place
    }

    /// `LiveSource.status(vin)`. Without a row (the car isn't in the user's list) the status is
    /// empty: online, no snapshot, not logging.
    public init(vin: String, row: ServerVehicleRow?) {
        self.init(vin: vin)
        guard let r = row else { return }
        state = Self.carState(r.latestState)
        snapshot = r.latestSnapshot
        updatedAt = r.lastSeenAt
        sleepBlocker = r.sleepBlocker
        nextPollAt = r.nextPollAt
        pollError = r.pollError
        logging = r.pollingEnabled && r.accountID != nil
        since = r.createdAt
        if let p = r.latestPlace, !p.address.isEmpty { place = p }
    }

    /// `carState`: logger states in the words the chip uses; anything else is online.
    public static func carState(_ raw: String?) -> StateRecord.Kind {
        switch raw {
        case "driving": .driving
        case "charging": .charging
        case "updating": .updating
        case "asleep": .asleep
        case "suspended": .suspended
        case "offline": .offline
        default: .online
        }
    }

    public var isDriving: Bool { state == .driving }
    public var isCharging: Bool { state == .charging }
    /// Asleep or offline: the car isn't answering, so the last reading is shown as it was.
    public var isAsleep: Bool { state == .asleep || state == .offline }
}

// MARK: Open drives and charges

extension ServerCarStatus {
    /// An open drive (no end yet) counts as the drive in progress only while the car is driving:
    /// one open at any other time is one the server hasn't closed yet, not what the car is doing.
    public static func driveIsLive(_ drive: Drive, state: StateRecord.Kind) -> Bool {
        state == .driving && drive.isOpen
    }

    /// An open charge counts as charging now only while the car is charging.
    public static func chargeIsLive(_ charge: ChargeSession, state: StateRecord.Kind) -> Bool {
        state == .charging && charge.isOpen
    }

    /// The drive in progress, if the car is driving: the open drive that started last.
    public func liveDrive(in drives: [Drive]) -> Drive? {
        guard isDriving else { return nil }
        return drives.filter(\.isOpen).max { $0.startDate < $1.startDate }
    }

    /// The charge in progress, if the car is charging: the open charge that started last.
    public func liveCharge(in charges: [ChargeSession]) -> ChargeSession? {
        guard isCharging else { return nil }
        return charges.filter(\.isOpen).max { $0.startDate < $1.startDate }
    }
}

// MARK: Where the car is

extension ServerCarStatus {
    /// The poller looks the address up again once a parked car is 150 m from the last lookup, so
    /// an address within 200 m of the car is where it's parked.
    public static let parkedAddressRadiusM: Double = 200
    /// While it drives, addresses are looked up at most every 2 minutes: a few kilometres of slack.
    public static let drivingAddressRadiusM: Double = 3_000

    /// The looked-up address when it was looked up within `meters` of where the car last reported
    /// (a failed or skipped lookup leaves an older one behind); nil otherwise.
    public static func addressNear(_ snapshot: VehicleSnapshot?, _ place: ServerPlace?, meters: Double) -> String? {
        guard let place, !place.address.isEmpty, let lat = snapshot?.latitude, let lon = snapshot?.longitude else { return nil }
        return GeoMath.distanceMeters(lat1: place.lat, lon1: place.lon, lat2: lat, lon2: lon) <= meters ? place.address : nil
    }

    /// Roughly where a moving car is (`nearPlace`): its address within 3 km.
    public static func nearPlace(_ snapshot: VehicleSnapshot?, _ place: ServerPlace?) -> String? {
        addressNear(snapshot, place, meters: drivingAddressRadiusM)
    }

    /// A place's name: the place the user named, else the street part of the address (its first
    /// two comma-separated parts), else "Unknown place".
    public static func placeName(geofenceID: RecordID?, address: String?, fences: [RecordID: Geofence]) -> String {
        if let id = geofenceID, let fence = fences[id] { return fence.name }
        if let address, !address.isEmpty {
            return address.split(separator: ",", omittingEmptySubsequences: false).prefix(2).joined(separator: ",")
                .trimmingCharacters(in: .whitespaces)
        }
        return "Unknown place"
    }

    /// Places by id, for `placeName`.
    public static func fenceMap(_ fences: [Geofence]) -> [RecordID: Geofence] {
        var map: [RecordID: Geofence] = [:]
        for f in fences { if let id = f.id, map[id] == nil { map[id] = f } }
        return map
    }

    /// Where a parked car is (`whereParked`): a place the user named that it's inside, else its
    /// address within 200 m, else where the last finished drive ended.
    public static func whereParked(_ snapshot: VehicleSnapshot?, fences: [Geofence], drives: [Drive], place: ServerPlace?) -> String? {
        if let lat = snapshot?.latitude, let lon = snapshot?.longitude {
            for g in fences where g.id != nil {
                // The site's flat-earth check, so both apps agree at a place's edge.
                let dLat = (g.latitude - lat) * 111_320
                let dLon = (g.longitude - lon) * 111_320 * cos(lat * .pi / 180)
                if (dLat * dLat + dLon * dLon).squareRoot() <= g.radiusM { return g.name }
            }
        }
        if let address = addressNear(snapshot, place, meters: parkedAddressRadiusM) { return address }
        guard let last = drives.filter({ $0.endDate != nil }).max(by: { $0.startDate < $1.startDate }) else { return nil }
        return placeName(geofenceID: last.endGeofenceID, address: last.endAddress, fences: fenceMap(fences))
    }

    /// The place line under the car: near an address while driving, else where it's parked.
    public func placeLabel(fences: [Geofence], drives: [Drive]) -> String? {
        isDriving ? Self.nearPlace(snapshot, place) : Self.whereParked(snapshot, fences: fences, drives: drives, place: place)
    }
}
