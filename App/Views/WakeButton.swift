import SwiftUI
import TeslaLinkCore

/// Wakes a sleeping car so it reports again (and takes commands); its next reading follows within
/// a minute or two (web/src/screens/WakeButton.tsx). Asks first: Tesla bills each wake, about
/// $0.02, and an awake car uses a little battery until it sleeps again. Owner only: the server
/// says so to anyone else, and the answer shows under the button.
///
/// Used in the Car screen's header and by Controls when a command finds the car asleep. Off in the
/// demo, which has no server to ask.
struct WakeButton: View {
    let vin: String
    let name: String
    @Environment(AppModel.self) private var model
    @State private var confirming = false
    @State private var busy = false
    @State private var note: String?

    private var usable: Bool { model.isSignedIn && !model.isDemo }

    var body: some View {
        VStack(alignment: .trailing, spacing: TL.Space.s1) {
            Button(busy ? "Waking…" : "Wake", systemImage: "power") { confirming = true }
                .buttonStyle(.tlSecondary)
                .disabled(busy || !usable)
                .accessibilityHint(usable
                    ? "Wakes the car so it reports again. Tesla bills each wake, about 2 cents."
                    : "Not available in the demo.")
            if let note {
                Text(note)
                    .font(TL.Typeface.caption)
                    .foregroundStyle(TL.Palette.inkMuted)
                    .multilineTextAlignment(.trailing)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .confirmationDialog("Wake \(name)?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Wake \(name)") { Task { await wake() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Tesla bills each wake (about $0.02), and the car uses a little battery while it's awake. It falls asleep again on its own.")
        }
    }

    private func wake() async {
        busy = true
        note = nil
        defer { busy = false }
        do {
            let answer = try await model.api.wakeCar(vin: vin)
            note = !answer.scheduled ? "Woken. FZERO is reading the car right now; it shows here with the next reading."
                : answer.state == "online" ? "Awake: the next reading comes within a minute or two."
                : "Waking: it takes up to 30 seconds; the next reading comes within a minute or two."
            await model.reloadVehicles()
        } catch {
            note = error.message
        }
        // Only for the car still on screen: a late answer about another car would confuse.
        if let note, model.selectedVehicle?.vin == vin { AccessibilityNotification.Announcement(note).post() }
    }
}
