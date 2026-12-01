import Foundation
import TeslaLinkCore

// Calls to TeslaLink's own server functions (web/api), signed with the person's Supabase access
// token, mirroring web/src/data/api.ts. The app never talks to Tesla: the server holds the Tesla
// sign-ins, reads the cars and signs commands.

/// Why a call to the server didn't work.
enum ServerAPIError: Error, LocalizedError, Equatable, Sendable {
    /// The server answered and refused, with its status and its own words (401 not signed in,
    /// 403 not the site's owner, 404 not your car, 409 logging paused or account disconnected,
    /// 502 Tesla didn't answer...).
    case refused(status: Int, message: String)
    /// No answer came back: the connection dropped or timed out, or something other than
    /// TeslaLink's functions answered. A request that was sent may still have been carried out
    /// (the web's `NO_ANSWER`).
    case noAnswer(message: String)

    /// `status` when no answer came back.
    static let noAnswerStatus = 0

    var message: String {
        switch self {
        case .refused(_, let message), .noAnswer(let message): message
        }
    }

    /// The HTTP status of a refusal, or `noAnswerStatus`.
    var status: Int {
        switch self {
        case .refused(let status, _): status
        case .noAnswer: Self.noAnswerStatus
        }
    }

    var isNoAnswer: Bool { status == Self.noAnswerStatus }

    var errorDescription: String? { message }
}

/// Typed calls to the server's functions. Every call sends the signed-in person's access token
/// (`Authorization: Bearer`); without one the server answers 401 "Sign in first."
struct ServerAPI: Sendable {
    /// The website, e.g. https://teslalink.vercel.app. nil when the build doesn't know it.
    let origin: URL?
    /// The current access token, refreshed when needed; nil when signed out.
    let accessToken: @Sendable () async -> String?
    var session: URLSession = .shared

    // MARK: Cars

    /// Reads the car now instead of at its next scheduled reading. Never wakes it: an asleep car
    /// only gets a connection check. At most once every 30 seconds per car.
    func refreshCar(vin: String) async throws(ServerAPIError) -> RefreshAnswer {
        try await call("api/vehicles/refresh", method: "POST", body: ["vin": vin])
    }

    /// Wakes the car (Tesla bills it, about $0.02) and brings its next reading forward. Owner only;
    /// ask first.
    func wakeCar(vin: String) async throws(ServerAPIError) -> WakeAnswer {
        try await call("api/vehicles/wake", method: "POST", body: ["vin": vin])
    }

    /// Pauses or resumes logging one car.
    func setPolling(vin: String, enabled: Bool) async throws(ServerAPIError) {
        let _: OKAnswer = try await call("api/vehicles/polling", method: "POST", body: PollingBody(vin: vin, enabled: enabled))
    }

    // MARK: Car controls (owner only)

    /// The controls the owner can use on this car, whether everything's in place, and the latest
    /// commands sent.
    func controls(vin: String) async throws(ServerAPIError) -> ControlsResponse {
        try await call("api/vehicles/command", query: [URLQueryItem(name: "vin", value: vin)])
    }

    /// Sends one signed command. `confirmed` must be true for the ones whose `confirm` asks first
    /// (unlock, frunk, trunk, Sentry off, venting the windows). A sleeping car isn't woken: the
    /// answer says `asleep`. On `noAnswer` the command may have run: check the car before
    /// sending it again.
    func command(vin: String, name: String, celsius: Double? = nil, percent: Int? = nil,
                 confirmed: Bool? = nil) async throws(ServerAPIError) -> CommandAnswer {
        try await call("api/vehicles/command", method: "POST",
                       body: CommandBody(vin: vin, command: name, celsius: celsius, percent: percent, confirmed: confirmed))
    }

    /// Checks that the car knows TeslaLink's key: a handshake, nothing changes on the car.
    func checkConnection(vin: String) async throws(ServerAPIError) -> CommandAnswer {
        try await call("api/vehicles/command", method: "POST", body: CommandBody(vin: vin, command: "check_connection"))
    }

    // MARK: Account

    /// The person's Tesla accounts and their cars, this month's API cost, and the server's time zone.
    func accounts() async throws(ServerAPIError) -> AccountsResponse {
        try await call("api/tesla/accounts")
    }

    /// The person's server-side settings. The time zone prices time-of-use tariffs (the server
    /// runs in UTC).
    func saveSettings(timeZone: String? = nil, units: UnitSystem? = nil) async throws(ServerAPIError) {
        let _: OKAnswer = try await call("api/settings", method: "POST", body: SettingsBody(timeZone: timeZone, units: units?.rawValue))
    }

    // MARK: Plumbing

    private struct OKAnswer: Decodable {}
    private struct PollingBody: Encodable { let vin: String; let enabled: Bool }
    private struct SettingsBody: Encodable { let timeZone: String?; let units: String? }
    private struct CommandBody: Encodable {
        let vin: String
        let command: String
        var celsius: Double?
        var percent: Int?
        var confirmed: Bool?
    }
    private struct Refusal: Decodable { let error: String? }

