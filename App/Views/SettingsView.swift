import MapKit
import SwiftUI
import TeslaLinkCore

/// Settings (web/src/screens/Settings.tsx and Connection.tsx, for what the app can do): who's
/// signed in, display choices, the Tesla accounts and which cars are logged, what logging costs
/// this month, places and their electricity prices, your data, credits and the version.
///
/// Tesla accounts are linked, re-signed and granted control access on the website, which has its
/// own sign-in; the buttons here open its Settings. The app never signs in to Tesla.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var exportURL: URL?
    @State private var exporting = false
    @State private var accounts: AccountsResponse?
    @State private var accountsError: String?
    @State private var loadingAccounts = false
    @State private var confirmingSignOut = false

    /// Whether there's a server to ask: signed in, and not looking at the demo.
    private var usesServer: Bool { model.isSignedIn && !model.isDemo }

    var body: some View {
        @Bindable var model = model
        Form {
            // Settings has no artboard: a system form under the same header as every screen.
            Section {
                ScreenHeader(title: "Settings")
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }

            if model.isDemo { demoSection }
            if model.isSignedIn { accountSection }
            if usesServer {
                teslaAccountsSection
                if let accounts {
                    ForEach(accounts.accounts) { account in teslaAccountSection(account) }
                    costSection(accounts.usage)
                }
            }

            Section("Display") {
                Picker("Units", selection: $model.settings.units) {
                    ForEach(UnitSystem.allCases) { Text($0.label).tag($0) }
                }
                Picker("Theme", selection: $model.settings.theme) {
                    ForEach(ThemePreference.allCases) { Text($0.label).tag($0) }
                }
            }

            Section {
                NavigationLink {
                    GeofencesView()
                } label: {
                    Label("Places and electricity prices", systemImage: "mappin.and.ellipse")
                }
            } header: {
                Text("Places")
            } footer: {
                Text("Named places label drives and price charging. A place's electricity price turns kWh into cost.")
            }

            Section {
                Button(exporting ? "Preparing…" : "Export all data (JSON)") { Task { await export() } }
                    .disabled(exporting)
                if let exportURL {
                    ShareLink(item: exportURL) { Label("Share the export", systemImage: "square.and.arrow.up") }
                }
            } header: {
                Text("Your data")
            } footer: {
                Text("Every drive, charging session, position and place as one JSON file.")
            }

            Section("About") {
                LabeledContent("Version", value: Self.version)
                NavigationLink("About FZERO") { AboutView() }
                NavigationLink("Credits") { CreditsView() }
            }
        }
        .tlListStyle()
        // The form's last rows otherwise stop under the phone's tab bar: the system list doesn't
        // count the bar's inset in its scroll range.
        .contentMargins(.bottom, Self.tabBarClearance, for: .scrollContent)
        .toolbar(.hidden, for: .navigationBar)
        .task(id: "\(model.email ?? "")|\(model.isDemo)") { await loadAccounts() }
        .refreshable {
            await loadAccounts()
            await model.reloadVehicles()
        }
        .confirmationDialog("Sign out of FZERO on this iPhone?", isPresented: $confirmingSignOut, titleVisibility: .visible) {
            Button("Sign out", role: .destructive) { Task { await model.signOut() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The website stays signed in. To sign in here again, use your email and password — no password yet? Use “Forgot password” on the sign-in screen to set one.")
        }
    }

    // MARK: Who's signed in

    private var demoSection: some View {
        Section {
            Button("Leave the demo") { model.leaveDemo() }
        } header: {
            Text("Demo mode")
        } footer: {
            Text(model.isSignedIn
                 ? "You're looking at a simulated car and generated history, kept on this iPhone only. Leaving the demo takes you back to your own cars."
                 : "You're looking at a simulated car and generated history, kept on this iPhone only. Leaving the demo takes you back to sign-in.")
        }
    }

    private var accountSection: some View {
        Section {
            if let email = model.email, !email.isEmpty {
                LabeledContent("Signed in as", value: email)
            }
            Button("Sign out", role: .destructive) { confirmingSignOut = true }
        } header: {
            Text("Signed in")
        } footer: {
            Text("Signing out here leaves the website signed in.")
        }
    }

    // MARK: Tesla accounts

    private var teslaAccountsSection: some View {
        Section {
            if let accountsError {
                Text(accountsError).foregroundStyle(TL.Palette.taillight)
                Button("Try again") { Task { await loadAccounts() } }
            } else if accounts == nil {
                HStack(spacing: TL.Space.s2) {
                    ProgressView()
                    Text("Loading…").foregroundStyle(TL.Palette.inkMuted)
                }
            } else if accounts?.accounts.isEmpty == true {
                VStack(alignment: .leading, spacing: TL.Space.s1) {
                    Text("No Tesla account linked").font(TL.Typeface.bodyStrong)
                    Text("Link one on the website to start logging its cars. FZERO reads data and lets the car sleep; it wakes a car only when you press Wake.")
                        .font(TL.Typeface.caption)
                        .foregroundStyle(TL.Palette.inkMuted)
                }
            }
            if let url = model.websiteSettingsURL {
                Link(destination: url) {
                    Label(accounts?.accounts.isEmpty == false ? "Add a Tesla account on the website" : "Link a Tesla account on the website",
                          systemImage: "safari")
                }
            }
        } header: {
            Text("Tesla accounts")
        } footer: {
            Text("Tesla accounts are linked on the website\(model.config.map { " (\($0.origin.host() ?? "FZERO's site"))" } ?? ""). It has its own sign-in: use the same email. Cars from every linked account appear here together.")
        }
    }

    private func teslaAccountSection(_ account: AccountSummary) -> some View {
        Section {
            VStack(alignment: .leading, spacing: TL.Space.s1) {
                HStack(alignment: .firstTextBaseline) {
                    Text(Self.regionName(account.region))
                        .font(TL.Typeface.caption)
                        .foregroundStyle(TL.Palette.inkMuted)
                    Spacer(minLength: TL.Space.s2)
                    AccountStatusChip(status: account.status)
                }
                Text(Self.carsLine(account.vehicles))
                    .font(TL.Typeface.body)
                if let detail = account.statusDetail, !detail.isEmpty {
                    Text(detail)
                        .font(TL.Typeface.caption)
                        .foregroundStyle(account.status == .connected ? TL.Palette.inkMuted : TL.Palette.amber)
                }
            }
            ForEach(account.vehicles) { car in
                VStack(alignment: .leading, spacing: 2) {
                    Toggle("Log \(car.displayName)", isOn: Binding(
                        get: { car.pollingEnabled },
                        set: { on in Task { await setLogging(car.vin, on) } }))
                    if let error = car.pollError, !error.isEmpty {
                        Text("Last error: \(error)").font(TL.Typeface.caption).foregroundStyle(TL.Palette.amber)
                    }
                }
            }
            Text("Car controls: \(Self.controlAccess(account))")
                .font(TL.Typeface.caption)
                .foregroundStyle(TL.Palette.inkMuted)
            if let url = model.websiteSettingsURL {
                if account.status == .needsReconnect {
                    Link(destination: url) { Label("Sign in to Tesla again on the website", systemImage: "arrow.clockwise") }
                } else if !(account.controlAccess && account.chargingAccess) {
                    Link(destination: url) { Label("Grant control access on the website", systemImage: "hand.raised") }
                }
                Link(destination: url) { Label("Check keys on the website", systemImage: "key") }
            }
        } header: {
            Text(account.title ?? "Tesla account")
        }
    }

    private func costSection(_ usage: UsageSummary) -> some View {
        Section {
            LabeledContent("Car readings", value: usage.dataRequests.formatted())
            if let free = usage.freeRequests {
                LabeledContent("Status checks (free)", value: free.formatted())
            }
            LabeledContent("Wakes", value: usage.wakeRequests.formatted())
            LabeledContent("Commands", value: usage.commandRequests.formatted())
            LabeledContent("So far", value: Self.dollars(usage.estimatedCost))
            if let after = usage.costAfterCredit {
                LabeledContent("After the $10 credit", value: Self.dollars(after))
            }
            LabeledContent("Month at this pace", value: Self.dollars(usage.projectedCost))
            if let after = usage.projectionAfterCredit {
                LabeledContent("At this pace, after the credit", value: Self.dollars(after))
            }
        } header: {
            Text("Logging cost this month")
        } footer: {
            Text("Tesla charges $0.002 for each reading, $0.02 for a wake and $0.001 for each signed command message; checking whether a car is asleep is free. Every developer account gets a $10 monthly credit, shared by all its cars. FZERO never wakes your car on its own, reads it often only while it drives or charges, and lets it sleep otherwise.")
        }
    }

    private func loadAccounts() async {
        guard usesServer else {
            accounts = nil
            accountsError = nil
            return
        }
        guard !loadingAccounts else { return }
        loadingAccounts = true
        defer { loadingAccounts = false }
        do {
            accounts = try await model.loadAccounts()
            accountsError = nil
        } catch {
            guard !Task.isCancelled else { return }
            accountsError = error.message
        }
    }

    /// Pauses or resumes logging one car: the switch moves at once and goes back if the server
    /// says no.
    private func setLogging(_ vin: String, _ on: Bool) async {
        setPolling(vin, on)
        do {
            try await model.api.setPolling(vin: vin, enabled: on)
        } catch {
            setPolling(vin, !on)
            model.errorMessage = error.message
        }
        await loadAccounts()
        await model.reloadVehicles()
    }

    private func setPolling(_ vin: String, _ on: Bool) {
        guard var answer = accounts else { return }
        for a in answer.accounts.indices {
            for c in answer.accounts[a].vehicles.indices where answer.accounts[a].vehicles[c].vin == vin {
                answer.accounts[a].vehicles[c].pollingEnabled = on
            }
        }
        accounts = answer
    }

    // MARK: Data

    private func export() async {
        exporting = true
        defer { exporting = false }
        do {
            let data = try await model.source.exportJSON()
            let url = FileManager.default.temporaryDirectory.appending(path: "FZERO-export-\(Date().formatted(.iso8601.year().month().day())).json")
            try data.write(to: url)
            exportURL = url
        } catch {
            model.errorMessage = "Couldn't export your data: \(error.localizedDescription)"
        }
    }

    // MARK: Words

    /// Room below a system list for the flat tab bar (62 pt) and a little air.
    static let tabBarClearance: CGFloat = 72

    /// The app's version and build, e.g. "1.0 (7)".
    static var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(short) (\(build))"
    }

    private static func regionName(_ region: FleetRegion?) -> String {
        switch region {
        case .northAmericaAsiaPacific: "North America, Asia-Pacific"
        case .europeMiddleEastAfrica: "Europe, Middle East, Africa"
        case .china: "China"
        case nil: "Tesla account"
        }
    }

    private static func carsLine(_ cars: [AccountSummary.Car]) -> String {
        let count = cars.count == 1 ? "1 car" : "\(cars.count) cars"
        return cars.isEmpty ? "No cars yet" : "\(count): \(cars.map(\.displayName).joined(separator: ", "))"
    }

    private static func controlAccess(_ a: AccountSummary) -> String {
        !a.controlAccess ? "not granted yet" : a.chargingAccess ? "access granted" : "granted, except charging (grant again to add it)"
    }

    /// Tesla bills in US dollars, whatever the phone's currency.
    private static func dollars(_ v: Double) -> String { v.formatted(.currency(code: "USD")) }
}

