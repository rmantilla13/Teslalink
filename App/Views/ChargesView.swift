import Charts
import SwiftUI
import TeslaLinkCore

/// Charging: the running session first, this month's totals, then every session by day
/// (web/src/screens/Charging.tsx).
struct ChargesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.tabIsActive) private var tabIsActive
    /// Set on the open Duo: the live card and rows select into the right pane instead of pushing.
    @Environment(\.paneSelection) private var pane
    @State private var charges: [ChargeSession] = []
    @State private var fences: [RecordID: Geofence] = [:]
    @State private var loadedVIN: String?
    /// How far back the list goes; "Show earlier sessions" adds 180 days.
    @State private var days = 90

    private struct Key: Equatable {
        var vin: String
        var version: Int
        var days: Int
    }

    var body: some View {
        let f = Fmt(model.settings.units)
        let vehicle = model.selectedVehicle
        let status = model.status(for: vehicle?.vin ?? "")
        let shown = loadedVIN == vehicle?.vin ? charges : []
        // Only while the car charges: an open session at any other time hasn't been closed yet.
        let live = status.liveCharge(in: shown)
        let monthStart = Calendar.current.dateInterval(of: .month, for: Date())?.start ?? Date()
        let month = shown.filter { $0.startDate >= monthStart && !$0.isOpen }
        let stats = PeriodStats(drives: [], charges: month)
        let priced = month.filter { $0.cost != nil }
        let currency = priced.first.flatMap { $0.currency(in: fences) }
        let finished = shown.filter { !$0.isOpen }

        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                ScreenHeader(label: vehicle?.displayName, title: "Charging")
                if let live, let vin = vehicle?.vin {
                    Group {
                        if let pane {
                            Button { pane.liveCharge = true } label: { liveCard(live, status: status, f: f, selected: pane.liveCharge) }
                                .accessibilityAddTraits(pane.liveCharge ? .isSelected : [])
                        } else {
                            NavigationLink { LiveChargeView(vin: vin, backTitle: "Charging") } label: { liveCard(live, status: status, f: f, selected: false) }
                        }
                    }
                    .buttonStyle(.plain)
                }
                TileGrid {
                    StatTile(title: "This month", value: f.energy(stats.energyAddedKwh), tone: TL.Palette.charge)
                    StatTile(title: "Cost", value: priced.isEmpty ? "–" : f.cost(stats.chargeCost, currency: currency))
                    StatTile(title: "Sessions", value: "\(month.count)")
                    NoteTile(title: "Fast charging", value: stats.dcFastShare.map { "\(Int(($0 * 100).rounded())) %" } ?? "–",
                             note: "of energy added")
                }
                if finished.isEmpty && live == nil {
                    Card(title: "", lightbar: false) {
                        EmptyNote(symbol: "bolt.car", title: "No charging sessions yet",
                                  text: "Sessions appear here once the car has charged with FZERO connected.")
                    }
                } else {
                    ForEach(groupedByDay(finished), id: \.0) { day, items in
                        DayHeader(title: Glance.dayLabel(day, long: true), total: "+" + f.energy(items.compactMap(\.energyAddedKwh).reduce(0, +)))
                        RowGroup {
                            ForEach(items) { c in
                                let selected = pane.map { !$0.liveCharge && $0.charge?.id == c.id } ?? false
                                let row = ChargeRow(charge: c, fences: fences, f: f).tlRow(selected: selected)
                                Group {
                                    if let pane {
                                        Button {
                                            pane.charge = c
                                            pane.liveCharge = false
                                        } label: { row }
                                            .accessibilityAddTraits(selected ? .isSelected : [])
                                    } else {
                                        NavigationLink(value: c) { row }
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    Button("Show earlier sessions") { days += 180 }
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
        .navigationDestination(for: ChargeSession.self) { ChargeDetailView(charge: $0) }
        // Pauses while another tab is in front (PhoneRoot keeps this one alive).
        .task(id: loadKey) { if let key = loadKey { await load(key) } }
        .refreshable { if let key = loadKey { await load(key) } }
        .onChange(of: pane != nil, initial: true) { _, _ in syncSelection() }
    }

    private var loadKey: Key? {
        guard tabIsActive, let vin = model.selectedVehicle?.vin else { return nil }
        return Key(vin: vin, version: model.dataVersion, days: days)
    }

    /// The running session, as the hero: where, since when, energy so far.
    private func liveCard(_ live: ChargeSession, status: ServerCarStatus, f: Fmt, selected: Bool) -> some View {
        let place = ServerCarStatus.placeName(geofenceID: live.geofenceID, address: live.address, fences: fences)
        let battery = "\(live.startBatteryLevel.map(String.init) ?? "–")% → \((status.snapshot?.batteryLevel ?? live.endBatteryLevel).map(String.init) ?? "–")%"
        return Card(title: "Charging now", hero: true,
                    aside: AnyView(StateChip(state: .charging, detail: status.snapshot?.chargerPowerKw.map { f.power($0) }))) {
            HStack(spacing: TL.Space.s3) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(place).font(TL.Typeface.bodyStrong).foregroundStyle(TL.Palette.ink).lineLimit(1)
                    Text("Started \(Glance.clock(live.startDate)) · \(battery)")
                        .font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted).lineLimit(1)
                }
                Spacer(minLength: TL.Space.s2)
                Metric.withUnit(f.added(live.energyAddedKwh))
                    .font(TL.Typeface.display(22, .medium)).monospacedDigit().foregroundStyle(TL.Palette.charge)
                if pane == nil {
                    Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(TL.Palette.inkMuted)
                }
            }
        }
        .overlay(alignment: .leading) {
            if selected {
                Rectangle().fill(TL.Palette.ion).frame(width: 2).padding(.vertical, 18).tlGlow(radius: 6)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint(pane == nil ? "Shows the live charging session" : "")
    }

    /// Open Duo: what the right pane shows. Defaults to the running session, else the newest
    /// finished one; when the running session ends, it moves to that finished session.
    private func syncSelection() {
        guard let pane else { return }
        let vin = model.selectedVehicle?.vin
        // Another car's session (picked before a switch) never stays in the pane.
        if let picked = pane.charge, picked.vin != vin { pane.charge = nil }
        // This car's sessions not loaded yet (the list may still be the last car's): keep the selection.
        guard loadedVIN == vin, !charges.isEmpty else { return }
        let status = model.status(for: vin ?? "")
        let live = status.liveCharge(in: charges)
        let finished = charges.filter { !$0.isOpen }
        if pane.liveCharge {
            if live != nil { return }
            pane.liveCharge = false
            pane.charge = finished.first
            return
        }
        if let current = pane.charge, let fresh = finished.first(where: { $0.id == current.id }) {
            pane.charge = fresh
        } else if live != nil {
            pane.liveCharge = true
            pane.charge = nil
        } else {
            pane.charge = finished.first
        }
    }

    private func groupedByDay(_ charges: [ChargeSession]) -> [(Date, [ChargeSession])] {
        let cal = Calendar.current
        return Dictionary(grouping: charges) { cal.startOfDay(for: $0.startDate) }
            .sorted { $0.key > $1.key }
            .map { ($0.key, $0.value.sorted { $0.startDate > $1.startDate }) }
    }

    private func load(_ key: Key) async {
        let source = model.source
        async let list = (try? await source.charges(vin: key.vin, from: Date().addingTimeInterval(-Double(key.days) * 86_400))) ?? []
        async let places = (try? await source.geofences()) ?? []
        let (fresh, freshFences) = await (list, places)
        guard !Task.isCancelled else { return }
        charges = fresh.sorted { $0.startDate > $1.startDate }
        fences = ServerCarStatus.fenceMap(freshFences)
        loadedVIN = key.vin
        syncSelection()
    }
}

extension ChargeSession {
    /// The currency of the place's prices, which priced this session; nil without a priced place.
    func currency(in fences: [RecordID: Geofence]) -> String? {
        geofenceID.flatMap { fences[$0]?.tariff?.currencyCode }
    }
}

/// One finished session: where (and DC or AC), when, how long, the battery span, energy added and
/// what it cost.
struct ChargeRow: View {
    let charge: ChargeSession
    let fences: [RecordID: Geofence]
    let f: Fmt

    var body: some View {
        let c = charge
        HStack(spacing: TL.Space.s3) {
            Image(systemName: c.isDCFast ? "bolt.fill" : "powerplug.fill")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(c.isDCFast ? TL.Palette.amber : TL.Palette.charge)
                .frame(width: 52, height: 40)
                .background(ChamferedRectangle(cut: TL.Chamfer.sm).fill(TL.Palette.ground.opacity(0.6)))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                (Text(ServerCarStatus.placeName(geofenceID: c.geofenceID, address: c.address, fences: fences))
                    + Text(c.isDCFast ? " · DC" : " · AC").foregroundColor(TL.Palette.inkMuted))
                    .font(TL.Typeface.bodyStrong).foregroundStyle(TL.Palette.ink).lineLimit(1)
                Text("\(Glance.clock(c.startDate)) · \(f.duration(minutes: c.durationMin)) · \(c.startBatteryLevel.map(String.init) ?? "–")% → \(c.endBatteryLevel.map(String.init) ?? "–")%")
                    .font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted).lineLimit(1).minimumScaleFactor(0.85)
            }
            Spacer(minLength: TL.Space.s2)
            VStack(alignment: .trailing, spacing: 2) {
                Metric.withUnit(f.added(c.energyAddedKwh)).font(TL.Typeface.display(17, .medium)).monospacedDigit().foregroundStyle(TL.Palette.charge)
                Text(f.cost(c.cost, currency: c.currency(in: fences)))
                    .font(TL.Typeface.mono(12)).foregroundStyle(TL.Palette.inkMuted).lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// One charging session: what it added and what it cost, where, the power curve and the battery
/// climbing (web/src/screens/ChargeDetail.tsx).
struct ChargeDetailView: View {
    @Environment(AppModel.self) private var model
    let charge: ChargeSession
    /// The back link's title; nil in the open Duo's right pane, where there's nothing to go back to.
    var backTitle: String? = "Charging"
    @Environment(\.paneSelection) private var pane
    @Environment(\.dismiss) private var dismiss
    /// The session as last read: one in progress grows with each reading.
    @State private var current: ChargeSession?
    @State private var samples: [ChargeSample] = []
    @State private var fences: [RecordID: Geofence] = [:]

    private struct Key: Equatable {
        var id: RecordID?
        var version: Int
    }

    var body: some View {
        let f = Fmt(model.settings.units)
        let c = current ?? charge
        let fence = c.geofenceID.flatMap { fences[$0] }
        let place = ServerCarStatus.placeName(geofenceID: c.geofenceID, address: c.address, fences: fences)
        let live = ServerCarStatus.chargeIsLive(c, state: model.status(for: c.vin).state)
        ScrollView {
            VStack(spacing: TL.Space.s4) {
                ScreenHeader(back: backTitle, label: Glance.span(c.startDate, c.endDate), title: Text(place), titleSize: 30) {
                    Text(kind(c)).tlLabel()
                }
                session(c, fence: fence, f: f)
                Card(title: "Where", lightbar: false) {
                    if let lat = c.latitude, let lon = c.longitude {
                        RouteMapView(marks: [MapMark(kind: .charge, latitude: lat, longitude: lon)], height: 200,
                                     label: "Where it charged: \(place)")
                    } else {
                        EmptyNote(symbol: "mappin.slash", title: "No location", text: "The car didn't report where it charged.")
                    }
                }
                SessionCharts(samples: samples, live: live, tariff: fence?.tariff)
                powerByLevel
            }
            .padding(.horizontal, TL.Space.s4)
            .padding(.bottom, TL.Space.s6)
            .frame(maxWidth: 1000)
            .frame(maxWidth: .infinity)
        }
        .tlScreen()
        .onChange(of: pane != nil, initial: true) { _, inPanes in
            // Unfolded while this session was pushed on the outer screen: hand it to the right pane.
            if inPanes, backTitle != nil, let pane {
                pane.charge = charge
                pane.liveCharge = false
                dismiss()
            }
        }
        .task(id: Key(id: charge.id, version: model.dataVersion)) { await load() }
    }

    private func load() async {
        guard let id = charge.id else { return }
        let source = model.source
        async let fresh = try? await source.charge(id: id)
        async let readings = (try? await source.samples(chargeID: id)) ?? []
        async let places = (try? await source.geofences()) ?? []
        let (c, s, g) = await (fresh, readings, places)
        guard !Task.isCancelled else { return }
        if let c { current = c }
        samples = s
        fences = ServerCarStatus.fenceMap(g)
    }

    /// "DC fast · CCS", or "AC".
    private func kind(_ c: ChargeSession) -> String {
        guard c.isDCFast else { return "AC" }
        if let type = c.fastChargerType, type != "DC" { return "DC fast · \(type)" }
        return "DC fast"
    }

    private func session(_ c: ChargeSession, fence: Geofence?, f: Fmt) -> some View {
        let rangeAdded: Double? = c.endRatedRangeKm.flatMap { end in c.startRatedRangeKm.map { end - $0 } }
        return Card(title: "Session") {
            Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 10) {
                GridRow { Metric(label: "Added", value: f.added(c.energyAddedKwh), tone: TL.Palette.charge)
                          Metric(label: "From the wall", value: f.energy(c.energyUsedKwh)) }
                GridRow { Readout(label: "Battery", value: "\(c.startBatteryLevel.map(String.init) ?? "–")% → \(c.endBatteryLevel.map(String.init) ?? "–")%")
                          Metric(label: "Range added", value: f.distance(rangeAdded, digits: 0)) }
                GridRow { Metric(label: "Max power", value: f.power(c.powerMaxKw)); Metric(label: "Duration", value: f.duration(minutes: c.durationMin)) }
                GridRow { Readout(label: "Efficiency", value: c.chargingEfficiency.map { "\(Int(($0 * 100).rounded()))%" } ?? "–")
                          Metric(label: "Cost", value: f.cost(c.cost, currency: fence?.tariff?.currencyCode)) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if c.energyUsedKwh == nil, !c.isDCFast {
                ChartNote(text: "Wall energy needs frequent samples. It shows up when the server reads the car often while it charges.")
            }
            if let tariff = fence?.tariff {
                ChartNote(text: Self.tariffText(tariff, f: f))
            }
        }
    }

    /// Power against the battery level, where DC charging tapers.
    @ViewBuilder private var powerByLevel: some View {
        let bySoc = samples.filter { $0.chargerPowerKw != nil && $0.batteryLevel != nil }
        if bySoc.count > 2 {
            Card(title: "Power vs battery level", lightbar: false, aside: AnyView(ChartUnit(text: "kW · %"))) {
                Chart(bySoc, id: \.timestamp) { s in
                    PointMark(x: .value("Battery", s.batteryLevel!), y: .value("kW", s.chargerPowerKw!))
                        .symbolSize(30)
                        .foregroundStyle(TL.Palette.ion.opacity(0.3))
                    PointMark(x: .value("Battery", s.batteryLevel!), y: .value("kW", s.chargerPowerKw!))
                        .symbol(.circle.strokeBorder(lineWidth: 1))
                        .symbolSize(30)
                        .foregroundStyle(TL.Palette.ion)
                }
                .chartXScale(domain: 0...100)
                .tlChartAxes(xCount: 5)
                .frame(height: 150)
                .accessibilityLabel("Charging power against the battery level")
            }
        }
    }

    /// "Priced at $0.30 per kWh, $0.12 00:00–06:00, plus $1.00 per session."
    static func tariffText(_ t: Tariff, f: Fmt) -> String {
        let unit = t.basis == .perMinute ? "min" : "kWh"
        let money = { (v: Double) in f.money(v, currency: t.currencyCode) }
        let windows = t.windows.isEmpty ? "" : ", " + t.windows.map { "\(money($0.pricePerUnit)) \(hhmm($0.startMinute))–\(hhmm($0.endMinute))" }.joined(separator: ", ")
        let fee = t.sessionFee > 0 ? " plus \(money(t.sessionFee)) per session" : ""
        return "Priced at \(money(t.pricePerUnit)) per \(unit)\(windows)\(fee)."
    }

    private static func hhmm(_ m: Int) -> String {
        String(format: "%02d:%02d", (m / 60) % 24, m % 60)
    }
}

/// A session's charts: charging power (with the cheapest time-of-use window behind it) and the
/// battery climbing to its limit. `compact` is just the power curve, for the Car screen.
struct SessionCharts: View {
    let samples: [ChargeSample]
    let live: Bool
    let tariff: Tariff?
    var limit: Int?
    var compact = false

    var body: some View {
        let power = samples.compactMap { s in s.chargerPowerKw.map { TLPoint(x: s.timestamp, y: $0) } }
        let band = tariff.flatMap { t in
            samples.first.flatMap { first in samples.last.flatMap { last in Self.offPeakBands(t, from: first.timestamp, to: last.timestamp).first } }
        }.map { (from: $0.from, to: $0.to, label: "Off-peak") }
        if samples.count < 2 || power.count < 2 {
            if compact {
                ChartNote(text: "The curve fills in as the server reads the car while it charges.")
            } else {
                Card(title: "Charging curve", lightbar: false) {
                    EmptyNote(symbol: "bolt", title: "Not enough samples yet", text: "The curve fills in as the server reads the car while it charges.")
                }
            }
        } else if compact {
            TLLineChart(points: power, color: TL.Palette.charge, liveEnd: live, band: band, height: 140,
                        valueFormat: { "\(Int($0.rounded())) kW" })
                .accessibilityLabel("Charging power so far, in kilowatts")
        } else {
            Card(title: "Charging power", aside: AnyView(ChartUnit(text: "kW"))) {
                TLLineChart(points: power, color: TL.Palette.charge, liveEnd: live, band: band, height: 170,
                            valueFormat: { "\(Int($0.rounded())) kW" })
                    .accessibilityLabel("Charging power over the session")
            }
            let battery = samples.compactMap { s in s.batteryLevel.map { TLPoint(x: s.timestamp, y: Double($0)) } }
            if battery.count >= 2 {
                Card(title: "Battery", lightbar: false, aside: AnyView(ChartUnit(text: "%"))) {
                    TLLineChart(points: battery, color: TL.Palette.steel, markMax: false, glows: false, liveEnd: live,
                                threshold: limit.map { (value: Double($0), label: "Limit \($0)%") },
                                yDomain: 0...100, height: 130, valueFormat: { "\(Int($0.rounded()))%" })
                        .accessibilityLabel("Battery level over the session")
                }
            }
        }
    }

    /// The cheapest time-of-use windows that overlap the session, in local time, as absolute times.
    static func offPeakBands(_ t: Tariff, from: Date, to: Date) -> [(from: Date, to: Date)] {
        guard let cheapest = t.windows.map(\.pricePerUnit).min(), cheapest < t.pricePerUnit else { return [] }
        let cal = Calendar.current
        var out: [(from: Date, to: Date)] = []
        // Start the day before: a 22:00–06:00 window that began yesterday covers a 01:00 session.
        var day = cal.startOfDay(for: from.addingTimeInterval(-86_400))
        while day <= to.addingTimeInterval(86_400) {
            for w in t.windows where w.pricePerUnit == cheapest {
                let start = day.addingTimeInterval(Double(w.startMinute) * 60)
                let endMinute = w.endMinute > w.startMinute ? w.endMinute : w.endMinute + 1440
                let end = day.addingTimeInterval(Double(endMinute) * 60)
                if end > from, start < to { out.append((max(start, from), min(end, to))) }
            }
            guard let next = cal.date(byAdding: .day, value: 1, to: day) else { break }
            day = next
        }
        return out
    }
}
