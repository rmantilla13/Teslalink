import SwiftUI
import TeslaLinkCore

@main
struct TeslaLinkApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    init() { Appearance.apply() }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
        }
        .onChange(of: scenePhase) { _, phase in
            // Inactive still means on screen (a system alert, Control Center): keep the data live.
            model.scenePhaseChanged(active: phase != .background)
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var tab = DebugLaunch.section ?? .car
    @State private var hinge: HingeState = HingeObserver.isSupported ? .unknown : .none
    @State private var geometry = PaneGeometry()
    @State private var pane = PaneSelection()

    /// Two panes split at the hinge: the Duo open in landscape. Until the hinge reports (the
    /// first frame), a wide phone screen is taken to be an open Duo, the main target.
    private var duoPanes: Bool {
        guard geometry.isLandscape else { return false }
        switch hinge {
        case .open: return true
        case .unknown: return UIDevice.current.userInterfaceIdiom == .phone && geometry.size.width > 800
        case .none, .closed: return false
        }
    }

    /// Where the menu goes. The bottom bar only where the screen is narrow: an iPhone held
    /// upright, the Duo's outer screen. With room to spare (the Duo open, either way up; a phone
    /// on its side) it goes down the side: in the column the system keeps for the clock and
    /// Wi-Fi where there is one (the Duo's, on the right, or the left with it turned round), free
    /// below them, or else in a rail of its own along the leading edge.
    private var menu: MenuPlacement {
        guard geometry.size.width >= 600 else { return .tabBar }
        let i = geometry.insets
        if i.trailing >= 60, i.trailing >= i.leading { return .systemColumn(.trailing) }
        if i.leading >= 60 { return .systemColumn(.leading) }
        return .leadingRail
    }

    /// The iPad layout. Never on a device with a hinge: while the Duo unfolds, its width turns
    /// regular a moment before the hinge reports open, and a sidebar there would rebuild the
    /// phone stacks (losing the tab's place). The Duo opened in portrait stays on the phone layout.
    private var sidebar: Bool {
        guard sizeClass == .regular else { return false }
        switch hinge {
        case .none: return true
        case .unknown: return UIDevice.current.userInterfaceIdiom == .pad   // an iPad has no hinge
        case .closed, .open: return false
        }
    }

    /// Nobody signed in and not in the demo: the sign-in screen instead of the app.
    private var showsSignIn: Bool { !model.isDemo && !model.isSignedIn }

    var body: some View {
        ZStack {
            if showsSignIn {
                if model.authState == .loading {
                    // A sign-in link being traded for a session.
                    SigningInView()
                } else {
                    // Signed out: the email sign-in, and the demo car. Leaving the demo comes back here.
                    NavigationStack { SignInView() }
                        .environment(\.duoSplit, duoPanes ? geometry.hingeX : nil)
                }
            } else if sidebar {
                SidebarRoot()
            } else {
                // PhoneRoot keeps its place when the Duo folds or unfolds, so the selected tab
                // and any pushed screen survive the change.
                let menu = menu
                HStack(spacing: 0) {
                    PhoneRoot(tab: $tab, menu: menu, hingeEdge: duoPanes ? .trailing : [])
                        .frame(width: duoPanes ? geometry.hingeX : nil)
                    if duoPanes {
                        Rectangle().fill(TL.Palette.edge).frame(width: 1).ignoresSafeArea()
                        CompanionPane(tab: $tab, hingeEdge: .leading).frame(maxWidth: .infinity)
                    }
                }
                .overlay {
                    if case .systemColumn(let edge) = menu {
                        let column = edge == .trailing ? geometry.insets.trailing : geometry.insets.leading
                        TLSideRail(selection: $tab, edge: edge, inSystemColumn: true)
                            .frame(width: column)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: edge == .trailing ? .trailing : .leading)
                            .ignoresSafeArea()
                    }
                }
                .environment(\.paneSelection, duoPanes ? pane : nil)
            }
        }
        .onGeometryChange(for: PaneGeometry.self) { PaneGeometry(size: $0.size, insets: $0.safeAreaInsets) } action: { geometry = $0 }
        // Signing in, or picking the demo, starts on the Car screen with nothing picked from
        // whatever was on screen before.
        .onChange(of: showsSignIn) { _, signIn in
            guard !signIn else { return }
            tab = .car
            pane = PaneSelection()
        }
        // The sign-in link from the email (teslalink://auth/callback).
        .onOpenURL { url in model.handle(url: url) }
        .background(HingeObserver(state: $hinge).frame(width: 0, height: 0).accessibilityHidden(true))
        .overlay(alignment: .top) {
            if DebugLaunch.geometry { GeometryReadout(geometry: geometry, hinge: hinge) }
        }
        .tint(TL.Palette.ion)
        .preferredColorScheme(model.settings.theme.colorScheme)
        .alert("Something went wrong", isPresented: Binding(get: { model.errorMessage != nil }, set: { if !$0 { model.errorMessage = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.errorMessage ?? "")
        }
    }
}

/// The phone layout, also the open Duo's left pane: one navigation stack per section, with the
/// menu below (the flat steel tab bar) or beside it (`MenuPlacement`). A section's stack is
/// created on first visit and kept, so each section keeps its place (scroll position, pushed
/// drive) like a system tab bar would.
struct PhoneRoot: View {
    @Binding var tab: AppSection
    var menu: MenuPlacement = .tabBar
    /// The edge facing the open Duo's hinge, in the left pane (`InnerEdgesFix`).
    var hingeEdge: Edge.Set = []
    @State private var visited: Set<AppSection> = []

    var body: some View {
        // The rail sits beside the stacks rather than in a safe-area inset: the stacks' screens
        // (UIKit underneath) don't see SwiftUI's insets. Either way round, the stacks keep their
        // place in the tree, so folding, unfolding or turning the phone never rebuilds them (and
        // their pushed screens).
        HStack(spacing: 0) {
            if menu == .leadingRail { TLSideRail(selection: $tab, edge: .leading, inSystemColumn: false) }
            ZStack {
                ForEach(AppSection.allCases) { section in
                    if visited.contains(section) || section == tab {
                        NavigationStack { section.rootView }
                            .opacity(section == tab ? 1 : 0)
                            .allowsHitTesting(section == tab)
                            .accessibilityHidden(section != tab)
                            .environment(\.tabIsActive, section == tab)
                    }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if menu == .tabBar { TLTabBar(selection: $tab) }
            }
            .environment(\.innerEdges, hingeEdge.union(menu == .leadingRail ? .leading : []))
        }
        .onChange(of: tab, initial: true) { _, t in visited.insert(t) }
    }
}