/// A Tesla account's state as glyph and word: Connected, Sign in again, or Problem.
private struct AccountStatusChip: View {
    let status: AccountSummary.Status

    var body: some View {
        let (word, symbol, color): (String, String, Color) = switch status {
        case .connected: ("Connected", "checkmark.circle.fill", TL.Palette.charge)
        case .needsReconnect: ("Sign in again", "exclamationmark.circle.fill", TL.Palette.amber)
        case .problem: ("Problem", "exclamationmark.triangle.fill", TL.Palette.taillight)
        }
        HStack(spacing: TL.Space.s1) {
            Image(systemName: symbol).foregroundStyle(color).accessibilityHidden(true)
            Text(word).foregroundStyle(TL.Palette.ink)
        }
        .font(TL.Typeface.sans(13, .semibold))
        .padding(.vertical, 4)
        .padding(.horizontal, 8)
        .background(ChamferedRectangle(cut: TL.Chamfer.sm).fill(color.opacity(0.14)))
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Places

struct GeofencesView: View {
    @Environment(AppModel.self) private var model
    /// In the open Duo's right pane: its own header with the add button, since the system bar's
    /// button would land in the side column under the menu.
    var inPane = false
    @State private var fences: [Geofence] = []
    @State private var editing: Geofence?
    /// Whether the places have been read successfully at least once: until then an empty list
    /// isn't "no places".
    @State private var loaded = false
    /// Why the last read didn't work; the list keeps what it had.
    @State private var loadError: String?

    var body: some View {
        let f = Fmt(model.settings.units)
        List {
            if inPane {
                Section {
                    ScreenHeader(label: "Settings", title: Text("Places")) {
                        Button { editing = newFence() } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(TL.Palette.ion)
                                .frame(width: 44, height: 44)
                                .background(ChamferedRectangle(cut: TL.Chamfer.sm).fill(TL.Palette.surface2))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Add place")
                    }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }
            }
            if let loadError {
                Section {
                    Text(loadError).foregroundStyle(TL.Palette.taillight)
                    Button("Try again") { Task { await load() } }
                }
            }
            Section {
                ForEach(fences) { g in
                    Button { editing = g } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(g.name).font(TL.Typeface.body).foregroundStyle(TL.Palette.ink)
                            Text("\(g.tariff.map { Self.priceLine($0, f) } ?? "No price set") · \(Int(g.radiusM.rounded())) m radius")
                                .font(TL.Typeface.caption)
                                .foregroundStyle(TL.Palette.inkMuted)
                        }
                    }
                }
                .onDelete { idx in
                    let doomed = idx.compactMap { fences[$0].id }
                    Task {
                        for id in doomed {
                            do { try await model.source.deleteGeofence(id: id) } catch { model.errorMessage = "Couldn't delete that place: \(error.localizedDescription)" }
                        }
                        await load()
                        model.markDataChanged()
                    }
                }
            } footer: {
                if !fences.isEmpty {
                    Text("Named places label drives and price charging. Tap one to change it.")
                }
            }
        }
        .overlay {
            // "No places yet" only after a read that worked: a failed or cancelled one isn't
            // proof there are none (and would invite adding Home twice).
            if fences.isEmpty, loadError == nil {
                if loaded {
                    ContentUnavailableView("No places yet", systemImage: "mappin", description: Text("Add Home to name drives and price home charging."))
                } else {
                    ProgressView()
                }
            }
        }
        .tlListStyle()
        .contentMargins(.bottom, inPane ? 0 : SettingsView.tabBarClearance, for: .scrollContent)
        .navigationTitle("Places")
        .toolbar(inPane ? .hidden : .automatic, for: .navigationBar)
        // Touching the side column, the list would reach in under the menu: stop short of it.
        // The margin gets the list's ground too; otherwise the stack's black shows through.
        .padding(.trailing, inPane ? TL.Space.s4 : 0)
        .background(TL.Palette.ground)
        .toolbar {
            if !inPane {
                Button { editing = newFence() } label: { Label("Add place", systemImage: "plus") }
            }
        }
        .sheet(item: $editing) { g in
            NavigationStack {
                GeofenceEditor(fence: g, car: carPosition, onSave: save,
                               onDelete: g.id.map { id in { try await delete(id) } })
            }
            // A sheet covers the panes and the rail: no inner edges.
            .environment(\.innerEdges, [])
        }
        // Reloads with the data: the demo's places are seeded just after launch.
        .task(id: model.dataVersion) { await load() }
    }

