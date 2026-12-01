import SwiftUI
import TeslaLinkCore

/// The first screen when nobody's signed in (web/src/screens/Welcome.tsx and SignIn.tsx): what
/// FZERO does, email-and-password sign-in ("Forgot password" emails a link that opens the
/// website to set one), and the demo car. A graphite showroom
/// after hours: one strip of light on the floor line (the mark's light bar at room scale), the
/// sign-in card lit from above, "logged." in brushed steel. No car, no Tesla logo.
///
/// On the open Duo the story sits left of the hinge and the card right; on an iPad in landscape
/// they stand side by side; on an iPhone they stack and scroll.
struct SignInView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.duoSplit) private var split
    @State private var email = ""
    @State private var password = ""
    /// "Forgot password": the card asks only for the email and sends a link.
    @State private var forgot = false
    @State private var sentTo: String?
    @State private var error: String?
    @State private var busy = false
    /// Bumped to run the strip's sweep again (once on arrival, again when a link is sent).
    @State private var sweep = 0
    @FocusState private var focus: Field?
    private enum Field { case email, password }

    var body: some View {
        Group {
            if split != nil {
                HingeColumns {
                    VStack(alignment: .leading, spacing: TL.Space.s8) {
                        header
                        copy
                        LightStrip(sweep: sweep)
                        placard
                    }
                    .frame(maxWidth: 460, alignment: .leading)
                } trailing: {
                    cardColumn.frame(maxWidth: 420)
                }
            } else {
                GeometryReader { proxy in
                    ScrollView {
                        VStack(spacing: 0) {
                            header
                                .frame(maxWidth: 1040, alignment: .leading)
                                .padding(.horizontal, TL.Space.s6)
                                .padding(.top, TL.Space.s4)
                            Spacer(minLength: TL.Space.s8)
                            ViewThatFits(in: .horizontal) {
                                HStack(alignment: .bottom, spacing: 56) {
                                    copy.frame(maxWidth: 520, alignment: .leading)
                                    cardColumn.frame(width: 400)
                                }
                                VStack(alignment: .leading, spacing: TL.Space.s8) {
                                    copy
                                    cardColumn
                                }
                                .frame(maxWidth: 560)
                            }
                            .frame(maxWidth: 1040)
                            .padding(.horizontal, TL.Space.s6)
                            .padding(.bottom, 28)
                            LightStrip(sweep: sweep)
                            placard
                                .frame(maxWidth: 1040, alignment: .leading)
                                .padding(.horizontal, TL.Space.s6)
                                .padding(.top, TL.Space.s6)
                                .padding(.bottom, TL.Space.s4)
                                .frame(maxWidth: .infinity)
                                // The floor runs on under the home indicator.
                                .background(alignment: .top) { Floor().padding(.bottom, -400) }
                        }
                        .frame(maxWidth: .infinity, minHeight: proxy.size.height)
                    }
                }
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .background(ShowroomWall().ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: model.signInError) { _, message in
            if let message { AccessibilityNotification.Announcement(message).post() }
        }
    }

    // MARK: Story

    private var header: some View {
        FZEROWordmark(lightBar: true)
            .frame(width: 116)
            .accessibilityAddTraits(.isHeader)
    }

    private var copy: some View {
        VStack(alignment: .leading, spacing: TL.Space.s4) {
            Text("Drive and charge log").tlLabel()
            VStack(alignment: .leading, spacing: 2) {
                Text("Every drive and charge,")
                    .font(TL.Typeface.display(30))
                    .foregroundStyle(TL.Palette.ink)
                Text("logged.")
                    .font(TL.Typeface.display(60))
                    .foregroundStyle(Showroom.steelText)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
            }
            .dynamicTypeSize(...DynamicTypeSize.accessibility1)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Every drive and charge, logged.")
            .accessibilityAddTraits(.isHeader)
            Text("FZERO's server reads your car around the clock and keeps the history for you, ready on this iPhone.")
                .font(TL.Typeface.sans(17))
                .foregroundStyle(TL.Palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var placard: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: TL.Space.s8) { placardItems }
            VStack(alignment: .leading, spacing: TL.Space.s3) { placardItems }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("What FZERO logs")
    }

    @ViewBuilder private var placardItems: some View {
        placardItem("Drives", "Routes and efficiency")
        placardItem("Charging", "Curves and cost")
        placardItem("Battery", "Health and drain while parked")
    }

    private func placardItem(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).tlLabel()
            Text(value).font(TL.Typeface.sans(15, .medium)).foregroundStyle(TL.Palette.ink)
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: Sign-in card

    private var cardColumn: some View {
        VStack(alignment: .leading, spacing: TL.Space.s6) {
            Card(title: "Sign in", hero: true) {
                VStack(alignment: .leading, spacing: TL.Space.s4) {
                    Text(forgot ? "Enter your email and we'll send a link to set a new password. It opens the website; then sign in here."
                         : "Sign in with your email and password.")
                        .font(TL.Typeface.body)
                        .foregroundStyle(TL.Palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                    if model.authState == .loading {
                        ProgressView("Signing you in…").tint(TL.Palette.ion).font(TL.Typeface.body)
                    } else if model.config == nil {
                        NoticeCallout("This copy of FZERO isn't connected to its server, so signing in isn't possible. Try the demo car instead.", tone: .amber)
                    } else if let sentTo {
                        sentState(sentTo)
                    } else {
                        form
                    }
                    if let message = error ?? model.signInError {
                        NoticeCallout(message, tone: .taillight)
                    }
                    Rectangle().fill(TL.Palette.edge).frame(height: 1).accessibilityHidden(true)
                    Label {
                        Text("FZERO lets your car sleep. It never wakes it on its own, and it sends a command only when you tap one.")
                    } icon: {
                        Image(systemName: "lock.fill").foregroundStyle(TL.Palette.inkMuted)
                    }
                    .font(TL.Typeface.caption)
                    .foregroundStyle(TL.Palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            .background(alignment: .top) { CeilingLight() }

            // Always offered, release builds too: someone without an account (an App Review
            // tester) can still look around.
            VStack(alignment: .leading, spacing: TL.Space.s1) {
                Button("Explore with a demo car", systemImage: "car.side") { model.enterDemo() }
                    .buttonStyle(.tlGhost)
                Text("No account needed: a month of sample drives and a charge in progress, kept on this iPhone only.")
                    .font(TL.Typeface.caption)
                    .foregroundStyle(TL.Palette.inkMuted)
                    .padding(.horizontal, TL.Space.s2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .zIndex(-1)   // the card's light falls behind the headline, never over it
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: TL.Space.s3) {
            Text("Email").tlLabel().accessibilityHidden(true)
            field(TextField("you@example.com", text: $email)
                .textContentType(.username)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(forgot ? .send : .next)
                .focused($focus, equals: .email)
                .onSubmit { if forgot { Task { await sendLink() } } else { focus = .password } }
                .accessibilityLabel("Email"), focused: focus == .email)
            if !forgot {
                Text("Password").tlLabel().accessibilityHidden(true)
                field(SecureField("", text: $password)
                    .textContentType(.password)
                    .submitLabel(.go)
                    .focused($focus, equals: .password)
                    .onSubmit { Task { await signIn() } }
                    .accessibilityLabel("Password"), focused: focus == .password)
            }
            Button { Task { if forgot { await sendLink() } else { await signIn() } } } label: {
                Text(busy ? (forgot ? "Sending…" : "Signing in…") : (forgot ? "Email me a link" : "Sign in")).frame(maxWidth: .infinity)
            }
            .buttonStyle(.tlPrimary)
            .disabled(busy)
            Button(forgot ? "Back to sign in" : "Forgot password, or never set one?") {
                forgot.toggle()
                error = nil
                model.signInError = nil
            }
            .buttonStyle(.tlGhost)
        }
    }

    /// The card's text field look: chamfered, lit in ion while focused.
    private func field(_ content: some View, focused: Bool) -> some View {
        content
            .font(TL.Typeface.body)
            .foregroundStyle(TL.Palette.ink)
            .padding(.vertical, TL.Space.s3)
            .padding(.horizontal, TL.Space.s3)
            .background(ChamferedRectangle(cut: TL.Chamfer.sm).fill(TL.Palette.surface2))
            .overlay(ChamferedRectangle(cut: TL.Chamfer.sm)
                .strokeBorder(focused ? TL.Palette.ion : TL.Palette.edgeStrong, lineWidth: focused ? 1.5 : 1))
            .shadow(color: focused ? TL.Palette.ion.opacity(0.35) : .clear, radius: 8)
            .animation(.easeOut(duration: 0.15), value: focused)
    }

    private func sentState(_ address: String) -> some View {
        VStack(alignment: .leading, spacing: TL.Space.s3) {
            Label {
                Text("Check your email for a link to set a new password.")
                    .font(TL.Typeface.bodyStrong)
                    .foregroundStyle(TL.Palette.ink)
            } icon: {
                Image(systemName: "envelope.fill").foregroundStyle(TL.Palette.ion)
            }
            Text("If \(address) has an account, a link to set a new password is on its way. It opens the website; set the password there, then sign in here. No email after a minute? Look in spam. Each link works once.")
                .font(TL.Typeface.caption)
                .foregroundStyle(TL.Palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
            Button("Back to sign in") {
                sentTo = nil
                forgot = false
                error = nil
            }
            .buttonStyle(.tlSecondary)
        }
    }

    private func signIn() async {
        guard !busy else { return }
        error = nil
        busy = true
        defer { busy = false }
        do {
            try await model.signIn(email: email, password: password)
            password = ""
            focus = nil
        } catch {
            self.error = error.message
            AccessibilityNotification.Announcement(error.message).post()
        }
    }

    private func sendLink() async {
        guard !busy else { return }
        error = nil
        busy = true
        defer { busy = false }
        do {
            let address = try await model.sendPasswordLink(email: email)
            sentTo = address
            focus = nil
            sweep += 1
            AccessibilityNotification.Announcement("A link to set a new password is on its way to \(address).").post()
        } catch {
            self.error = error.message
            AccessibilityNotification.Announcement(error.message).post()
        }
    }
}

/// While a sign-in link is being traded for a session: the wordmark and a spinner.
struct SigningInView: View {
    var body: some View {
        VStack(spacing: TL.Space.s8) {
            FZEROWordmark(lightBar: true).frame(width: 200)
            ProgressView("Signing you in…")
                .tint(TL.Palette.ion)
                .font(TL.Typeface.body)
                .foregroundStyle(TL.Palette.inkMuted)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ShowroomWall().ignoresSafeArea())
    }
}

// MARK: - The showroom

/// The sign-in screen's own shades (the website's `--wl-*` in welcome.css), Night and Daylight.
private enum Showroom {
    static let void = dyn(0x020303, 0xF6F7F8)
    static let wallHigh = dyn(0x060708, 0xEFF1F3)
    static let wall = dyn(0x0A0C0E, 0xE6E9EC)
    static let wallLit = dyn(0x0F1214, 0xDFE3E6)
    static let floor0 = dyn(0x121518, 0xD5DADF)
    static let floor1 = dyn(0x0B0D0F, 0xDDE1E5)
    static let floor2 = dyn(0x060708, 0xE4E7EA)
    static let floor3 = dyn(0x020303, 0xECEEF0)
    static let sweepCore = dyn(0xFFFFFF, 0x4CC9FF)
    static let vignette = Color(UIColor { $0.userInterfaceStyle == .light ? UIColor(white: 0.05, alpha: 0.04) : UIColor(white: 0, alpha: 0.5) })
    static let cone = Color(UIColor { $0.userInterfaceStyle == .light ? UIColor(white: 1, alpha: 0.55) : UIColor(red: 0.91, green: 0.97, blue: 1, alpha: 0.06) })
    /// How bright the strip rests once its sweep is done.
    static let stripRest = Color(UIColor { $0.userInterfaceStyle == .light ? UIColor(white: 1, alpha: 0.7) : UIColor(white: 1, alpha: 0.45) })

    /// Brushed steel lettering: light steel at Night, dark steel by Daylight.
    static let steelText = LinearGradient(stops: [
        .init(color: dyn(0xF4F7F9, 0x2A3036), location: 0),
        .init(color: dyn(0xCFD5DA, 0x0D1114), location: 0.45),
        .init(color: dyn(0x9AA3AB, 0x4C555D), location: 0.52),
        .init(color: dyn(0xC4CBD1, 0x343A40), location: 0.78),
        .init(color: dyn(0xE6EAED, 0x1D2227), location: 1),
    ], startPoint: .top, endPoint: .bottom)

    private static func dyn(_ night: UInt32, _ day: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .light ? UIColor(hex: day) : UIColor(hex: night) })
    }
}

/// The wall: near black at the top, lifting a little towards the floor line, with a soft vignette.
private struct ShowroomWall: View {
    var body: some View {
        ZStack {
            LinearGradient(stops: [
                .init(color: Showroom.void, location: 0),
                .init(color: Showroom.wallHigh, location: 0.26),
                .init(color: Showroom.wall, location: 0.6),
                .init(color: Showroom.wallLit, location: 1),
            ], startPoint: .top, endPoint: .bottom)
            RadialGradient(colors: [.clear, Showroom.vignette], center: UnitPoint(x: 0.5, y: 0.7), startRadius: 200, endRadius: 700)
        }
        .accessibilityHidden(true)
    }
}

/// The polished floor below the strip, with the strip's faint reflection.
private struct Floor: View {
    var body: some View {
        ZStack(alignment: .top) {
            LinearGradient(stops: [
                .init(color: Showroom.floor0, location: 0),
                .init(color: Showroom.floor1, location: 0.25),
                .init(color: Showroom.floor2, location: 0.6),
                .init(color: Showroom.floor3, location: 1),
            ], startPoint: .top, endPoint: .bottom)
            LinearGradient(colors: [TL.Palette.lightbar.opacity(0.06), .clear], startPoint: .top, endPoint: .bottom)
                .frame(height: 60)
        }
        .accessibilityHidden(true)
    }
}

/// A soft pool of light from a lamp just above the card, blurred so it has no edge.
private struct CeilingLight: View {
    var body: some View {
        Ellipse()
            .fill(Showroom.cone)
            .frame(height: 220)
            .blur(radius: 48)
            .offset(y: -90)
            .padding(.horizontal, -24)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// The floor line: one strip of light the width of the room. A bright sweep crosses it once on
/// arrival and again when a link is sent; never a loop, and never with Reduce Motion.
private struct LightStrip: View {
    let sweep: Int
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var progress: CGFloat = 0
    @State private var running = false

    var body: some View {
        Rectangle()
            .fill(LinearGradient(stops: [
                .init(color: TL.Palette.lightbar.opacity(0), location: 0),
                .init(color: TL.Palette.lightbar, location: 0.1),
                .init(color: TL.Palette.lightbar, location: 0.9),
                .init(color: TL.Palette.lightbar.opacity(0), location: 1),
            ], startPoint: .leading, endPoint: .trailing))
            .frame(height: 2)
            .mask(Showroom.stripRest)
            .shadow(color: TL.Palette.lightbar.opacity(0.5), radius: 6)
            .overlay(alignment: .leading) {
                GeometryReader { geo in
                    let width = min(240, geo.size.width * 0.35)
                    LinearGradient(colors: [.clear, Showroom.sweepCore, .clear], startPoint: .leading, endPoint: .trailing)
                        .frame(width: width, height: 2)
                        .shadow(color: TL.Palette.lightbar.opacity(0.9), radius: 10)
                        .offset(x: -width + progress * (geo.size.width + width))
                        .opacity(running ? 1 : 0)
                }
                .frame(height: 2)
            }
            .frame(maxWidth: .infinity)
            .accessibilityHidden(true)
            .onAppear(perform: play)
            .onChange(of: sweep) { play() }
    }

    private func play() {
        guard !reduceMotion, !running else { return }
        progress = 0
        running = true
        withAnimation(.easeInOut(duration: 1.4).delay(0.25)) {
            progress = 1
        } completion: {
            running = false
            progress = 0
        }
    }
}
