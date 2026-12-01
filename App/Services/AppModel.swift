import Foundation
import Observation
import Supabase
import TeslaLinkCore

/// App-wide state. The app is a client of TeslaLink's server, like the website: it signs in with an
/// email and password, reads what the server logged (Supabase, row-level security) and asks the server's
/// functions to refresh, wake or command a car. No Tesla sign-in, polling or location tracking
/// happens on the phone; Tesla accounts are linked on the website.
///
/// Demo mode swaps the server for a simulated car on the phone (`DemoSource`), offline.
@MainActor
@Observable
final class AppModel {
    enum AuthState: Equatable {
        /// Working out who's signed in, or trading a sign-in link for a session.
        case loading
        case signedOut
        case signedIn(email: String)
    }

    var settings: AppSettings { didSet { settings.save(); settingsChanged(from: oldValue) } }
    private(set) var authState: AuthState
    /// The cars, in the order they were added.
    private(set) var vehicles: [Vehicle] = []
    /// Whether the current source's cars have been read at least once (successfully or not), so
    /// screens can tell "still loading" from "no cars".
    private(set) var vehiclesLoaded = false
    /// How each car is doing, by VIN (see `status(for:)`).
    private(set) var statuses: [String: ServerCarStatus] = [:]
    /// Bumped whenever new rows may exist (a live update, coming to the front, an edit); list
    /// views reload when it changes.
    private(set) var dataVersion = 0
    /// Where the screens read from: the server, or the demo car.
    private(set) var source: any DataSource
    /// The server's functions (refresh, wake, controls, accounts...), signed with the session.
    let api: ServerAPI
    /// nil when this build doesn't know its server (then only the demo works).
    let config: ServerConfig?
    /// Shown as an alert: something the person just asked for didn't work.
    var errorMessage: String?
    /// Why the last sign-in link didn't work, for the sign-in screen. Cleared by a new link.
    var signInError: String?
    /// Why the cars couldn't be loaded last time (offline, the server refused); nil once they load.
    private(set) var loadError: String?

    @ObservationIgnored private let auth: AuthService?
    @ObservationIgnored private var userID: String?
    @ObservationIgnored private var isForeground = true
    @ObservationIgnored private var authTask: Task<Void, Never>?
    @ObservationIgnored private var reloadTask: Task<Void, Never>?

    init() {
        var loaded = AppSettings.load()
        if DebugLaunch.demo {
            _ = AppSettings.storedDemoMode   // capture the saved flag before anything is saved
            loaded.demoMode = true
        }
        settings = loaded
        LegacyCleanup.run()

        let config = ServerConfig.fromBundle()
        self.config = config
        let auth = config.map {
            AuthService(client: Self.makeClient($0), redirectURL: $0.redirectURL,
                        passwordResetURL: $0.origin.appending(path: "/"), resetClient: Self.makeResetClient($0))
        }
        self.auth = auth
        api = ServerAPI(origin: config?.origin, accessToken: { await auth?.accessToken() })

        // The stored session decides the first screen, so a returning person never sees the
        // sign-in screen flash. An expired one is refreshed (or ends in a sign-out) right after.
        let session = auth?.currentSession
        userID = session.map { $0.user.id.uuidString.lowercased() }
        authState = session.map { .signedIn(email: $0.user.email ?? "") } ?? .signedOut
        if loaded.demoMode == true {
            source = DemoSource()
        } else if let auth {
            source = RemoteSource(client: auth.client, userID: userID)
        } else {
            source = EmptySource()
        }

        if let auth {
            authTask = Task { [weak self] in
                for await change in auth.stateChanges {
                    guard let self else { return }
                    self.authChanged(change.event, change.session)
                }
            }
        }
        Task { await startSource() }
    }

    private static func makeClient(_ config: ServerConfig) -> SupabaseClient {
        SupabaseClient(
            supabaseURL: config.supabaseURL,
            supabaseKey: config.publishableKey,
            options: SupabaseClientOptions(
                // Plain coders: the row types read and write their own keys and dates, and a key
                // strategy would also rewrite the tariff inside a place.
                db: .init(encoder: ServerRows.makeEncoder(), decoder: ServerRows.makeDecoder()),
                auth: .init(redirectToURL: config.redirectURL, flowType: .pkce, emitLocalSessionAsInitialSession: true)
            )
        )
    }