    private func load() async {
        do {
            let fresh = try await model.source.geofences()
            guard !Task.isCancelled else { return }
            fences = fresh
            loaded = true
            loadError = nil
        } catch {
            // Cancelled (the data changed again, or the screen went away): the next read follows.
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            // Keep the list as it was.
            loadError = "Couldn't load your places: \(error.localizedDescription)"
        }
    }

    private func save(_ fence: Geofence) async throws {
        _ = try await model.source.saveGeofence(fence)
        await load()
        model.markDataChanged()
    }

    private func delete(_ id: RecordID) async throws {
        try await model.source.deleteGeofence(id: id)
        await load()
        model.markDataChanged()
    }

    /// Where the car on screen was last seen, to start a place there.
    private var carPosition: GeofenceEditor.CarPosition? {
        guard let car = model.selectedVehicle, let s = model.status(for: car.vin).snapshot,
              let lat = s.latitude, let lon = s.longitude else { return nil }
        return .init(name: car.displayName, latitude: lat, longitude: lon)
    }

    /// The first place is Home, at the car if it's known (it usually sleeps there); later ones
    /// start empty.
    private func newFence() -> Geofence {
        // Only when the places are known to be none: an unread list may already have Home.
        let first = loaded && fences.isEmpty
        if first, let car = carPosition {
            return Geofence(name: "Home", latitude: car.latitude, longitude: car.longitude, radiusM: 50)
        }
        return Geofence(name: first ? "Home" : "", latitude: 0, longitude: 0, radiusM: 50)
    }