    private func call<T: Decodable>(_ path: String, method: String = "GET", query: [URLQueryItem] = [],
                                    body: (any Encodable)? = nil) async throws(ServerAPIError) -> T {
        guard let origin, var parts = URLComponents(url: origin.appending(path: path), resolvingAgainstBaseURL: false) else {
            throw .noAnswer(message: "This build doesn't know where the server is.")
        }
        if !query.isEmpty { parts.queryItems = query }
        guard let url = parts.url else { throw .noAnswer(message: "This build doesn't know where the server is.") }

        var request = URLRequest(url: url, timeoutInterval: 70)   // a command can take most of the server's 60 s
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token = await accessToken() { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            do { request.httpBody = try JSONEncoder().encode(body) } catch {
                throw .noAnswer(message: "Couldn't put that request together. Try again.")
            }
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw .noAnswer(message: "The server didn't answer. Check the connection and try again.")
        }
        // Only the functions answer JSON. Anything else (a gateway's error page) means the server
        // itself didn't answer.
        guard let http = response as? HTTPURLResponse,
              (http.value(forHTTPHeaderField: "Content-Type") ?? "").contains("application/json"),
              (try? JSONSerialization.jsonObject(with: data)) != nil else {
            throw .noAnswer(message: "The server didn't answer. Try again.")
        }
        guard (200..<300).contains(http.statusCode) else {
            let said = (try? JSONDecoder().decode(Refusal.self, from: data))?.error
            throw .refused(status: http.statusCode, message: said ?? "The server answered \(http.statusCode). Try again.")
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw .noAnswer(message: "The server's answer didn't make sense to this version of the app. Try again, or update the app.")
        }
    }
}

// MARK: Answers (web/src/data/api.ts)

/// What Refresh now did.
struct RefreshAnswer: Decodable, Sendable, Equatable {
    /// False when the car was read in the last 30 seconds (`reason` "fresh") or is being read right
    /// now ("busy").
    var refreshed: Bool
    var reason: String?
    /// The car's state after the reading, in the logger's words ("online", "asleep"...).
    var state: String?
}

/// What Wake did.
struct WakeAnswer: Decodable, Sendable, Equatable {
    var woken: Bool
    /// What Tesla said the car is doing ("online" when it was already awake).
    var state: String?
    /// Whether the next reading was brought forward (false: a reading was already under way).
    var scheduled: Bool
}

/// What a signed command came to. `maybe`: it may have run (Tesla's server didn't say); check
/// the car before sending it again.
typealias CommandOutcome = VehicleCommandOutcome

enum ControlGroup: String, Sendable, Equatable, CaseIterable {
    case security, climate, charging, closures

    var title: String {
        switch self {
        case .security: "Security"
        case .climate: "Climate"
        case .charging: "Charging"
        case .closures: "Frunk and trunk"
        }
    }
}

struct ControlCommand: Decodable, Sendable, Equatable, Identifiable {
    /// The command's name to send back ("lock", "set_temps"...).
    var name: String
    var label: String
    var group: ControlGroup
    /// Asked before sending, in the server's words (unlock, frunk, trunk, Sentry off, venting).
    var confirm: String?
    /// Whether the account granted what this command needs; `why` says what's missing.
    var available: Bool
    var why: String?

    var id: String { name }

    private enum Keys: String, CodingKey { case name, label, group, confirm, available, why }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        name = try c.decode(String.self, forKey: .name)
        label = (try? c.decode(String.self, forKey: .label)) ?? name
        group = (try? c.decode(String.self, forKey: .group)).flatMap(ControlGroup.init(rawValue:)) ?? .security
        confirm = try? c.decodeIfPresent(String.self, forKey: .confirm)
        available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        why = try? c.decodeIfPresent(String.self, forKey: .why)
    }
}

/// One command sent earlier.
struct ControlHistoryItem: Decodable, Sendable, Equatable, Identifiable {
    var id: Int64
    var command: String
    var label: String
    var outcome: CommandOutcome
    var detail: String?
    var requestedAt: Date

    private enum Keys: String, CodingKey { case id, command, label, outcome, detail, requestedAt }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(Int64.self, forKey: .id)
        command = try c.decode(String.self, forKey: .command)
        label = (try? c.decode(String.self, forKey: .label)) ?? command
        outcome = (try? c.decode(String.self, forKey: .outcome)).flatMap(CommandOutcome.init(rawValue:)) ?? .maybe
        detail = try? c.decodeIfPresent(String.self, forKey: .detail)
        requestedAt = ServerDate.fromMillis((try? c.decode(Double.self, forKey: .requestedAt)) ?? 0)
    }
}

struct ControlsResponse: Decodable, Sendable, Equatable {
    /// Everything's in place to send commands; otherwise `problem` says what's missing.
    var ready: Bool
    var problem: String?
    /// Where the owner adds TeslaLink's key to a car (opened on the phone with the Tesla app).
    var pairingURL: URL?
    var commands: [ControlCommand]
    var history: [ControlHistoryItem]

