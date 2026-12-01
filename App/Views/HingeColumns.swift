import SwiftUI

extension EnvironmentValues {
    /// The open Duo's hinge, in points from the leading edge, for full-width screens (sign-in)
    /// that split there. nil everywhere else.
    @Entry var duoSplit: CGFloat?
}

/// Two columns meeting at the open Duo's hinge, each scrolling on its own and centred in its
/// half; one scrolling column on anything else.
struct HingeColumns<Leading: View, Trailing: View>: View {
    @Environment(\.duoSplit) private var split
    @ViewBuilder var leading: Leading
    @ViewBuilder var trailing: Trailing

    var body: some View {
        if let split {
            HStack(spacing: 0) {
                column(leading).frame(width: split)
                Rectangle().fill(TL.Palette.edge).frame(width: 1).ignoresSafeArea()
                column(trailing).frame(maxWidth: .infinity)
            }
        } else {
            ScrollView {
                VStack(spacing: 28) {
                    leading
                    trailing
                }
                .padding(TL.Space.s4)
                .frame(maxWidth: .infinity)
            }
        }
    }

    private func column(_ content: some View) -> some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 28) { content }
                    .padding(TL.Space.s6)
                    .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
        }
    }
}
