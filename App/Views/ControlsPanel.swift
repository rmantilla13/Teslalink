import SwiftUI
import TeslaLinkCore

/// The owner's car controls on the Car screen (a port of web/src/screens/Controls.tsx): each
/// button sends one signed command through the server (`model.api.command`), which checks it's the
/// owner and their car, asks Tesla, and records it. The list of commands and what each needs come
/// from the server (`model.api.controls`), so the two can't disagree.
///
/// Buttons send straight away, without a confirmation dialog, as on the website (the owner's
/// choice, docs/WEB.md "Car controls"). For unlocking, the frunk and trunk, Sentry off and venting
/// the windows (the commands with a `confirm` text) the request still carries `confirmed: true`,
/// which the server requires so nothing sends those by accident.
///
/// Shows nothing for anyone but the site's owner (the server answers 403 or 404), in the demo, or
/// signed out.
struct ControlsPanel: View {
    let vin: String
    let name: String
    let snapshot: VehicleSnapshot?
    /// The car is asleep or offline: commands would find it asleep, so Wake comes first.
    let asleep: Bool
    /// The server logs this car (off: paused, or its Tesla account disconnected).
    let logging: Bool

    @Environment(AppModel.self) private var model
    @State private var panel = PanelState()

    /// Everything the panel knows, for one car and one signed-in person (`key`). Starts afresh
    /// when either changes, like the website's panel keyed by car.
    private struct PanelState {
        var key: String?
        var data: ControlsResponse?
        var hidden = false
        var loadError: String?
        /// The label of the command being sent ("Check connection" for the check).
        var busy: String?
        var answer: ShownAnswer?
        /// The cabin temperature to set, in Celsius (shown in the person's units).
        var celsius: Double = 21
        var limit: Double = 80
    }

    /// What the last command came to, as shown.
    private struct ShownAnswer: Equatable {
        var label: String
        var outcome: CommandOutcome
        var detail: String
    }

    private var key: String { "\(vin)|\(model.email ?? "")" }
    private var usable: Bool { model.isSignedIn && !model.isDemo }

    var body: some View {
        Group {
            if !usable {
                EmptyView()
            } else if panel.key == key, panel.hidden {
                EmptyView()
            } else if panel.key == key, let data = panel.data {
                content(data)
            } else if panel.key == key, let error = panel.loadError {
                Card(title: "Controls", lightbar: false) {
                    NoticeCallout(error, tone: .taillight)
                    Button("Try again") { Task { await load() } }
                        .buttonStyle(.tlSecondary)
                }
            } else {
                // Loading: nothing to see yet (most people aren't the owner, and get no panel).
                Color.clear.frame(height: 0).accessibilityHidden(true)
            }
        }
        .task(id: key) { await start() }
        // Switching units shows the same stored value: keep it on a 0.5 °C step.
        .onChange(of: units) { panel.celsius = Self.snap(panel.celsius) }
    }

    // MARK: Loading

    private func start() async {
        guard usable, panel.key != key else { return }
        panel = PanelState(key: key, limit: Double(snapshot?.chargeLimitSoc ?? 80))
        await load()
    }

    private func load() async {
        let k = key
        do {
            let data = try await model.api.controls(vin: vin)
            guard panel.key == k else { return }
            panel.data = data
            panel.loadError = nil
        } catch {
            guard panel.key == k else { return }
            if Task.isCancelled {
                // The view went away mid-load (a screen pushed over the Car screen): forget the
                // key so the next appearance loads again instead of staying empty.
                if panel.data == nil && panel.loadError == nil && !panel.hidden { panel.key = nil }
                return
            }
            // Not the owner, or not their car: no panel at all.
            if error.status == 403 || error.status == 404 { panel.hidden = true } else { panel.loadError = error.message }
        }
    }

    // MARK: Sending

