import SwiftUI
import TeslaLinkCore

// The Car screen's panels that the open Duo's right pane shows too (web/src/screens/Car.tsx).

/// What the Car screen reads besides the car's status: the last 60 days of drives, every charge
/// (for the battery health estimate), the places, and the route or readings of what the car is
/// doing now.
struct CarData: Sendable {
    var vin: String?
    /// The last 60 days, newest first.
    var drives: [Drive] = []
    var charges: [ChargeSession] = []
    var fences: [Geofence] = []
    /// The drive in progress's route so far, and which drive it belongs to.
    var route: [Position] = []
    var routeDriveID: RecordID?
    /// The charge in progress's readings, and which charge they belong to.
    var samples: [ChargeSample] = []
    var samplesChargeID: RecordID?

    /// Reloads when the car or the data changes.
    struct Key: Equatable {
        var vin: String
        var version: Int
    }

    var fenceMap: [RecordID: Geofence] { ServerCarStatus.fenceMap(fences) }

    /// This data if it's for `vin`, else nothing (another car's data is never shown).
    func matching(_ vin: String) -> CarData { self.vin == vin ? self : CarData(vin: vin) }

    /// The route of `drive` so far, if it's the one loaded.
    func route(of drive: Drive?) -> [Position] { drive?.id != nil && drive?.id == routeDriveID ? route : [] }

    /// The readings of `charge` so far, if it's the one loaded.
    func samples(of charge: ChargeSession?) -> [ChargeSample] { charge?.id != nil && charge?.id == samplesChargeID ? samples : [] }

    static func load(_ source: any DataSource, vin: String, status: ServerCarStatus) async -> CarData {
        async let drives = (try? await source.drives(vin: vin, from: Date().addingTimeInterval(-60 * 86_400))) ?? []
        async let charges = (try? await source.charges(vin: vin)) ?? []
        async let fences = (try? await source.geofences()) ?? []
        var data = CarData(vin: vin, drives: await drives, charges: await charges, fences: await fences)
        // Open rows count only in their own state: one at any other time is one the server hasn't
        // closed yet, not what the car is doing.
        if let id = status.liveDrive(in: data.drives)?.id {
            data.route = (try? await source.positions(driveID: id)) ?? []
            data.routeDriveID = id
        }
        if let id = status.liveCharge(in: data.charges)?.id {
            data.samples = (try? await source.samples(chargeID: id)) ?? []
            data.samplesChargeID = id
        }
        return data
    }
}

/// "Updated 3 min ago · next reading in 12 min", ticking on its own so the screen around it
/// doesn't redraw with it.
struct FreshnessLine: View {
    let status: ServerCarStatus

    var body: some View {
        TimelineView(.periodic(from: .now, by: 15)) { context in
            Text(Self.text(status, now: context.date))
                .font(TL.Typeface.caption)
                .foregroundStyle(TL.Palette.inkMuted)
                .lineLimit(2)
        }
    }

    static func text(_ s: ServerCarStatus, now: Date) -> String {
        let next: String? = !s.logging ? "logging paused" : s.nextPollAt.map { "next reading \(Glance.inAbout($0, now: now))" }
        return [Glance.updatedAgo(s.updatedAt, now: now), next].compactMap { $0 }.joined(separator: " · ")
    }
}

/// Reads the car now instead of at its next scheduled reading: one billed request. A sleeping car
/// is never woken (the server only checks it's still asleep). In the demo it reads the simulated car.
struct RefreshButton: View {
    let vin: String
    /// What happened, for the line under the header ("Read moments ago").
    @Binding var note: String?
    @Environment(AppModel.self) private var model
    @State private var busy = false

    var body: some View {
        Button {
            Task { await refresh() }
        } label: {
            Label(busy ? "Reading…" : "Refresh", systemImage: "arrow.clockwise")
                .labelStyle(.titleAndIcon)
        }
        .buttonStyle(.tlSecondary)
        .disabled(busy)
        .accessibilityHint("Reads the car now. A sleeping car isn't woken: the server only checks it's still asleep.")
    }

