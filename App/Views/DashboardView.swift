import SwiftUI
import TeslaLinkCore

/// Car: the car and its battery, everything its latest reading says, recent drives and the week in
/// numbers (Car and iPad artboards; web/src/screens/Car.tsx). The header says how fresh the
/// reading is and when the next one comes; Refresh reads the car now (never waking it).
///
/// On the open Duo the right pane carries the map, the week and live charging (`CompanionPane`),
/// so this side keeps to the car itself.
struct DashboardView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.paneSelection) private var pane
    @Environment(\.tabIsActive) private var tabIsActive
    @Environment(\.showSection) private var showSection
    @Environment(\.openURL) private var openURL
    @State private var data = CarData()
    @State private var refreshNote: String?
    @State private var width: CGFloat = 0

    var body: some View {
        ScrollView {
            VStack(spacing: TL.Space.s4) {
                if let vehicle = model.selectedVehicle {
                    car(vehicle)
                } else {
                    noCar
                }
            }
            .padding(.horizontal, TL.Space.s4)
            .padding(.bottom, TL.Space.s6)
            .frame(maxWidth: 1000)
            .frame(maxWidth: .infinity)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        }
        .tlScreen()
        .refreshable {
            // Pull to refresh: the server reads the car now (it never wakes it).
            await model.refresh()
        }
        // Pauses while another tab is in front (PhoneRoot keeps this one alive).
        .task(id: loadKey) {
            guard let key = loadKey else { return }
            let fresh = await CarData.load(model.source, vin: key.vin, status: model.status(for: key.vin))
            if !Task.isCancelled { data = fresh }
        }
        .onChange(of: model.selectedVehicle?.vin) { refreshNote = nil }
    }

    private var loadKey: CarData.Key? {
        guard tabIsActive, let vin = model.selectedVehicle?.vin else { return nil }
        return CarData.Key(vin: vin, version: model.dataVersion)
    }

    // MARK: No car

    @ViewBuilder private var noCar: some View {
        ScreenHeader(title: Text("Your car")) {
            if model.isDemo { DemoBadge() }
        }
        if let error = model.loadError {
            NoticeCallout(error, tone: .taillight)
        } else if !model.vehiclesLoaded {
            // Still reading the cars (after sign-in, or leaving the demo): not "no cars" yet.
            ProgressView().tint(TL.Palette.steel).padding(.top, TL.Space.s12)
        } else {
            Card(title: "") {
                EmptyNote(symbol: "car.side", title: "No cars yet",
                          text: "Cars appear here once a Tesla account is linked on the website.")
                if let url = model.websiteSettingsURL {
                    Button("Open the website's Settings") { openURL(url) }
                        .buttonStyle(.tlSecondary)
                        .frame(maxWidth: .infinity)
                }
            }
        }
    }

    // MARK: The car

    @ViewBuilder private func car(_ vehicle: Vehicle) -> some View {
        let status = model.status(for: vehicle.vin)
        let snap = status.snapshot
        let d = data.matching(vehicle.vin)
        let f = Fmt(model.settings.units)
        let duo = pane != nil
        let wide = !duo && width >= 700
        let live = status.liveCharge(in: d.charges)

        header(vehicle, status: status, data: d)
        statusRow(vehicle, status: status, f: f)
        if let error = status.pollError {
            NoticeCallout("The last reading didn't work: \(error)")
        }
        if let error = model.loadError {
            NoticeCallout(error, tone: .taillight)
        }

        if duo {
            hero(vehicle, status: status, f: f)
        } else if wide {
            HStack(alignment: .top, spacing: TL.Space.s4) {
                hero(vehicle, status: status, f: f).frame(maxWidth: .infinity)
                second(vehicle, status: status, live: live, data: d, f: f).frame(maxWidth: .infinity)
            }
        } else {
            hero(vehicle, status: status, f: f)
            second(vehicle, status: status, live: live, data: d, f: f)
        }

        if let snap {
            RightNowPanel(snapshot: snap, status: status, drive: status.liveDrive(in: d.drives), f: f,
                          groupColumns: width >= 900 ? 2 : 1, readoutColumns: width >= 420 ? 3 : 2)
        }
        // Keyed by car: switching cars starts the panel afresh instead of carrying answers over.
        ControlsPanel(vin: vehicle.vin, name: vehicle.displayName, snapshot: snap, asleep: status.isAsleep, logging: status.logging)
            .id(vehicle.vin)

        if !duo {
            CarWeekPanels(vehicle: vehicle, status: status, data: d, wide: wide,
                          onSeeAll: showSection.map { show in { show(.drives) } })
        }
        if status.isDriving, d.drives.contains(where: \.isOpen) {
            ScreenCaption("A drive is in progress; its totals update as the car reports.")
        }
    }

    /// "Model Y · 74D · Home" over the car's name.
    private func header(_ vehicle: Vehicle, status: ServerCarStatus, data: CarData) -> some View {
        // The latest report first: the vehicles row only has what was known when it was linked.
        let config = status.snapshot?.config ?? vehicle.config
        let modelName = config.flatMap { $0.model == .unknown ? nil : $0.model.displayName }
        let trim = config?.trimBadging.flatMap { $0.isEmpty ? nil : $0.uppercased() }
        let place = status.placeLabel(fences: data.fences, drives: data.drives)
        let label = [modelName, trim, place].compactMap { $0 }.joined(separator: " · ")
        return ScreenHeader(label: label.isEmpty ? nil : label, title: Text(vehicle.displayName)) {
            HStack(spacing: TL.Space.s2) {
                if model.isDemo { DemoBadge() }
                if model.vehicles.count > 1 { vehicleSwitcher }
            }
        }
    }

    /// The state chip, Wake (asleep and logged), Refresh, then how fresh the reading is.
    private func statusRow(_ vehicle: Vehicle, status: ServerCarStatus, f: Fmt) -> some View {
        VStack(alignment: .leading, spacing: TL.Space.s2) {
            HStack(alignment: .top, spacing: TL.Space.s2) {
                StateChip(state: status.state, detail: chipDetail(status, f))
                Spacer(minLength: 0)
                // Keyed by car: a switch starts both afresh instead of carrying their state over.
                if status.logging, status.isAsleep {
                    WakeButton(vin: vehicle.vin, name: vehicle.displayName)
                        .id(vehicle.vin)
                }
                RefreshButton(vin: vehicle.vin, note: $refreshNote)
                    .id(vehicle.vin)
            }
            FreshnessLine(status: status)
            if let refreshNote {
                Text(refreshNote).font(TL.Typeface.caption).foregroundStyle(TL.Palette.ink)
                    .accessibilityAddTraits(.updatesFrequently)
            }
        }
    }

    private func chipDetail(_ s: ServerCarStatus, _ f: Fmt) -> String? {
        guard let snap = s.snapshot else { return nil }
        switch s.state {
        case .charging: return snap.chargerPowerKw.map { f.power($0) }
        case .driving: return snap.speedKmh.map { f.speed($0) }
        case .updating: return snap.softwareUpdateDownloadPercent.map { "\($0)%" }
        default: return nil
        }
    }

    /// 44 pt chamfered button that picks another car (only with more than one).
    private var vehicleSwitcher: some View {
        Menu {
            ForEach(model.vehicles) { v in
                Button(v.displayName) { model.settings.selectedVIN = v.vin }
            }
        } label: {
            Image(systemName: "arrow.left.arrow.right")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(TL.Palette.inkMuted)
                .frame(width: 44, height: 44)
                .background(ChamferedRectangle(cut: TL.Chamfer.sm).fill(TL.Palette.surface2))
        }
        .accessibilityLabel("Switch car")
    }

    // MARK: Hero

    /// The car, its battery, and the glance row: locks (or what's open), Sentry, temperatures.
    private func hero(_ vehicle: Vehicle, status: ServerCarStatus, f: Fmt) -> some View {
        let snap = status.snapshot
        let config = snap?.config ?? vehicle.config
        let open = snap.flatMap(Self.openParts)
        return Card(title: "", hero: true) {
            VehicleVisual(vin: vehicle.vin, config: config, name: vehicle.displayName,
                          charging: status.isCharging, portOpen: snap?.chargePortDoorOpen ?? false)
            if let level = snap?.batteryLevel {
                BatteryBar(level: level, limit: snap?.chargeLimitSoc, charging: status.isCharging, note: batteryNote(snap, status: status, f: f))
            } else {
                Text("Battery level appears after the car next reports.").font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted)
            }
            ReadoutGrid(columns: width >= 420 ? 4 : 2, ruled: true) {
                Readout(label: open != nil ? "Open" : "Locks", value: open ?? Glance.word(snap?.locked, "Locked", "Unlocked"),
                        tone: open != nil || snap?.locked == false ? TL.Palette.taillight : TL.Palette.ink)
                Readout(label: "Sentry", value: Glance.word(snap?.sentryMode, "On", "Off"),
                        tone: snap?.sentryMode == true ? TL.Palette.amber : TL.Palette.ink)
                Readout(label: "Inside", value: f.degrees(snap?.insideTempC))
                Readout(label: "Outside", value: f.degrees(snap?.outsideTempC))
            }
        }
    }

    /// "80% in 1 h 05 min" while charging, else the range.
    private func batteryNote(_ s: VehicleSnapshot?, status: ServerCarStatus, f: Fmt) -> Text? {
        guard let s else { return nil }
        if status.isCharging, let minutes = s.minutesToFullCharge, minutes > 0 {
            return Text("\(s.chargeLimitSoc ?? 100)% in ")
                + Text(f.duration(minutes: Double(minutes))).font(TL.Typeface.display(13, .medium)).foregroundColor(TL.Palette.ink)
        }
        guard let range = s.ratedRangeKm else { return nil }
        return Text("Range ") + Text(f.distance(range, digits: 0)).font(TL.Typeface.display(17, .medium)).foregroundColor(TL.Palette.ink)
    }

    /// What's open, for the glance row: a door, the frunk or the trunk; nil when all is shut.
    static func openParts(_ s: VehicleSnapshot) -> String? {
        if s.doorsOpen.anyDoorOpen { return "Door" }
        if s.doorsOpen.frontTrunk { return "Frunk" }
        if s.doorsOpen.rearTrunk { return "Trunk" }
        return nil
    }

    // MARK: Beside the hero

    /// Charging now (while it charges), else where the car is.
    @ViewBuilder private func second(_ vehicle: Vehicle, status: ServerCarStatus, live: ChargeSession?, data: CarData, f: Fmt) -> some View {
        if let live {
            let fence = live.geofenceID.flatMap { data.fenceMap[$0] }
            let place = ServerCarStatus.placeName(geofenceID: live.geofenceID, address: live.address, fences: data.fenceMap)
            Card(title: "Charging now · \(place)", aside: AnyView(
                NavigationLink { LiveChargeView(vin: vehicle.vin, backTitle: "Car") } label: { PanelLinkLabel("Details") }
                    .buttonStyle(.plain)
                    .accessibilityHint("Shows the live charging session"))) {
                ReadoutGrid(columns: 3) {
                    Metric(label: "Added", value: f.added(live.energyAddedKwh), tone: TL.Palette.charge)
                    Metric(label: "Power", value: f.power(status.snapshot?.chargerPowerKw))
                    Metric(label: "Cost so far", value: f.cost(live.cost, currency: fence?.tariff?.currencyCode))
                }
                SessionCharts(samples: data.samples(of: live), live: true, tariff: fence?.tariff, compact: true)
            }
        } else {
            CarMapPanel(vehicle: vehicle, status: status, data: data)
        }
    }
}