    static func priceLine(_ t: Tariff, _ f: Fmt) -> String {
        "\(f.money(t.pricePerUnit, currency: t.currencyCode)) per \(t.basis == .perMinute ? "min" : "kWh")\(t.windows.isEmpty ? "" : " + time-of-use")"
    }
}

/// Adds or changes a place: where it is (search, the car's spot, or a tap on the map), its radius,
/// and its electricity price with an optional off-peak window. Anything the website set that
/// isn't shown here (a session fee, more windows) is kept as it was.
struct GeofenceEditor: View {
    struct CarPosition: Equatable {
        var name: String
        var latitude: Double
        var longitude: Double
    }

    @Environment(\.dismiss) private var dismiss
    @State var fence: Geofence
    var car: CarPosition?
    let onSave: (Geofence) async throws -> Void
    var onDelete: (() async throws -> Void)?

    @State private var hasTariff = false
    /// The prices as typed: read when saving, so Save always gets what's in the field (a
    /// number-formatted field only commits when editing ends).
    @State private var priceText = ""
    @State private var currency = Locale.current.currency?.identifier ?? "USD"
    @State private var basis: Tariff.Basis = .energyUsed
    @State private var offPeak = false
    @State private var offPeakPriceText = ""
    @State private var offPeakStart = GeofenceEditor.time(minutes: 22 * 60)
    @State private var offPeakEnd = GeofenceEditor.time(minutes: 6 * 60)
    @State private var camera: MapCameraPosition = .automatic
    @State private var query = ""
    @State private var results: [Found] = []
    @State private var searching = false
    @State private var error: String?
    @State private var saving = false
    @State private var confirmingDelete = false

