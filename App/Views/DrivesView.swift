import Charts
import MapKit
import SwiftUI
import TeslaLinkCore

/// Drives: this week's numbers, then every drive grouped by day (Drives artboard;
/// web/src/screens/Drives.tsx).
struct DrivesView: View {
    /// The screen this was pushed from ("Car"); nil on the Drives tab itself.
    var backTitle: String?
    @Environment(AppModel.self) private var model
    @Environment(\.tabIsActive) private var tabIsActive
    /// Set on the open Duo: a row selects into the right pane instead of pushing.
    @Environment(\.paneSelection) private var pane
    @State private var drives: [Drive] = []
    @State private var fences: [RecordID: Geofence] = [:]
    @State private var loadedVIN: String?
    /// How far back the list goes; "Show earlier drives" adds 90 days.
    @State private var days = 60

    private struct Key: Equatable {
        var vin: String
        var version: Int
        var days: Int
    }

    var body: some View {
        let f = Fmt(model.settings.units)
        let vehicle = model.selectedVehicle
        let state = model.status(for: vehicle?.vin ?? "").state
        let shown = (loadedVIN == vehicle?.vin ? drives : [])
            .map { $0.withShownEnergy(learnedKwhPerKm: vehicle?.efficiencyKwhPerKm, fromServer: !model.isDemo) }
        let weekStart = Date().addingTimeInterval(-7 * 86_400)
        let week = shown.filter { $0.listedAt >= weekStart && !$0.isOpen }
        let weekStats = PeriodStats(drives: week, charges: [])
        let weekEnergy = week.contains { $0.energyUsedKwh != nil } ? week.approx + f.energy(weekStats.energyUsedKwh) : "–"
        let typical = DriveRow.typicalEfficiency(shown)

        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                ScreenHeader(back: backTitle, label: vehicle?.displayName, title: "Drives")
                TileGrid {
                    StatTile(title: "Last 7 days", value: f.distance(weekStats.distanceKm, digits: 0))
                    StatTile(title: "Drives", value: "\(week.count)")
                    StatTile(title: "Energy", value: weekEnergy)
                    StatTile(title: "Efficiency", value: weekStats.efficiencyWhPerKm.map { week.approx + f.efficiency(whPerKm: $0) } ?? "–",
                             tone: TL.Palette.charge)
                }
                if shown.isEmpty {
                    Card(title: "", lightbar: false) {
                        EmptyNote(symbol: "road.lanes", title: "No drives yet",
                                  text: "Drives appear here after the car has been driven with FZERO connected.")
                    }
                } else {
                    ForEach(groupedByDay(shown), id: \.0) { day, items in
                        DayHeader(title: Glance.dayLabel(day, long: true), total: f.distance(items.compactMap(\.distanceKm).reduce(0, +)))
                        RowGroup {
                            ForEach(items) { d in
                                let live = ServerCarStatus.driveIsLive(d, state: state)
                                let row = DriveRow(drive: d, fences: fences, f: f, typicalWhPerKm: typical, live: live)
                                    .tlRow(highlight: live ? TL.Palette.ion : nil, selected: pane?.drive?.id == d.id)
                                Group {
                                    if let pane {
                                        Button { pane.drive = d } label: { row }
                                            .accessibilityAddTraits(pane.drive?.id == d.id ? .isSelected : [])
                                    } else {
                                        NavigationLink(value: d) { row }
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    Button("Show earlier drives") { days += 90 }
                        .buttonStyle(.tlGhost)
                        .frame(maxWidth: .infinity)
                        .padding(.top, TL.Space.s2)
                }
            }
            .padding(.horizontal, TL.Space.s4)
            .padding(.bottom, TL.Space.s6)
            .frame(maxWidth: 1000)
            .frame(maxWidth: .infinity)
        }
        .tlScreen()
        .navigationDestination(for: Drive.self) { DriveDetailView(drive: $0) }
        // Pauses while another tab is in front (PhoneRoot keeps this one alive).
        .task(id: loadKey) { if let key = loadKey { await load(key) } }
        .refreshable { if let key = loadKey { await load(key) } }
        .onChange(of: pane != nil, initial: true) { _, _ in syncSelection() }
    }

    private var loadKey: Key? {
        guard tabIsActive, let vin = model.selectedVehicle?.vin else { return nil }
        return Key(vin: vin, version: model.dataVersion, days: days)
    }

    /// Open Duo: keep the right pane on a current copy of the selected drive (it may still be
    /// growing), defaulting to the newest.
    private func syncSelection() {
        guard let pane else { return }
        let vin = model.selectedVehicle?.vin
        // Another car's drive (picked before a switch) never stays in the pane.
        if let picked = pane.drive, picked.vin != vin { pane.drive = nil }
        // This car's drives not loaded yet (the list may still be the last car's): keep the selection.
        guard loadedVIN == vin, !drives.isEmpty else { return }
        pane.drive = drives.first { $0.id == pane.drive?.id } ?? drives.first
    }

    private func groupedByDay(_ drives: [Drive]) -> [(Date, [Drive])] {
        let cal = Calendar.current
        return Dictionary(grouping: drives) { cal.startOfDay(for: $0.listedAt) }
            .sorted { $0.key > $1.key }
            .map { ($0.key, $0.value.sorted { $0.listedAt > $1.listedAt }) }
    }

    private func load(_ key: Key) async {
        let source = model.source
        async let list = (try? await source.drives(vin: key.vin, from: Date().addingTimeInterval(-Double(key.days) * 86_400))) ?? []
        async let places = (try? await source.geofences()) ?? []
        let (fresh, freshFences) = await (list, places)
        guard !Task.isCancelled else { return }
        drives = fresh.sorted { $0.listedAt > $1.listedAt }
        fences = ServerCarStatus.fenceMap(freshFences)
        loadedVIN = key.vin
        syncSelection()
    }
}

/// One drive: its route sketch, from → to, when and how long, distance and efficiency.
struct DriveRow: View {
    let drive: Drive
    let fences: [RecordID: Geofence]
    let f: Fmt
    var typicalWhPerKm: Double?
    /// The drive in progress (open while the car drives).
    var live = false

    var body: some View {
        HStack(spacing: TL.Space.s3) {
            RouteThumbnail(drive: drive, live: live)
            VStack(alignment: .leading, spacing: 2) {
                title.font(TL.Typeface.bodyStrong).foregroundStyle(TL.Palette.ink).lineLimit(1)
                Text(meta).font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted).lineLimit(1)
            }
            Spacer(minLength: TL.Space.s2)
            if live {
                Text("Live").tlLabel().foregroundStyle(TL.Palette.onIon)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(ChamferedRectangle(cut: 4).fill(TL.Palette.ion))
            } else {
                VStack(alignment: .trailing, spacing: 2) {
                    Metric.withUnit(f.distance(drive.distanceKm)).font(TL.Typeface.display(17, .medium)).monospacedDigit().foregroundStyle(TL.Palette.ink)
                    Text(efficiencyText).font(TL.Typeface.mono(12)).foregroundStyle(efficiencyColor)
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private var title: Text {
        let from = ServerCarStatus.placeName(geofenceID: drive.startGeofenceID, address: drive.startAddress, fences: fences)
        let arrow = Text(" → ").foregroundColor(TL.Palette.edgeStrong)
        if live { return Text(from) + arrow + Text("Driving now").foregroundColor(TL.Palette.ion) }
        return Text(from) + arrow + Text(ServerCarStatus.placeName(geofenceID: drive.endGeofenceID, address: drive.endAddress, fences: fences))
    }

    private var meta: String {
        if live { return "\(drive.startClock) · \(f.distance(drive.distanceKm)) so far" }
        // An inferred drive's time is unknown: only the window it happened in.
        if drive.isInferred { return drive.window }
        return "\(drive.startClock) · \(f.duration(minutes: drive.shownDurationMin))"
    }

    private var efficiencyText: String {
        guard let e = drive.shownEfficiencyWhPerKm else { return "–" }
        return (drive.energyEstimated ? "≈" : "") + f.efficiency(whPerKm: e)
    }

    /// Green at or under the car's typical drive, amber when well above it.
    private var efficiencyColor: Color {
        guard let e = drive.shownEfficiencyWhPerKm, let typical = typicalWhPerKm else { return TL.Palette.inkMuted }
        if e <= typical * 1.05 { return TL.Palette.charge }
        if e > typical * 1.12 { return TL.Palette.amber }
        return TL.Palette.inkMuted
    }

    /// The median efficiency of finished, followed drives of 3 km or more with an energy figure:
    /// the yardstick for colouring a drive's efficiency (short hops swing too much either way).
    static func typicalEfficiency(_ drives: [Drive]) -> Double? {
        let v = drives.filter { !$0.isOpen && !$0.isInferred && ($0.distanceKm ?? 0) >= 3 }
            .compactMap(\.efficiencyWhPerKm).sorted()
        return v.isEmpty ? nil : v[v.count / 2]
    }
}

/// One drive: the route coloured by speed (or power, or elevation), the summary, and speed, power
/// and elevation over the drive (Drive artboard; web/src/screens/DriveDetail.tsx).
struct DriveDetailView: View {
    @Environment(AppModel.self) private var model
    let drive: Drive
    /// The back link's title; nil where there's nothing to go back to (the open Duo's right pane).
    var backTitle: String? = "Drives"
    @Environment(\.paneSelection) private var pane
    @Environment(\.dismiss) private var dismiss
    /// The drive as last read: a drive in progress grows with each reading.
    @State private var current: Drive?
    @State private var positions: [Position] = []
    @State private var fences: [RecordID: Geofence] = [:]
    @State private var colorBy: RouteColoring = .speed

    private struct Key: Equatable {
        var id: RecordID?
        var version: Int
    }

    var body: some View {
        let f = Fmt(model.settings.units)
        let d = (current ?? drive).withShownEnergy(learnedKwhPerKm: model.vehicles.first { $0.vin == drive.vin }?.efficiencyKwhPerKm,
                                                   fromServer: !model.isDemo)
        let live = ServerCarStatus.driveIsLive(d, state: model.status(for: d.vin).state)
        ScrollView {
            VStack(spacing: TL.Space.s4) {
                ScreenHeader(back: backTitle, label: headerLabel(d), title: routeTitle(d, live: live), titleSize: 30)
                route(d, live: live, f: f)
                summary(d, live: live, f: f)
                charts(live: live, f: f)
            }
            .padding(.horizontal, TL.Space.s4)
            .padding(.bottom, TL.Space.s6)
            .frame(maxWidth: 1000)
            .frame(maxWidth: .infinity)
        }
        .tlScreen()
        .onChange(of: pane != nil, initial: true) { _, inPanes in
            // The Duo unfolded while this drive was pushed on the outer screen: show it in the
            // right pane and go back to the list on the left.
            if inPanes, backTitle != nil, let pane {
                pane.drive = drive
                dismiss()
            }
        }
        .task(id: Key(id: drive.id, version: model.dataVersion)) { await load() }
    }

    private func load() async {
        guard let id = drive.id else { return }
        let source = model.source
        async let fresh = try? await source.drive(id: id)
        async let route = (try? await source.positions(driveID: id)) ?? []
        async let places = (try? await source.geofences()) ?? []
        let (d, p, g) = await (fresh, route, places)
        guard !Task.isCancelled else { return }
        if let d { current = d }
        positions = p
        fences = ServerCarStatus.fenceMap(g)
    }

    /// "Home → Work", with "Driving now" while it's the drive in progress.
    private func routeTitle(_ d: Drive, live: Bool) -> Text {
        let start = Text(ServerCarStatus.placeName(geofenceID: d.startGeofenceID, address: d.startAddress, fences: fences))
        let arrow = Text(" → ").foregroundColor(TL.Palette.edgeStrong)
        let end = live
            ? Text("Driving now").foregroundColor(TL.Palette.ion)
            : Text(ServerCarStatus.placeName(geofenceID: d.endGeofenceID, address: d.endAddress, fences: fences))
        return start + arrow + end
    }

    /// "Mon, Nov 3 · 14:02 – 14:40"; "about 14:02" when the start is estimated; only the window
    /// for an inferred drive.
    private func headerLabel(_ d: Drive) -> String {
        let day = d.listedAt.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
        if d.isInferred { return "\(day) · time unknown" }
        return "\(day) · \(d.startClock)" + (d.endDate.map { " – \(Glance.clock($0))" } ?? "")
    }

    private func topSpeed(_ d: Drive) -> Double? {
        d.speedMaxKmh ?? positions.compactMap(\.speedKmh).max()
    }

    /// What the car reported: the inferred first position (where it was last parked) is drawn as
    /// a dashed stretch, not as part of the route.
    private var seen: [Position] { positions.filter { $0.source != .inferred } }

    @ViewBuilder
    private func route(_ d: Drive, live: Bool, f: Fmt) -> some View {
        let seen = self.seen
        let preview = d.isInferred ? [] : (d.routePreview ?? [])
        let unseen = d.unseen(positions)
        if seen.count > 1 || preview.count > 1 || !unseen.isEmpty {
            let marks: [MapMark] = [
                d.startLatitude.flatMap { lat in d.startLongitude.map { MapMark(kind: .start, latitude: lat, longitude: $0) } },
                live ? nil : d.endLatitude.flatMap { lat in d.endLongitude.map { MapMark(kind: .end, latitude: lat, longitude: $0) } },
            ].compactMap { $0 }
            let top = colorBy == .speed ? seen.filter { $0.speedKmh != nil }.max { ($0.speedKmh ?? 0) < ($1.speedKmh ?? 0) } : nil
            RouteMapView(positions: seen.count > 1 ? seen : [], route: preview, unseen: unseen, marks: marks, coloring: colorBy,
                         tag: top.map { RouteMapView.MapTag(latitude: $0.latitude, longitude: $0.longitude, text: f.speed($0.speedKmh)) },
                         height: 300, cut: TL.Chamfer.lg,
                         label: "The route, coloured by \(colorBy.rawValue.lowercased())")
                .id(d.id)
            if seen.count > 1 {
                // The legend sits under the map: inside it, it collided with the Maps attribution.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: TL.Space.s4) {
                        TLSegmented(options: RouteColoring.allCases, selection: $colorBy) { $0.rawValue }
                        Spacer(minLength: 0)
                        legend(f).frame(maxWidth: 150)
                    }
                    VStack(alignment: .leading, spacing: TL.Space.s3) {
                        TLSegmented(options: RouteColoring.allCases, selection: $colorBy) { $0.rawValue }
                        legend(f)
                    }
                }
            }
        } else {
            Card(title: "Route") {
                EmptyNote(symbol: "point.topleft.down.to.point.bottomright.curvepath", title: "No route recorded",
                          text: "The car didn't report its position during this drive.")
            }
        }
    }

    /// The heat scale for the route colouring, in the chosen reading's units.
    private func legend(_ f: Fmt) -> some View {
        let (low, high): (String, String) = switch colorBy {
        case .speed: ("0", f.speed(positions.compactMap(\.speedKmh).max()))
        case .power: (f.power(positions.compactMap(\.powerKw).min()), f.power(positions.compactMap(\.powerKw).max()))
        case .elevation: (f.elevation(positions.compactMap(\.elevationM).min()), f.elevation(positions.compactMap(\.elevationM).max()))
        }
        return HeatLegend(low: low, high: high)
    }

    private func summary(_ d: Drive, live: Bool, f: Fmt) -> some View {
        Card(title: live ? "So far" : "Summary") {
            Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 10) {
                let approx = d.energyEstimated ? "≈" : ""
                GridRow { Metric(label: "Distance", value: f.distance(d.distanceKm)); Metric(label: "Duration", value: f.duration(minutes: d.shownDurationMin)) }
                GridRow { Metric(label: "Avg speed", value: f.speed(d.averageSpeedKmh)); Metric(label: "Top speed", value: f.speed(topSpeed(d))) }
                GridRow { Metric(label: "Energy", value: d.energyUsedKwh.map { approx + f.energy($0) } ?? "–")
                          Metric(label: "Efficiency", value: d.shownEfficiencyWhPerKm.map { approx + f.efficiency(whPerKm: $0) } ?? "–",
                                 tone: TL.Palette.charge) }
                GridRow { Readout(label: "Battery", value: batteryLine(d)); Metric(label: "Range used", value: f.distance(d.rangeUsedKm, digits: 0)) }
                if d.hasElevation(positions) {
                    GridRow { Metric(label: "Ascent", value: f.elevation(d.ascentM)); Metric(label: "Descent", value: f.elevation(d.descentM)) }
                }
                GridRow { Metric(label: "Max power", value: f.power(d.shownMaxPowerKw)); Metric(label: "Max regen", value: f.power(d.shownMaxRegenKw)) }
                GridRow { Metric(label: "Outside", value: f.temperature(d.outsideTempAvgC)); Metric(label: "Inside", value: f.temperature(d.insideTempAvgC)) }
                GridRow { Metric(label: "Odometer", value: f.distance(d.endOdometerKm ?? d.startOdometerKm, digits: 0)); Color.clear.frame(height: 1) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            ForEach(notes(d), id: \.self) { note in
                Label(note, systemImage: "info.circle")
                    .font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    /// What the figures rest on, when it isn't the car's own readings.
    private func notes(_ d: Drive) -> [String] {
        if d.isInferred {
            return ["The car moved while it wasn't being followed (\(d.window.lowercased())), so only where it was parked before and after is known."]
        }
        var out: [String] = []
        if d.startEstimated {
            out.append("The car was first seen already moving, so the start is where it was last parked and the departure time is estimated.")
        }
        if d.energyEstimated, d.energyUsedKwh != nil {
            out.append("≈ Energy is estimated: from the model's typical consumption until the car learns its own from charging, or from a start reading worked out from the rest of the drive.")
        }
        return out
    }

    @ViewBuilder
    private func charts(live: Bool, f: Fmt) -> some View {
        let positions = seen
        let speed = positions.compactMap { p in p.speedKmh.map { TLPoint(x: p.timestamp, y: f.km($0)) } }
        if speed.count > 2 {
            Card(title: "Speed", lightbar: false, aside: AnyView(ChartUnit(text: f.speedUnit))) {
                TLLineChart(points: speed, color: TL.Palette.ion, liveEnd: live, height: 150)
            }
        }
        let power = positions.filter { $0.powerKw != nil && $0.source != .phone }
        if power.count > 2 {
            Card(title: "Power", lightbar: false,
                 aside: AnyView(ChartLegend(items: [("Drive", TL.Palette.ion), ("Regen", TL.Palette.charge)]))) {
                // Thin square bars (one per reading) on a range that fits the drive, split at zero.
                let kw = power.compactMap(\.powerKw)
                let top = TLLineChart<Date>.niceCeiling(max(kw.max() ?? 10, 10) * 1.05)
                let bottom = -TLLineChart<Date>.niceCeiling(max(-(kw.min() ?? 0), 10) * 1.05)
                Chart(power, id: \.timestamp) { p in
                    BarMark(x: .value("Time", p.timestamp), y: .value("kW", p.powerKw!),
                            width: .fixed(max(1.5, min(5, 290 / Double(power.count) * 0.6))))
                        .foregroundStyle(TLBars.signedColor(p.powerKw!))
                    RuleMark(y: .value("Zero", 0)).foregroundStyle(TL.Palette.edgeStrong).lineStyle(StrokeStyle(lineWidth: 1))
                }
                .tlChartAxes()
                .chartYScale(domain: bottom...top)
                .frame(height: 130)
                .accessibilityLabel("Power drawn and regenerated over the drive, in kilowatts")
            }
        }
        let metres = positions.compactMap(\.elevationM)
        let elevation = positions.compactMap { p in p.elevationM.map { TLPoint(x: p.timestamp, y: f.meters($0)) } }
        if elevation.count > 5, let loM = metres.min(), let hiM = metres.max() {
            let pad = f.meters(10)
            Card(title: "Elevation", lightbar: false,
                 aside: AnyView(ChartUnit(text: "\(f.elevation(loM)) – \(f.elevation(hiM))"))) {
                // Neutral context: steel, no glow (Chart style board).
                TLLineChart(points: elevation, color: TL.Palette.steel, markMax: false, glows: false,
                            yDomain: (f.meters(loM) - pad)...(f.meters(hiM) + pad), height: 90)
            }
        }
    }

    private func batteryLine(_ d: Drive) -> String {
        guard let a = d.startBatteryLevel else { return "–" }
        return "\(a)% → " + (d.endBatteryLevel.map { "\($0)%" } ?? "–")
    }

}

// MARK: - Which of a drive's figures are worth showing (web/src/data/drives.ts)

extension Drive {
    /// When the drive is listed. An inferred drive's start is only when the car was last seen
    /// parked (sometimes the evening before), so it's listed when the reading that found it moved
    /// came in.
    var listedAt: Date { isInferred ? (endDate ?? startDate) : startDate }

    /// This drive with only the energy worth showing.
    /// - An inferred drive has none: the range it lost includes the time parked.
    /// - On the server, until the car learns its own consumption from charges, every figure the
    ///   logger gives is marked as an estimate, so one that isn't is a row from before
    ///   2026-12-01, when energy was integrated from power read every 15 s (32 to 252 Wh/km on
    ///   one car). The demo car keeps its figures.
    func withShownEnergy(learnedKwhPerKm: Double?, fromServer: Bool) -> Drive {
        let legacy = fromServer && learnedKwhPerKm == nil && !energyEstimated
        guard energyUsedKwh != nil, isInferred || legacy else { return self }
        var d = self
        d.energyUsedKwh = nil
        return d
    }

    /// How long it took; an inferred drive's time is only the window it happened in.
    var shownDurationMin: Double? { isInferred ? nil : durationMin }

    /// The efficiency to show, or nil when it would mislead: none for an inferred drive, after
    /// 3 km and 3 minutes for one still going, from a kilometre for a finished one.
    var shownEfficiencyWhPerKm: Double? {
        if isInferred { return nil }
        if isOpen, (distanceKm ?? 0) < 3 || (durationMin ?? 0) < 3 { return nil }
        return efficiencyWhPerKm
    }

    /// Rated range used; none for an inferred drive (the range also drains while parked).
    var rangeUsedKm: Double? {
        guard !isInferred, let a = startRatedRangeKm, let b = endRatedRangeKm else { return nil }
        return a - b
    }

    var shownMaxPowerKw: Double? { powerMaxKw.flatMap { $0 > 0 ? $0 : nil } }
    /// The most power it gave back, as a positive number; none when it never regenerated.
    var shownMaxRegenKw: Double? { powerMinKw.flatMap { $0 < 0 ? -$0 : nil } }

    /// Whether there's elevation to show. The Fleet API reports none, and rows logged before
    /// 2026-12-01 stored that as 0 m, so the readings decide, not the stored totals.
    func hasElevation(_ positions: [Position]) -> Bool {
        positions.filter { $0.elevationM != nil }.count >= 2 || (ascentM ?? 0) > 0 || (descentM ?? 0) > 0
    }

    /// "about 2:14 PM" when the start is estimated (the car was first seen already moving).
    var startClock: String { (startEstimated ? "about " : "") + Glance.clock(startDate) }

    /// "Between 9:15 PM and 6:20 AM", with weekdays when the window spans days: when an inferred
    /// drive happened.
    var window: String {
        guard let end = endDate else { return "Since \(Glance.clock(startDate))" }
        let sameDay = Calendar.current.isDate(startDate, inSameDayAs: end)
        func at(_ t: Date) -> String { sameDay ? Glance.clock(t) : t.formatted(.dateTime.weekday(.abbreviated)) + " " + Glance.clock(t) }
        return "Between \(at(startDate)) and \(at(end))"
    }

    /// The stretches the car didn't report: from a drive's last parked spot (its "inferred" first
    /// position) to its first reading, or an inferred drive's start to its end.
    func unseen(_ positions: [Position]) -> [[CLLocationCoordinate2D]] {
        if isInferred {
            guard let a = startLatitude, let b = startLongitude, let c = endLatitude, let e = endLongitude else { return [] }
            return [[.init(latitude: a, longitude: b), .init(latitude: c, longitude: e)]]
        }
        guard positions.count > 1, positions[0].source == .inferred else { return [] }
        return [[positions[0].coordinate, positions[1].coordinate]]
    }
}

extension Array where Element == Drive {
    /// "≈" when any of these drives' energy is an estimate, for a total built from them.
    var approx: String { contains { $0.energyEstimated && $0.energyUsedKwh != nil } ? "≈" : "" }
}