    /// `changesCar`: a real command (not Check connection). Only those refresh the car's state
    /// afterwards, and only for those does a missing answer mean "may have run".
    private func run(_ label: String, changesCar: Bool,
                     _ send: @escaping @MainActor () async throws(ServerAPIError) -> CommandAnswer) {
        let k = key
        panel.busy = label
        panel.answer = nil
        Task {
            let shown: ShownAnswer
            do throws(ServerAPIError) {
                let answer = try await send()
                shown = ShownAnswer(label: label, outcome: answer.outcome, detail: answer.detail)
                if answer.outcome == .ok && changesCar { refreshCar() }
            } catch {
                // No answer at all: the request may have reached the server and the car anyway.
                shown = changesCar && error.isNoAnswer
                    ? ShownAnswer(label: label, outcome: .maybe, detail: "the server didn't answer, so it may or may not have run")
                    : ShownAnswer(label: label, outcome: .error, detail: error.message)
            }
            guard panel.key == k else { return }
            panel.busy = nil
            panel.answer = shown
            AccessibilityNotification.Announcement(words(for: shown, pairingURL: panel.data?.pairingURL)).post()
            await load()
        }
    }

    private func send(_ command: ControlCommand, celsius: Double? = nil, percent: Int? = nil) {
        let api = model.api, vin = vin
        let confirmed: Bool? = command.confirm != nil ? true : nil
        run(command.label, changesCar: true) { () async throws(ServerAPIError) -> CommandAnswer in
            try await api.command(vin: vin, name: command.name, celsius: celsius, percent: percent, confirmed: confirmed)
        }
    }

    /// After a command that worked: read the car now (never wakes it), then reload, so the
    /// state lines and the Car screen show what changed.
    private func refreshCar() {
        let vin = vin
        Task {
            _ = try? await model.api.refreshCar(vin: vin)
            await model.reloadVehicles()
        }
    }

    // MARK: Panel

    private static let withInput: Set<String> = ["set_temps", "set_charge_limit"]

    /// The nearest 0.5 °C, the car's step.
    private static func snap(_ celsius: Double) -> Double { (celsius * 2).rounded() / 2 }

    private var units: UnitSystem { model.settings.units }

    private var asleepWords: String {
        logging
            ? "The car is asleep. Commands need it awake: wake it, then try again."
            : "Logging is paused for this car, so FZERO can't wake it or read it. Turn logging on in Settings › Tesla accounts first."
    }

    @ViewBuilder
    private func content(_ data: ControlsResponse) -> some View {
        Card(title: "Controls", aside: AnyView(
            Text("Each tap is one signed command")
                .font(TL.Typeface.caption)
                .foregroundStyle(TL.Palette.inkMuted)
                .lineLimit(2)
                .multilineTextAlignment(.trailing))) {
            VStack(alignment: .leading, spacing: TL.Space.s4) {
                if let error = panel.loadError { NoticeCallout(error, tone: .taillight) }
                if !data.ready, let problem = data.problem { NoticeCallout(problem, tone: .amber) }
                if data.ready && asleep {
                    NoticeCallout(tone: .ion) {
                        Text(asleepWords)
                        if logging { WakeButton(vin: vin, name: name) }
                    }
                }

                ForEach(ControlGroup.allCases, id: \.self) { group in
                    groupSection(group, data)
                }

                if let answer = panel.answer {
                    answerView(answer, data: data)
                }

                connectionRow(data)

                if !data.history.isEmpty { history(data.history) }
            }
        }
    }

