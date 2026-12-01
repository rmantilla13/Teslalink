import SwiftUI
import TeslaLinkCore

/// Live charging: the session in progress, refreshed as the server reads the car
/// (web/src/screens/LiveCharge.tsx).
struct LiveChargeView: View {
    @Environment(AppModel.self) private var model
    let vin: String
    /// The screen this was opened from, for the back link ("Car", "Charging"); nil in the open
    /// Duo's right pane.
    var backTitle: String?
    @Environment(\.paneSelection) private var pane
    @Environment(\.dismiss) private var dismiss
    @State private var charges: [ChargeSession] = []
    @State private var samples: [ChargeSample] = []
    @State private var samplesID: RecordID?
    @State private var fences: [RecordID: Geofence] = [:]
    @State private var loaded = false
    @State private var width: CGFloat = 0

    private struct Key: Equatable {
        var vin: String
        var version: Int
    }

    var body: some View {
        let f = Fmt(model.settings.units)
        let status = model.status(for: vin)
        // Only while the car charges: an open session at any other time hasn't been closed yet.
        // Only this car's sessions: rows loaded for another car are never shown.
        let live = status.liveCharge(in: charges.filter { $0.vin == vin })
        ScrollView {
            VStack(alignment: .leading, spacing: TL.Space.s4) {
                if let live {
                    content(live, status: status, f: f)
                } else {
                    ScreenHeader(back: backTitle, title: "Live charging")
                    if loaded {
                        Card(title: "", lightbar: false) {
                            EmptyNote(symbol: "bolt", title: "Not charging right now",
                                      text: "When the car starts charging, its curve and cost show up here as they happen.")
                        }
                    }
                }
            }
            .padding(.horizontal, TL.Space.s4)
            .padding(.bottom, TL.Space.s6)
            .frame(maxWidth: 1000)
            .frame(maxWidth: .infinity)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        }
        .tlScreen()
        .onChange(of: pane != nil, initial: true) { _, inPanes in
            // Unfolded while this was pushed on the outer screen: the right pane takes it over.
            if inPanes, backTitle != nil, let pane {
                pane.liveCharge = true
                dismiss()
            }
        }
        .task(id: Key(vin: vin, version: model.dataVersion)) { await load() }
    }

    @ViewBuilder
    private func content(_ live: ChargeSession, status: ServerCarStatus, f: Fmt) -> some View {
        let snap = status.snapshot
        let fence = live.geofenceID.flatMap { fences[$0] }
        let place = ServerCarStatus.placeName(geofenceID: live.geofenceID, address: live.address, fences: fences)
        ScreenHeader(back: backTitle, label: "Started \(Glance.clock(live.startDate))", title: Text(place), titleSize: 30) {
            StateChip(state: .charging, detail: snap?.chargerPowerKw.map { f.power($0) })
        }
        FreshnessLine(status: status)
        if width >= 700 {
            HStack(alignment: .top, spacing: TL.Space.s4) {
                hero(live, snap: snap, fence: fence, f: f).frame(maxWidth: .infinity)
                charger(live, snap: snap, f: f).frame(maxWidth: .infinity)
            }
        } else {
            hero(live, snap: snap, fence: fence, f: f)
            charger(live, snap: snap, f: f)
        }
        SessionCharts(samples: samplesID == live.id ? samples : [], live: true, tariff: fence?.tariff, limit: snap?.chargeLimitSoc)
        if live.geofenceID == nil {
            ScreenCaption("Save this place in Settings, with its prices, to see what charging here costs.")
        }
    }

    /// The battery climbing to its limit, and what the session has added and cost so far.
    private func hero(_ live: ChargeSession, snap: VehicleSnapshot?, fence: Geofence?, f: Fmt) -> some View {
        let rangeAdded: Double? = snap?.ratedRangeKm.flatMap { now in live.startRatedRangeKm.map { now - $0 } }
        return Card(title: "", hero: true) {
            if let level = snap?.batteryLevel {
                BatteryBar(level: level, limit: snap?.chargeLimitSoc, charging: true, note: timeToLimit(snap, f: f))
            }
            ReadoutGrid(columns: 3, ruled: snap?.batteryLevel != nil) {
                Metric(label: "Added", value: f.added(live.energyAddedKwh ?? snap?.chargeEnergyAddedKwh), tone: TL.Palette.charge)
                Metric(label: "Range added", value: f.distance(rangeAdded, digits: 0))
                Metric(label: "Cost so far", value: f.cost(live.cost, currency: fence?.tariff?.currencyCode))
            }
        }
    }

    /// "80% in 1 h 05 min".
    private func timeToLimit(_ s: VehicleSnapshot?, f: Fmt) -> Text? {
        guard let s, let minutes = s.minutesToFullCharge, minutes > 0 else { return nil }
        return Text("\(s.chargeLimitSoc ?? 100)% in ")
            + Text(f.duration(minutes: Double(minutes))).font(TL.Typeface.display(13, .medium)).foregroundColor(TL.Palette.ink)
    }

    /// The charger as the car reads it.
    private func charger(_ live: ChargeSession, snap: VehicleSnapshot?, f: Fmt) -> some View {
        Card(title: "Charger") {
            ReadoutGrid(columns: 2) {
                Metric(label: "Power", value: f.power(snap?.chargerPowerKw), tone: TL.Palette.charge)
                Readout(label: "Type", value: live.isDCFast || snap?.fastChargerPresent == true ? "DC fast" : "AC")
                Metric(label: "Voltage", value: snap?.chargerVoltage.map { "\(Int($0.rounded())) V" } ?? "–")
                Metric(label: "Current", value: snap?.chargerActualCurrent.map { "\(Int($0.rounded())) A" } ?? "–")
                Readout(label: "Phases", value: snap?.chargerPhases.map(String.init) ?? "–")
                Metric(label: "Outside", value: f.temperature(snap?.outsideTempC))
            }
        }
    }

    private func load() async {
        let source = model.source
        async let list = (try? await source.charges(vin: vin, from: Date().addingTimeInterval(-3 * 86_400))) ?? []
        async let places = (try? await source.geofences()) ?? []
        let (fresh, freshFences) = await (list, places)
        guard !Task.isCancelled else { return }
        charges = fresh
        fences = ServerCarStatus.fenceMap(freshFences)
        if let id = model.status(for: vin).liveCharge(in: fresh)?.id {
            let readings = (try? await source.samples(chargeID: id)) ?? []
            guard !Task.isCancelled else { return }
            samples = readings
            samplesID = id
        }
        loaded = true
    }
}