    /// An address search result.
    struct Found: Identifiable, Equatable {
        let id = UUID()
        var title: String
        var subtitle: String?
        var latitude: Double
        var longitude: Double
    }

    private var hasCoordinate: Bool {
        !(fence.latitude == 0 && fence.longitude == 0) && abs(fence.latitude) <= 90 && abs(fence.longitude) <= 180
    }

    private var coordinate: CLLocationCoordinate2D { .init(latitude: fence.latitude, longitude: fence.longitude) }

    var body: some View {
        Form {
            Section {
                TextField("Name", text: $fence.name, prompt: Text("Home"))
                    .textInputAutocapitalization(.words)
            } header: {
                Text("Name")
            }

            Section {
                MapReader { proxy in
                    Map(position: $camera) {
                        if hasCoordinate {
                            MapCircle(center: coordinate, radius: fence.radiusM)
                                .foregroundStyle(TL.Palette.ion.opacity(0.22))
                                .stroke(TL.Palette.ion, lineWidth: 1)
                            Marker(fence.name.isEmpty ? "Place" : fence.name, coordinate: coordinate)
                                .tint(TL.Palette.ion)
                        }
                    }
                    .onTapGesture { point in
                        if let c = proxy.convert(point, from: .local) { move(to: c.latitude, c.longitude, recenter: false) }
                    }
                }
                .frame(height: 240)
                .listRowInsets(EdgeInsets())
                .accessibilityLabel(hasCoordinate ? "Map of \(fence.name.isEmpty ? "the place" : fence.name)" : "Map")
                .accessibilityHint("Tap the map to move the place there.")

                Text(hasCoordinate
                     ? "Tap the map to move the place. \(fence.latitude.formatted(.number.precision(.fractionLength(5)))), \(fence.longitude.formatted(.number.precision(.fractionLength(5))))"
                     : "Search for the address, or tap the map where the place is.")
                    .font(TL.Typeface.caption)
                    .foregroundStyle(TL.Palette.inkMuted)

                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(TL.Palette.inkMuted).accessibilityHidden(true)
                    TextField("Search for an address", text: $query)
                        .textContentType(.fullStreetAddress)
                        .submitLabel(.search)
                        .onSubmit { Task { await search() } }
                    if searching { ProgressView() }
                }
                ForEach(results) { r in
                    Button {
                        move(to: r.latitude, r.longitude, recenter: true)
                        if fence.name.trimmingCharacters(in: .whitespaces).isEmpty { fence.name = r.title }
                        results = []
                        query = ""
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(r.title).foregroundStyle(TL.Palette.ink)
                            if let s = r.subtitle { Text(s).font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted) }
                        }
                    }
                }
                if let car {
                    Button {
                        move(to: car.latitude, car.longitude, recenter: true)
                    } label: {
                        Label("Use where \(car.name) was last seen", systemImage: "car.side")
                    }
                }