    private func refresh() async {
        busy = true
        note = nil
        defer { busy = false }
        // The demo has no server: read the simulated car instead.
        if model.isDemo {
            await model.refresh()
            return
        }
        var said: String?
        do {
            let answer = try await model.api.refreshCar(vin: vin)
            if !answer.refreshed {
                said = answer.reason == "busy" ? "Already reading the car" : "Read moments ago"
            } else if answer.state == "asleep" || answer.state == "offline" {
                // An asleep car only gets a connection check, so its last full reading stays.
                said = "\(answer.state == "asleep" ? "Asleep" : "Offline"): not woken, last reading kept"
            }
            await model.reloadVehicles()
        } catch {
            said = error.message
        }
        // Another car picked meanwhile: the answer is about a car that isn't on screen.
        guard let said, model.selectedVehicle?.vin == vin else { return }
        note = said
        AccessibilityNotification.Announcement(said).post()
    }
}

/// Where the car is: "On the road · near X" with the drive's route so far while it drives, else
/// "Parked · X" (a named place, its address, or where the last drive ended).
struct CarMapPanel: View {
    let vehicle: Vehicle
    let status: ServerCarStatus
    let data: CarData
    var height: CGFloat = 240
    /// Opens the drive in progress ("This drive"). nil pushes it.
    var onOpenDrive: ((Drive) -> Void)?

    var body: some View {
        let snap = status.snapshot
        let drive = status.liveDrive(in: data.drives)
        let place = status.placeLabel(fences: data.fences, drives: data.drives)
        if let lat = snap?.latitude, let lon = snap?.longitude {
            let title = status.isDriving ? "On the road" + (place.map { " · near \($0)" } ?? "") : "Parked" + (place.map { " · \($0)" } ?? "")
            let all = data.route(of: drive)
            // Where it was last parked, for a drive first seen already moving, is drawn dashed.
            let route = all.filter { $0.source != .inferred }
            Card(title: title, aside: drive.map { AnyView(driveLink($0)) }) {
                RouteMapView(positions: route.count > 1 ? route : [], unseen: drive?.unseen(all) ?? [],
                             marks: [MapMark(kind: .car, latitude: lat, longitude: lon, heading: status.isDriving ? snap?.heading : nil)],
                             coloring: .speed, height: height,
                             label: status.isDriving ? "\(vehicle.displayName) on the road, with the route so far" : "\(vehicle.displayName)'s location")
                    // A new car or a new drive gets a fresh map that follows it.
                    .id("\(vehicle.vin):\(drive?.id.map(String.init) ?? "parked")")
            }
        } else {
            Card(title: "Location") {
                EmptyNote(symbol: "mappin.slash", title: "Location not known yet", text: "It appears after the car next reports its position.")
            }
        }
    }

    @ViewBuilder private func driveLink(_ drive: Drive) -> some View {
        if let onOpenDrive {
            Button { onOpenDrive(drive) } label: { PanelLinkLabel("This drive") }.buttonStyle(.plain)
        } else {
            NavigationLink { DriveDetailView(drive: drive, backTitle: "Car") } label: { PanelLinkLabel("This drive") }.buttonStyle(.plain)
        }
    }
}

/// Recent drives and the week in numbers, or, for a car that's just been linked, when logging
/// started.
struct CarWeekPanels: View {
    let vehicle: Vehicle
    let status: ServerCarStatus
    let data: CarData
    /// Side by side (iPad), else stacked.
    var wide = false
    /// Opens a drive. nil pushes it.
    var onOpenDrive: ((Drive) -> Void)?
    /// "See all": the Drives section. nil pushes the Drives list.
    var onSeeAll: (() -> Void)?
    @Environment(AppModel.self) private var model