/// Everything else the latest reading says, grouped: what the car is doing (driving or charging),
/// its battery, the cabin, tires and the car itself. The hero has the battery level, range, locks,
/// Sentry and temperatures, so they aren't repeated here.
struct RightNowPanel: View {
    let snapshot: VehicleSnapshot
    let status: ServerCarStatus
    /// The drive in progress, for its distance and time.
    let drive: Drive?
    let f: Fmt
    var groupColumns = 1
    var readoutColumns = 2

    var body: some View {
        let s = snapshot
        let plugged = s.chargingState != nil && s.chargingState != .disconnected
        Card(title: "Right now", aside: AnyView(Text("As of \(Glance.clock(s.timestamp))").font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted))) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: TL.Space.s6, alignment: .top), count: groupColumns),
                      alignment: .leading, spacing: TL.Space.s4) {
                if status.isDriving { driving(s) }
                if plugged { charging(s) } else { battery(s) }
                cabin(s)
                if let tires = s.tirePressureBar { self.tires(tires) }
                carGroup(s)
            }
        }
    }

    private func group(_ label: String, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: TL.Space.s3) {
            Rectangle().fill(TL.Palette.edge).frame(height: 1)
            Text(label).tlLabel().foregroundStyle(TL.Palette.ink).accessibilityAddTraits(.isHeader)
            ReadoutGrid(columns: readoutColumns) { content() }
        }
    }

    private func driving(_ s: VehicleSnapshot) -> some View {
        group("Driving") {
            Metric(label: "Speed", value: f.speed(s.speedKmh), tone: TL.Palette.ion)
            Metric(label: "Power", value: f.power(s.powerKw), tone: (s.powerKw ?? 0) < 0 ? TL.Palette.charge : TL.Palette.ink)
            Readout(label: "Gear", value: Self.gearName(s.shiftState))
            Readout(label: "Heading", value: s.heading.map(Glance.compass) ?? "–")
            if let drive {
                Metric(label: "This drive", value: f.distance(drive.distanceKm))
                Metric(label: "Driving for", value: f.duration(minutes: max(0, s.timestamp.timeIntervalSince(drive.startDate) / 60)))
            }
        }
    }

    private func charging(_ s: VehicleSnapshot) -> some View {
        let active = s.chargingState == .charging
        let ac = s.chargerVoltage != nil && (s.chargerActualCurrent ?? 0) > 0
        let supply = ac ? "\(Int(s.chargerVoltage!.rounded())) V · \(Int(s.chargerActualCurrent!.rounded())) A"
            : s.fastChargerPresent == true ? (s.fastChargerType ?? "DC") : "–"
        return group(active ? "Charging" : "Plugged in") {
            Readout(label: "State", value: Self.chargingWords(s.chargingState), tone: active ? TL.Palette.charge : TL.Palette.ink)
            Metric(label: "Power", value: f.power(s.chargerPowerKw))
            Readout(label: "Supply", value: supply)
            Metric(label: "Added", value: f.energy(s.chargeEnergyAddedKwh))
            Readout(label: "Limit", value: s.chargeLimitSoc.map { "\($0)%" } ?? "–")
            Metric(label: "To limit", value: active ? f.duration(minutes: s.minutesToFullCharge.map(Double.init)) : "–")
        }
    }

    private func battery(_ s: VehicleSnapshot) -> some View {
        group("Battery") {
            if let est = s.estimatedRangeKm { Metric(label: "Estimated", value: f.distance(est, digits: 0)) }
            Readout(label: "Usable", value: s.usableBatteryLevel.map { "\($0)%" } ?? "–")
            Readout(label: "Charge limit", value: s.chargeLimitSoc.map { "\($0)%" } ?? "–")
            Readout(label: "Charge port", value: Glance.word(s.chargePortDoorOpen, "Open", "Closed"),
                    tone: s.chargePortDoorOpen == true ? TL.Palette.ion : TL.Palette.ink)
        }
    }

    private func cabin(_ s: VehicleSnapshot) -> some View {
        let climate = s.isClimateOn.map { $0 ? (s.isPreconditioning == true ? "Preconditioning" : "On") : "Off" } ?? "–"
        let doorsOpen = s.doorsOpen.anyDoorOpen
        return group("Cabin") {
            Readout(label: "Climate", value: climate, tone: s.isClimateOn == true ? TL.Palette.ion : TL.Palette.ink)
            if let mode = Self.keeperName(s.climateKeeperMode) { Readout(label: "Mode", value: mode, tone: TL.Palette.ion) }
            Readout(label: "Doors", value: doorsOpen ? "Open" : "Closed", tone: doorsOpen ? TL.Palette.taillight : TL.Palette.ink)
            Readout(label: "Trunks", value: Self.trunkWords(s.doorsOpen), tone: s.doorsOpen.anyTrunkOpen ? TL.Palette.taillight : TL.Palette.ink)
            Readout(label: "Windows", value: Glance.word(s.windowsOpen, "Open", "Closed"), tone: s.windowsOpen == true ? TL.Palette.amber : TL.Palette.ink)
            Readout(label: "Driver", value: Glance.word(s.isUserPresent, "In the car", "Away"))
        }
    }

    private func tires(_ t: TirePressures) -> some View {
        group("Tires") {
            Metric(label: "Front left", value: f.pressure(t.frontLeft), tone: Self.tireTone(t.frontLeft))
            Metric(label: "Front right", value: f.pressure(t.frontRight), tone: Self.tireTone(t.frontRight))
            Metric(label: "Rear left", value: f.pressure(t.rearLeft), tone: Self.tireTone(t.rearLeft))
            Metric(label: "Rear right", value: f.pressure(t.rearRight), tone: Self.tireTone(t.rearRight))
        }
    }

    private func carGroup(_ s: VehicleSnapshot) -> some View {
        group("Car") {
            Metric(label: "Odometer", value: f.distance(s.odometerKm, digits: 0))
            Readout(label: "Software", value: s.softwareVersion?.split(separator: " ").first.map(String.init) ?? "–", mono: true)
            if let update = Self.updateWords(s) { Readout(label: "Update", value: update, tone: TL.Palette.amber) }
            if let blocker = status.sleepBlocker, status.state != .asleep {
                Readout(label: "Awake because", value: blocker.prefix(1).uppercased() + blocker.dropFirst(), tone: TL.Palette.amber)
            }
        }
    }

    // MARK: Words

    /// Below 2.6 bar (about 38 psi) is worth a look; Tesla warns lower still.
    static func tireTone(_ bar: Double?) -> Color { (bar ?? 99) < 2.6 ? TL.Palette.amber : TL.Palette.ink }

    static func gearName(_ g: ShiftState?) -> String {
        switch g {
        case .park: "Park"
        case .drive: "Drive"
        case .reverse: "Reverse"
        case .neutral: "Neutral"
        case nil: "–"
        }
    }

    static func chargingWords(_ s: ChargingState?) -> String {
        switch s {
        case .charging: "Charging"
        case .complete: "Complete"
        case .stopped: "Stopped"
        case .starting: "Starting"
        case .noPower: "No power"
        case .disconnected, nil: "–"
        }
    }

    static func keeperName(_ mode: String?) -> String? {
        switch mode {
        case "dog": "Dog mode"
        case "camp": "Camp mode"
        case "on": "Keep on"
        default: nil
        }
    }

    static func trunkWords(_ d: DoorState) -> String {
        if d.frontTrunk && d.rearTrunk { return "Both open" }
        if d.frontTrunk { return "Frunk open" }
        if d.rearTrunk { return "Trunk open" }
        return "Closed"
    }

    /// A software update in the works, in words; nil when there's none.
    static func updateWords(_ s: VehicleSnapshot) -> String? {
        switch s.softwareUpdateStatus {
        case nil, "": return nil
        case "available": return "Available"
        case "scheduled": return "Scheduled"
        case "downloading": return s.softwareUpdateDownloadPercent.map { "Downloading \($0)%" } ?? "Downloading"
        case "downloading_wifi_wait": return "Waiting for Wi-Fi"
        case "installing": return "Installing"
        case let other?:
            let words = other.replacingOccurrences(of: "_", with: " ")
            return words.prefix(1).uppercased() + words.dropFirst()
        }
    }
}