                Stepper {
                    Text("Radius \(Int(fence.radiusM.rounded())) m")
                } onIncrement: {
                    fence.radiusM = Self.radiusStep(fence.radiusM, up: true)
                } onDecrement: {
                    fence.radiusM = Self.radiusStep(fence.radiusM, up: false)
                }
                .accessibilityValue("\(Int(fence.radiusM.rounded())) metres")
            } header: {
                Text("Where")
            }

            Section {
                Toggle("Track charging cost here", isOn: $hasTariff)
                if hasTariff {
                    Picker("Billed on", selection: $basis) {
                        Text("Energy from the wall").tag(Tariff.Basis.energyUsed)
                        Text("Energy into the battery").tag(Tariff.Basis.energyAdded)
                        Text("Minutes").tag(Tariff.Basis.perMinute)
                    }
                    LabeledContent("Price per \(basis == .perMinute ? "minute" : "kWh")") {
                        TextField("0.32", text: $priceText)
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                    }
                    LabeledContent("Currency") {
                        TextField("USD", text: $currency)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .multilineTextAlignment(.trailing)
                            .onChange(of: currency) { _, v in if v.count > 3 { currency = String(v.prefix(3)) } }
                    }
                    Toggle("Off-peak rate", isOn: $offPeak)
                    if offPeak {
                        DatePicker("From", selection: $offPeakStart, displayedComponents: .hourAndMinute)
                        DatePicker("Until", selection: $offPeakEnd, displayedComponents: .hourAndMinute)
                        LabeledContent("Off-peak price") {
                            TextField("0.12", text: $offPeakPriceText)
                                .keyboardType(.decimalPad)
                                .multilineTextAlignment(.trailing)
                        }
                    }
                }
            } header: {
                Text("Electricity price")
            } footer: {
                if hasTariff { Text("Off-peak times are in this iPhone's time zone, which FZERO's server uses for your account.") }
            }

            if let error {
                Section { Text(error).foregroundStyle(TL.Palette.taillight) }
            }

            if onDelete != nil {
                Section {
                    Button("Delete place", role: .destructive) { confirmingDelete = true }
                }
            }
        }
        .tlListStyle()
        .navigationTitle(fence.id == nil ? "New place" : (fence.name.isEmpty ? "Place" : fence.name))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button(saving ? "Saving…" : "Save") { Task { await save() } }.disabled(saving)
            }
        }
        .confirmationDialog("Delete \(fence.name.isEmpty ? "this place" : fence.name)?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Delete place", role: .destructive) { Task { await delete() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Drives and charges there lose its name, and charging there is no longer priced. The website loses it too.")
        }
        .onAppear(perform: fill)
    }

    // MARK: Editing

    private func fill() {
        if hasCoordinate {
            camera = .region(MKCoordinateRegion(center: coordinate, latitudinalMeters: 600, longitudinalMeters: 600))
        }
        guard let t = fence.tariff else { return }
        hasTariff = true
        priceText = Self.fieldText(t.pricePerUnit)
        basis = t.basis
        currency = t.currencyCode
        if let w = t.windows.first {
            offPeak = true
            offPeakPriceText = Self.fieldText(w.pricePerUnit)
            offPeakStart = Self.time(minutes: w.startMinute)
            offPeakEnd = Self.time(minutes: w.endMinute)
        }
    }

    private func move(to latitude: Double, _ longitude: Double, recenter: Bool) {
        fence.latitude = latitude
        fence.longitude = longitude
        error = nil
        if recenter {
            withAnimation { camera = .region(MKCoordinateRegion(center: coordinate, latitudinalMeters: 600, longitudinalMeters: 600)) }
        }
    }

    private func search() async {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        searching = true
        defer { searching = false }
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = text
        request.resultTypes = [.address, .pointOfInterest]
        if hasCoordinate { request.region = MKCoordinateRegion(center: coordinate, latitudinalMeters: 50_000, longitudinalMeters: 50_000) }
        do {
            let response = try await MKLocalSearch(request: request).start()
            results = response.mapItems.prefix(5).map { item in
                let p = item.placemark
                return Found(title: item.name ?? p.title ?? text, subtitle: p.title == item.name ? nil : p.title,
                             latitude: p.coordinate.latitude, longitude: p.coordinate.longitude)
            }
            error = results.isEmpty ? "Nothing found for \"\(text)\". Try the full street address." : nil
        } catch {
            results = []
            self.error = "Couldn't search for that address. Check the connection, or tap the map instead."
        }
    }

    /// The place as entered, or what to fix first (the website's checks).
    private func edited() -> Result<Geofence, UserFacingError> {
        var g = fence
        g.name = g.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !g.name.isEmpty else { return .failure(UserFacingError("Give the place a name.")) }
        guard hasCoordinate else { return .failure(UserFacingError("Choose where the place is: search for the address, or tap the map.")) }
        guard (10...5000).contains(g.radiusM) else { return .failure(UserFacingError("Radius must be between 10 and 5,000 m.")) }
        guard hasTariff else {
            g.tariff = nil
            return .success(g)
        }
        guard let price = Self.parsePrice(priceText), price.isFinite, price >= 0 else {
            return .failure(UserFacingError("Enter the price as a positive number."))
        }
        let code = currency.trimmingCharacters(in: .whitespaces).uppercased()
        // Start from what was saved, so a session fee or extra windows set on the website stay.
        var t = g.tariff ?? Tariff(pricePerUnit: price)
        t.basis = basis
        t.pricePerUnit = price
        t.currencyCode = code.count == 3 ? code : "USD"
        if offPeak {
            guard let offPeakPrice = Self.parsePrice(offPeakPriceText), offPeakPrice.isFinite, offPeakPrice >= 0 else {
                return .failure(UserFacingError("Enter the off-peak price as a positive number."))
            }
            let window = Tariff.Window(startMinute: Self.minutes(offPeakStart), endMinute: Self.minutes(offPeakEnd), pricePerUnit: offPeakPrice)
            if t.windows.isEmpty { t.windows = [window] } else { t.windows[0] = window }
        } else {
            t.windows = []
        }
        g.tariff = t
        return .success(g)
    }

    private func save() async {
        switch edited() {
        case .failure(let problem):
            error = problem.message
        case .success(let g):
            saving = true
            defer { saving = false }
            do {
                try await onSave(g)
                dismiss()
            } catch {
                self.error = "Couldn't save \(g.name): \(error.localizedDescription)"
            }
        }
    }

    private func delete() async {
        guard let onDelete else { return }
        do {
            try await onDelete()
            dismiss()
        } catch {
            self.error = "Couldn't delete that place: \(error.localizedDescription)"
        }
    }

    // MARK: Helpers

    /// A price as typed: "0.25" or "0,25" (the decimal key gives this iPhone's separator), with
    /// no thousands grouping. nil when it isn't one number. A locale-aware number parser isn't
    /// used: in English it reads "0,25" as 25.
    private static func parsePrice(_ text: String) -> Double? {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return nil }
        if let separator = Locale.current.decimalSeparator, separator != "." {
            t = t.replacingOccurrences(of: separator, with: ".")
        }
        t = t.replacingOccurrences(of: ",", with: ".")
        guard t.filter({ $0 == "." }).count <= 1 else { return nil }
        return Double(t)
    }

    /// A saved price for its field, in this iPhone's decimal separator, ungrouped and unrounded.
    private static func fieldText(_ v: Double) -> String {
        v.formatted(.number.grouping(.never).precision(.fractionLength(0...6)))
    }

    /// Radius steps: fine near the car, coarser for a big site.
    private static func radiusStep(_ r: Double, up: Bool) -> Double {
        let step: Double = up ? (r < 100 ? 10 : r < 500 ? 25 : r < 1000 ? 50 : 250)
                              : (r <= 100 ? 10 : r <= 500 ? 25 : r <= 1000 ? 50 : 250)
        let next = up ? r + step : r - step
        return min(5000, max(10, (next / step).rounded() * step))
    }

    /// Today at `minutes` after midnight, for the time pickers.
    private static func time(minutes: Int) -> Date {
        Calendar.current.date(bySettingHour: (minutes / 60) % 24, minute: minutes % 60, second: 0, of: Date()) ?? Date()
    }

    private static func minutes(_ date: Date) -> Int {
        let c = Calendar.current.dateComponents([.hour, .minute], from: date)
        return (c.hour ?? 0) * 60 + (c.minute ?? 0)
    }
}