    @ViewBuilder
    private func groupSection(_ group: ControlGroup, _ data: ControlsResponse) -> some View {
        let commands = data.commands.filter { $0.group == group && !Self.withInput.contains($0.name) }
        let temp = group == .climate ? data.commands.first { $0.name == "set_temps" } : nil
        let limit = group == .charging ? data.commands.first { $0.name == "set_charge_limit" } : nil
        if !commands.isEmpty || temp != nil || limit != nil {
            // Why some of the group can't be used, shown (a disabled button can't say why).
            let why = data.ready ? data.commands.first { $0.group == group && !$0.available && $0.why != nil }?.why : nil
            VStack(alignment: .leading, spacing: TL.Space.s2) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(group.title).tlLabel().accessibilityAddTraits(.isHeader)
                    Text(Self.groupState(group, snapshot))
                        .font(TL.Typeface.caption)
                        .foregroundStyle(TL.Palette.inkMuted)
                    if let why {
                        Text(why).font(TL.Typeface.caption).foregroundStyle(TL.Palette.amber)
                    }
                }
                if !commands.isEmpty {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: TL.Space.s2)], alignment: .leading, spacing: TL.Space.s2) {
                        ForEach(commands) { command in
                            commandButton(command, ready: data.ready)
                        }
                    }
                }
                if let temp { temperatureRow(temp, ready: data.ready) }
                if let limit { limitRow(limit, ready: data.ready) }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(group.title)
        }
    }

    private func commandButton(_ command: ControlCommand, ready: Bool) -> some View {
        Button { send(command) } label: {
            Label(panel.busy == command.label ? "Sending…" : command.label, systemImage: Self.symbol(command.name))
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(.tlSecondary)
        .disabled(!ready || !command.available || panel.busy != nil)
        .accessibilityHint(command.available ? "" : (command.why ?? ""))
    }

    private func temperatureRow(_ command: ControlCommand, ready: Bool) -> some View {
        let metric = units == .metric
        let shown: Binding<Double> = metric
            ? $panel.celsius
            // Stored snapped to the car's 0.5 °C steps, so what's shown (in either unit) is what's sent.
            : Binding(get: { (panel.celsius * 9 / 5 + 32).rounded() }, set: { panel.celsius = Self.snap(($0 - 32) * 5 / 9) })
        let value = metric
            ? "\(panel.celsius.formatted(.number.precision(.fractionLength(0...1)))) °C"
            : "\(Int((panel.celsius * 9 / 5 + 32).rounded())) °F"
        return VStack(alignment: .leading, spacing: TL.Space.s2) {
            Stepper(value: shown, in: metric ? 15...28 : 59...82, step: metric ? 0.5 : 1) {
                HStack(spacing: TL.Space.s2) {
                    Image(systemName: "thermometer.medium").foregroundStyle(TL.Palette.inkMuted).accessibilityHidden(true)
                    Text("Cabin").font(TL.Typeface.body).foregroundStyle(TL.Palette.ink)
                    Text(value).font(TL.Typeface.data).monospacedDigit().foregroundStyle(TL.Palette.ink)
                }
            }
            .accessibilityLabel("Cabin temperature")
            .accessibilityValue(value)
            Button {
                send(command, celsius: Self.snap(panel.celsius))
            } label: {
                Label(panel.busy == command.label ? "Sending…" : command.label, systemImage: "thermometer.medium")
            }
            .buttonStyle(.tlSecondary)
            .disabled(!ready || !command.available || panel.busy != nil)
        }
    }

    private func limitRow(_ command: ControlCommand, ready: Bool) -> some View {
        VStack(alignment: .leading, spacing: TL.Space.s2) {
            HStack(spacing: TL.Space.s3) {
                Slider(value: $panel.limit, in: 50...100, step: 1) { Text("Charge limit") }
                    .tint(TL.Palette.ion)
                    .accessibilityValue("\(Int(panel.limit)) percent")
                Text("\(Int(panel.limit))%")
                    .font(TL.Typeface.data)
                    .monospacedDigit()
                    .foregroundStyle(TL.Palette.ink)
                    .frame(minWidth: 44, alignment: .trailing)
                    .accessibilityHidden(true)
            }
            Button {
                send(command, percent: Int(panel.limit))
            } label: {
                Label(panel.busy == command.label ? "Sending…" : command.label, systemImage: "battery.75percent")
            }
            .buttonStyle(.tlSecondary)
            .disabled(!ready || !command.available || panel.busy != nil)
            .accessibilityHint(command.available ? "" : (command.why ?? ""))
        }
    }

    private func connectionRow(_ data: ControlsResponse) -> some View {
        VStack(alignment: .leading, spacing: TL.Space.s1) {
            Button {
                let api = model.api, vin = vin
                run("Check connection", changesCar: false) { () async throws(ServerAPIError) -> CommandAnswer in
                    try await api.checkConnection(vin: vin)
                }
            } label: {
                Label(panel.busy == "Check connection" ? "Checking…" : "Check connection", systemImage: "key.fill")
            }
            .buttonStyle(.tlGhost)
            .disabled(!data.ready || panel.busy != nil)
            .accessibilityHint("Asks the car whether it knows FZERO's key. Nothing changes on the car.")
            if let url = data.pairingURL {
                Link(destination: url) {
                    Label("Add FZERO's key to a car", systemImage: "arrow.up.right.square")
                        .font(TL.Typeface.caption)
                }
                .foregroundStyle(TL.Palette.ion)
                .padding(.horizontal, TL.Space.s2)
                .accessibilityHint("Opens Tesla's page for adding the key, which hands over to the Tesla app.")
            }
        }
    }

    // MARK: Answers

    /// What happened, in words, with the next step when there is one (the website's `Answer`).
    private func answerView(_ answer: ShownAnswer, data: ControlsResponse) -> some View {
        let tone = Self.tone(for: answer.outcome)
        return NoticeCallout(tone: tone) {
            Text(words(for: answer, pairingURL: data.pairingURL))
            if answer.outcome == .notPaired, let url = data.pairingURL {
                Link(destination: url) {
                    Label("Add FZERO's key in the Tesla app", systemImage: "arrow.up.right.square")
                        .font(TL.Typeface.sans(14, .semibold))
                }
                .foregroundStyle(TL.Palette.ion)
            }
            if answer.outcome == .asleep && logging { WakeButton(vin: vin, name: name) }
        }
    }

    private func words(for answer: ShownAnswer, pairingURL: URL?) -> String {
        let label = answer.label, detail = answer.detail
        switch answer.outcome {
        case .ok:
            return "\(label): done\(detail.isEmpty ? "" : " (\(detail))")."
        case .notPaired:
            return pairingURL == nil
                ? "The car doesn't know FZERO's key yet. Add it in the Tesla app, then try again."
                : "The car doesn't know FZERO's key yet. Tap the link below on this iPhone and approve the key in the Tesla app, then try again."
        case .asleep:
            return asleepWords
        case .maybe:
            return "\(label): \(Self.sentence(detail.isEmpty ? "it may or may not have run" : detail)) Check the car before sending it again."
        case .failed:
            let reason = detail.hasSuffix(".") ? String(detail.dropLast()) : detail
            return "\(label): the car said no (\(reason))."
        case .error, .refused, .pending:
            return "\(label) didn't work: \(Self.sentence(detail.isEmpty ? "unknown error" : detail))"
        }
    }

    private static func tone(for outcome: CommandOutcome) -> NoticeTone {
        switch outcome {
        case .ok: .ion
        case .notPaired, .asleep, .maybe: .amber
        case .failed, .error, .refused, .pending: .taillight
        }
    }

    /// A detail sentence from the server, with or without its own full stop, capitalised.
    private static func sentence(_ s: String) -> String {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let last = t.last else { return t }
        let capped = t.prefix(1).uppercased() + t.dropFirst()
        return ".!?".contains(last) ? capped : capped + "."
    }

    // MARK: History

    private func history(_ items: [ControlHistoryItem]) -> some View {
        VStack(alignment: .leading, spacing: TL.Space.s2) {
            Text("Recent").tlLabel().accessibilityAddTraits(.isHeader)
            RowGroup {
                ForEach(items.prefix(5)) { item in
                    HStack(alignment: .firstTextBaseline, spacing: TL.Space.s3) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.label).font(TL.Typeface.bodyStrong).foregroundStyle(TL.Palette.ink)
                            Text(item.outcome.label + (item.detail.map { $0.isEmpty ? "" : " · \($0)" } ?? ""))
                                .font(TL.Typeface.caption)
                                .foregroundStyle(TL.Palette.inkMuted)
                        }
                        Spacer(minLength: TL.Space.s2)
                        Text(Self.when(item.requestedAt))
                            .font(TL.Typeface.caption)
                            .monospacedDigit()
                            .foregroundStyle(TL.Palette.inkMuted)
                            .multilineTextAlignment(.trailing)
                    }
                    .tlRow()
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    /// "4:12 PM" today, "Yesterday 4:12 PM", "Tue 4:12 PM" this week, else "Nov 3, 4:12 PM".
    private static func when(_ date: Date, now: Date = Date()) -> String {
        let cal = Calendar.current
        let time = date.formatted(date: .omitted, time: .shortened)
        if cal.isDateInToday(date) { return time }
        if cal.isDateInYesterday(date) { return "Yesterday \(time)" }
        let days = cal.dateComponents([.day], from: cal.startOfDay(for: date), to: cal.startOfDay(for: now)).day ?? 99
        if days < 7 { return "\(date.formatted(.dateTime.weekday(.abbreviated))) \(time)" }
        return "\(date.formatted(.dateTime.month(.abbreviated).day())), \(time)"
    }

    // MARK: State lines and symbols

    /// The latest reading's state for a group, so the right button is easy to pick.
    private static func groupState(_ group: ControlGroup, _ s: VehicleSnapshot?) -> String {
        guard let s else { return "State appears after the next reading" }
        func yes(_ v: Bool?, _ on: String, _ off: String) -> String? { v.map { $0 ? on : off } }
        let parts: [String?] = switch group {
        case .security: [yes(s.locked, "Locked", "Unlocked"), yes(s.sentryMode, "Sentry on", "Sentry off")]
        case .climate: [yes(s.isClimateOn, "Climate on", "Climate off"), yes(s.windowsOpen, "a window is open", "windows closed")]
        case .charging: [s.chargingState.map(chargingWords), s.chargeLimitSoc.map { "limit \($0)%" },
                         yes(s.chargePortDoorOpen, "port open", "port closed")]
        case .closures: [s.doorsOpen.frontTrunk ? "Frunk open" : "Frunk closed", s.doorsOpen.rearTrunk ? "trunk open" : "trunk closed"]
        }
        let text = parts.compactMap { $0 }.joined(separator: " · ")
        return text.isEmpty ? "As of the last reading" : "As of the last reading: \(text)"
    }

    private static func chargingWords(_ state: ChargingState) -> String {
        switch state {
        case .disconnected: "Unplugged"
        case .noPower: "Plugged in, no power"
        case .starting: "Starting to charge"
        case .charging: "Charging"
        case .complete: "Charge complete"
        case .stopped: "Charging stopped"
        }
    }

    private static func symbol(_ command: String) -> String {
        switch command {
        case "lock": "lock.fill"
        case "unlock": "lock.open.fill"
        case "sentry_on": "eye.fill"
        case "sentry_off": "eye.slash"
        case "flash_lights": "headlight.high.beam.fill"
        case "honk": "horn.blast.fill"
        case "climate_on": "fan.fill"
        case "climate_off": "fan.slash"
        case "vent_windows": "wind"
        case "close_windows": "car.window.left"
        case "charge_start": "bolt.fill"
        case "charge_stop": "bolt.slash.fill"
        case "charge_port_open", "charge_port_close": "ev.plug.dc.ccs1"
        case "frunk_open": "car.side.front.open"
        case "trunk_open": "car.side.rear.open"
        case "trunk_close": "car.side"
        default: "circle"
        }
    }
}