    /// Only sends "set a new password" emails. Implicit flow, so the website can open the link;
    /// its own storage key and no refreshing, so it never touches the signed-in session.
    private static func makeResetClient(_ config: ServerConfig) -> SupabaseClient {
        SupabaseClient(
            supabaseURL: config.supabaseURL,
            supabaseKey: config.publishableKey,
            options: SupabaseClientOptions(
                auth: .init(storageKey: "voltlink.password-reset", flowType: .implicit, autoRefreshToken: false)
            )
        )
    }

    // MARK: Cars

    var isDemo: Bool { settings.demoMode == true }

    /// The car on screen: the one picked, else the first.
    var selectedVehicle: Vehicle? {
        vehicles.first { $0.vin == settings.selectedVIN } ?? vehicles.first
    }

    /// How the car is doing, as last read. A car that isn't loaded gets an empty status (online,
    /// no snapshot, not logging).
    func status(for vin: String) -> ServerCarStatus {
        statuses[vin] ?? ServerCarStatus(vin: vin, row: nil)
    }

    /// New rows may exist: list views reload.
    func markDataChanged() { dataVersion += 1 }

    /// Reads the cars and their status again, then tells the screens to reload.
    func reloadVehicles() async {
        let current = source
        await current.reload()
        do {
            let cars = try await current.vehicles()
            var fresh: [String: ServerCarStatus] = [:]
            for car in cars { fresh[car.vin] = try await current.status(vin: car.vin) }
            guard current === source else { return }
            vehicles = cars
            statuses = fresh
            loadError = nil
            vehiclesLoaded = true
            if !cars.isEmpty, !cars.contains(where: { $0.vin == settings.selectedVIN }) {
                settings.selectedVIN = cars.first?.vin
            }
        } catch {
            guard current === source else { return }
            loadError = Self.describe(error)
            vehiclesLoaded = true
        }
        dataVersion += 1
    }

    /// Refresh now: the server reads the selected car straight away (it never wakes it), then
    /// everything reloads. In the demo, the simulated car is read.
    func refresh() async {
        if let demo = source as? DemoSource {
            await demo.pollNow()
        } else if let vin = selectedVehicle?.vin {
            do {
                _ = try await api.refreshCar(vin: vin)
            } catch {
                errorMessage = error.message
            }
        }
        await reloadVehicles()
    }

    /// The Tesla accounts, their cars and this month's cost, for Settings. Keeps the server told
    /// this phone's time zone, as the website does (time-of-use prices are in local time).
    func loadAccounts() async throws(ServerAPIError) -> AccountsResponse {
        let answer = try await api.accounts()
        let here = TimeZone.current.identifier
        if answer.timeZone != here {
            let api = api
            Task { try? await api.saveSettings(timeZone: here) }
        }
        return answer
    }

    /// The website's Settings, where Tesla accounts are linked and logging is set up.
    var websiteSettingsURL: URL? { config?.websiteSettingsURL }

    // MARK: Demo

    func enterDemo() { settings.demoMode = true }
    func leaveDemo() { settings.demoMode = nil }

    private func settingsChanged(from old: AppSettings) {
        guard old.demoMode != settings.demoMode else { return }
        switchSource(to: isDemo ? DemoSource() : remoteSource())
    }

    // MARK: Sign-in

    /// The signed-in person's email, if anyone's signed in.
    var email: String? {
        if case .signedIn(let email) = authState { return email }
        return nil
    }

    var isSignedIn: Bool { email != nil }

    /// Signs in with an email and password. The auth state follows from the session change.
    func signIn(email: String, password: String) async throws(UserFacingError) {
        guard let auth else { throw Self.notConnected }
        signInError = nil
        let session = try await auth.signIn(email: email, password: password)
        signedIn(session)
        // Signing in means the real account is wanted, not the demo.
        if isDemo, !DebugLaunch.demo { leaveDemo() }
    }