// MARK: - About and credits

struct AboutView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            Section {
                FZEROWordmark(lightBar: true)
                    .frame(width: 180)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, TL.Space.s4)
                    .listRowBackground(Color.clear)
            }
            Section {
                LabeledContent("Version", value: SettingsView.version)
            }
            Section {
                Text("FZERO is an independent app. It isn't affiliated with Tesla, Inc. or the TeslaMate project. Tesla and its model names are trademarks of Tesla, Inc.")
                Text("When to read the car and when to let it sleep follows the approach TeslaMate made popular.")
            }
            Section("Privacy") {
                Text("Your cars are read and logged by FZERO's server, which this app signs in to with your email. The app never signs in to Tesla or calls Tesla's API, and it doesn't track this iPhone's location. It loads Tesla's public configurator pictures of your car. The demo car stays on this iPhone.")
                // The website's privacy page; hidden in a build that doesn't know its server.
                if let url = model.config?.origin.appending(path: "privacy") {
                    Link("Privacy policy", destination: url)
                }
            }
        }
        .tlListStyle()
        .contentMargins(.bottom, SettingsView.tabBarClearance, for: .scrollContent)
        .navigationTitle("About")
    }
}

/// Where the car pictures, maps and addresses come from, with the credits their licences ask for.
struct CreditsView: View {
    var body: some View {
        List {
            Section {
                Text("A Model 3 or Model Y is shown in its own paint by Tesla's configurator, in its own wheels when FZERO knows them. Other cars, which the configurator can't draw, and any car until it has reported its paint, get a photo of their model from Wikimedia Commons, with the background removed and scaled down.")
            } header: {
                Text("Car pictures")
            }
            Section {
                ForEach(VehiclePhoto.all) { photo in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(photo.label).font(TL.Typeface.bodyStrong)
                        Text(Self.credit(photo)).font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted)
                    }
                }
            } header: {
                Text("Photos")
            }
            Section {
                Text("Maps are Apple Maps. Street addresses are © OpenStreetMap contributors, looked up with Nominatim by FZERO's server.")
                Link("OpenStreetMap copyright and licence", destination: URL(string: "https://www.openstreetmap.org/copyright")!)
                Text("Icons are SF Symbols.")
            } header: {
                Text("Maps and addresses")
            }
            Section {
                Text("Tesla and its model names are trademarks of Tesla, Inc.; FZERO isn't affiliated with Tesla.")
            }
        }
        .tlListStyle()
        .contentMargins(.bottom, SettingsView.tabBarClearance, for: .scrollContent)
        .navigationTitle("Credits")
    }

    /// "<title> by <author>, <licence>." with links to the original and the licence, and what was
    /// changed when the licence asks for it.
    private static func credit(_ p: VehiclePhoto) -> AttributedString {
        var title = AttributedString(p.title)
        title.link = p.source
        var license = AttributedString(p.license.rawValue)
        license.link = p.license.url
        var s = title + AttributedString(" by \(p.author), ") + license + AttributedString(".")
        if p.license.requiresAttribution { s += AttributedString(" \(p.changes)") }
        return s
    }
}