    private enum Keys: String, CodingKey { case ready, problem, pairingUrl, commands, history }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        ready = (try? c.decode(Bool.self, forKey: .ready)) ?? false
        problem = try? c.decodeIfPresent(String.self, forKey: .problem)
        pairingURL = (try? c.decodeIfPresent(String.self, forKey: .pairingUrl)).flatMap(URL.init(string:))
        commands = (try? c.decode([ControlCommand].self, forKey: .commands)) ?? []
        history = (try? c.decode([ControlHistoryItem].self, forKey: .history)) ?? []
    }
}

struct CommandAnswer: Decodable, Sendable, Equatable {
    var outcome: CommandOutcome
    var detail: String
    /// How it was sent ("hmac" or "detached"), when it was.
    var method: String?

    private enum Keys: String, CodingKey { case outcome, detail, method }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        outcome = (try? c.decode(String.self, forKey: .outcome)).flatMap(CommandOutcome.init(rawValue:)) ?? .maybe
        detail = (try? c.decodeIfPresent(String.self, forKey: .detail)) ?? ""
        method = try? c.decodeIfPresent(String.self, forKey: .method)
    }
}

/// One linked Tesla account, as Settings shows it.
struct AccountSummary: Decodable, Sendable, Equatable, Identifiable {
    enum Status: String, Sendable, Equatable {
        case connected
        case needsReconnect = "needs_reconnect"
        case problem
    }

    struct Car: Decodable, Sendable, Equatable, Identifiable {
        var vin: String
        var displayName: String
        var pollingEnabled: Bool
        var pollError: String?
        var id: String { vin }
    }

    var id: String
    var email: String?
    var name: String?
    /// Where the account lives with Tesla; nil if the server names a region this app doesn't know.
    var region: FleetRegion?
    var status: Status
    var statusDetail: String?
    /// Whether the account granted the command scopes (Grant control access).
    var controlAccess: Bool
    /// Charging commands (start, stop, limit, charge port) need their own scope.
    var chargingAccess: Bool
    var vehicles: [Car]

    /// The email or name Tesla gave, if any.
    var title: String? { email ?? name }

    private enum Keys: String, CodingKey { case id, email, name, region, status, statusDetail, controlAccess, chargingAccess, vehicles }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        email = try? c.decodeIfPresent(String.self, forKey: .email)
        name = try? c.decodeIfPresent(String.self, forKey: .name)
        region = (try? c.decode(String.self, forKey: .region)).flatMap(FleetRegion.init(rawValue:))
        status = (try? c.decode(String.self, forKey: .status)).flatMap(Status.init(rawValue:)) ?? .problem
        statusDetail = try? c.decodeIfPresent(String.self, forKey: .statusDetail)
        controlAccess = (try? c.decode(Bool.self, forKey: .controlAccess)) ?? false
        chargingAccess = (try? c.decode(Bool.self, forKey: .chargingAccess)) ?? false
        vehicles = (try? c.decode([Car].self, forKey: .vehicles)) ?? []
    }
}

/// This calendar month's Tesla API use, all cars.
struct UsageSummary: Decodable, Sendable, Equatable {
    var dataRequests: Int
    var wakeRequests: Int
    var commandRequests: Int
    /// USD at Tesla's published rates, before the $10 monthly credit.
    var estimatedCost: Double
    /// Projected for the full month at the current pace (the cost so far until there are 3 days).
    var projectedCost: Double
    /// Connection checks while a car sleeps, the vehicle list and the like, which Tesla doesn't
    /// charge for. nil from a server that doesn't count them yet.
    var freeRequests: Int?
    /// After the $10 monthly credit, which all the account's cars share. nil from an older server.
    var costAfterCredit: Double?
    /// The month at this pace, after the credit; nil until there are 3 days of counts.
    var projectionAfterCredit: Double?

    private enum Keys: String, CodingKey {
        case dataRequests, wakeRequests, commandRequests, estimatedCost, projectedCost, freeRequests, costAfterCredit, projectionAfterCredit
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        func count(_ key: Keys) -> Int { Int((try? c.decode(Double.self, forKey: key)) ?? 0) }
        dataRequests = count(.dataRequests)
        wakeRequests = count(.wakeRequests)
        commandRequests = count(.commandRequests)
        estimatedCost = (try? c.decode(Double.self, forKey: .estimatedCost)) ?? 0
        projectedCost = (try? c.decode(Double.self, forKey: .projectedCost)) ?? 0
        freeRequests = (try? c.decodeIfPresent(Double.self, forKey: .freeRequests)).flatMap { $0.map { Int($0) } }
        costAfterCredit = try? c.decodeIfPresent(Double.self, forKey: .costAfterCredit)
        projectionAfterCredit = try? c.decodeIfPresent(Double.self, forKey: .projectionAfterCredit)
    }
}

struct AccountsResponse: Decodable, Sendable, Equatable {
    var accounts: [AccountSummary]
    var usage: UsageSummary
    /// The IANA zone the server prices time-of-use tariffs in.
    var timeZone: String
}