    /// Emails a link to set a new password (it opens the website). Returns the address.
    func sendPasswordLink(email: String) async throws(UserFacingError) -> String {
        guard let auth else { throw Self.notConnected }
        signInError = nil
        return try await auth.sendPasswordLink(email: email)
    }

    private static let notConnected = UserFacingError("This build isn't connected to its server, so signing in isn't possible. Try the demo instead.")

    /// A link opened into the app. Only the sign-in link (teslalink://auth/callback) does anything:
    /// it signs in, or explains why it can't (`signInError`).
    func handle(url: URL) {
        guard let auth, auth.isSignInLink(url) else { return }
        Task { await signIn(with: url, auth: auth) }
    }

    private func signIn(with url: URL, auth: AuthService) async {
        if authState == .signedOut { authState = .loading }
        do {
            let session = try await auth.handle(url: url)
            signInError = nil
            signedIn(session)
            // A sign-in link means the real account is wanted, not the demo.
            if isDemo, !DebugLaunch.demo { leaveDemo() }
        } catch {
            signInError = error.message
            if authState == .loading { authState = .signedOut }
        }
    }

    /// Signs out of this iPhone (the website stays signed in).
    func signOut() async {
        await auth?.signOut()
        signedOut()
    }

    private func authChanged(_ event: AuthChangeEvent, _ session: Session?) {
        switch event {
        case .initialSession, .signedIn, .tokenRefreshed, .userUpdated, .mfaChallengeVerified:
            if let session { signedIn(session) } else if event == .initialSession { signedOut() }
            // A refresh that worked after one that failed: read again instead of waiting for a pull.
            if event == .tokenRefreshed, session != nil, loadError != nil || vehicles.isEmpty {
                Task { await reloadVehicles() }
            }
        case .signedOut, .userDeleted:
            signedOut()
        case .passwordRecovery:
            break
        }
    }

    private func signedIn(_ session: Session) {
        authState = .signedIn(email: session.user.email ?? "")
        let id = session.user.id.uuidString.lowercased()
        guard id != userID else { return }
        userID = id
        if !isDemo { switchSource(to: remoteSource()) }
    }

    private func signedOut() {
        authState = .signedOut
        guard userID != nil else { return }
        userID = nil
        if !isDemo { switchSource(to: remoteSource()) }
    }

    // MARK: Sources

    private func remoteSource() -> any DataSource {
        guard let auth else { return EmptySource() }
        return RemoteSource(client: auth.client, userID: userID)
    }

    /// Whether there's anything to read: the demo, or someone signed in.
    private var hasData: Bool { isDemo || userID != nil }

    private func switchSource(to new: any DataSource) {
        let old = source
        source = new
        vehicles = []
        statuses = [:]
        loadError = nil
        vehiclesLoaded = false
        dataVersion += 1
        Task {
            await old.stop()
            await startSource()
        }
    }

    /// Starts live updates and loads the cars, while the app is in front and has something to show.
    private func startSource() async {
        guard isForeground, hasData else { return }
        let current = source
        await current.start { [weak self] in
            Task { @MainActor in self?.sourceChanged() }
        }
        guard current === source else { return }
        await reloadVehicles()
    }

    /// A live update: reload once the burst is over (a poll writes several rows at once).
    private func sourceChanged() {
        reloadTask?.cancel()
        reloadTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            await self?.reloadVehicles()
        }
    }

    /// In front: listen and reload. In the background: stop listening (nothing runs there).
    func scenePhaseChanged(active: Bool) {
        guard active != isForeground else { return }
        isForeground = active
        let current = source
        Task {
            if active { await startSource() } else { await current.stop() }
        }
    }

    private static func describe(_ error: Error) -> String {
        switch error {
        case let error as UserFacingError: error.message
        case let error as URLError where error.code != .cancelled: "Couldn't reach the server. Check the connection and pull to try again."
        case let error as PostgrestError: "The server couldn't load your cars (\(error.message)). Pull to try again."
        default: "Couldn't load your cars. Pull to try again."
        }
    }
}