    var body: some View {
        let f = Fmt(model.settings.units)
        let now = Date()
        let weekFrom = now.addingTimeInterval(-7 * 86_400)
        let drives = data.drives.map { $0.withShownEnergy(learnedKwhPerKm: vehicle.efficiencyKwhPerKm, fromServer: !model.isDemo) }
        let recent = Array(drives.sorted { $0.listedAt > $1.listedAt }.prefix(4))
        let hasWeek = drives.contains { $0.listedAt >= weekFrom } || data.charges.contains { $0.startDate >= weekFrom }
        if !recent.isEmpty || hasWeek {
            let weekDrives = drives.filter { !$0.isOpen && $0.listedAt >= weekFrom }
            let week = PeriodStats(drives: weekDrives, charges: data.charges.filter { !$0.isOpen && $0.startDate >= weekFrom })
            let health = DegradationEstimator.healthPercent(
                DegradationEstimator.series(charges: data.charges, efficiencyKwhPerKm: vehicle.efficiencyKwhPerKm))
            if wide {
                HStack(alignment: .top, spacing: TL.Space.s4) {
                    recentCard(recent, typical: DriveRow.typicalEfficiency(drives), f).frame(maxWidth: .infinity)
                    tiles(week, approx: weekDrives.approx, health, f).frame(maxWidth: .infinity)
                }
            } else {
                VStack(spacing: TL.Space.s4) {
                    recentCard(recent, typical: DriveRow.typicalEfficiency(drives), f)
                    tiles(week, approx: weekDrives.approx, health, f)
                }
            }
        } else {
            ScreenCaption((status.since.map { "Logging since \(Glance.dayWords($0, now: now)). " } ?? "")
                + "Drives, charging sessions and the week's totals appear here as they happen.")
        }
    }

    private func recentCard(_ recent: [Drive], typical: Double?, _ f: Fmt) -> some View {
        let fences = data.fenceMap
        // Rows run the full width under their heading, like the Drives list's day groups.
        return VStack(alignment: .leading, spacing: TL.Space.s2) {
            HStack(alignment: .firstTextBaseline) {
                Text("Recent drives").tlLabel().foregroundStyle(TL.Palette.ink).accessibilityAddTraits(.isHeader)
                Spacer()
                seeAll
            }
            .padding(.horizontal, 2)
            if recent.isEmpty {
                Card(title: "", lightbar: false) {
                    EmptyNote(symbol: "road.lanes", title: "No drives this week", text: "They'll appear here after the next drive.")
                }
            } else {
                RowGroup {
                    ForEach(recent) { d in
                        let live = ServerCarStatus.driveIsLive(d, state: status.state)
                        let row = DriveRow(drive: d, fences: fences, f: f, typicalWhPerKm: typical, live: live)
                            .tlRow(highlight: live ? TL.Palette.ion : nil)
                        Group {
                            if let onOpenDrive {
                                Button { onOpenDrive(d) } label: { row }
                            } else {
                                NavigationLink { DriveDetailView(drive: d, backTitle: "Car") } label: { row }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    @ViewBuilder private var seeAll: some View {
        if let onSeeAll {
            Button(action: onSeeAll) { PanelLinkLabel("See all") }.buttonStyle(.plain)
        } else {
            NavigationLink { DrivesView(backTitle: "Car") } label: { PanelLinkLabel("See all") }.buttonStyle(.plain)
        }
    }

    /// `approx` is "≈" when an energy figure in the week is an estimate.
    private func tiles(_ week: PeriodStats, approx: String, _ health: Double?, _ f: Fmt) -> some View {
        LazyVGrid(columns: [GridItem(.flexible(), spacing: TL.Space.s3), GridItem(.flexible(), spacing: TL.Space.s3)], spacing: TL.Space.s3) {
            StatTile(title: "Last 7 days", value: f.distance(week.distanceKm, digits: 0))
            StatTile(title: "Efficiency", value: week.efficiencyWhPerKm.map { approx + f.efficiency(whPerKm: $0) } ?? "–", tone: TL.Palette.charge)
            StatTile(title: "Charged", value: f.energy(week.energyAddedKwh))
            NoteTile(title: "Battery health", value: health.map { "\($0.formatted(.number.precision(.fractionLength(1)))) %" } ?? "–",
                     note: health == nil ? "Needs a few charges" : nil)
        }
    }
}
