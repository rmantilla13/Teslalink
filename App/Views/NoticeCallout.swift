import SwiftUI

/// How a `NoticeCallout` reads: amber for "check this", taillight for "that didn't work", ion for
/// information, charge for "done".
enum NoticeTone: Sendable, Equatable {
    case amber, taillight, ion, charge

    var color: Color {
        switch self {
        case .amber: TL.Palette.amber
        case .taillight: TL.Palette.taillight
        case .ion: TL.Palette.ion
        case .charge: TL.Palette.charge
        }
    }

    var symbol: String {
        switch self {
        case .taillight: "exclamationmark.triangle.fill"
        case .charge: "checkmark.circle.fill"
        case .amber, .ion: "info.circle.fill"
        }
    }
}

/// A short message in a tinted, chamfered box with a glyph: what happened and what to do next
/// (the website's `Notice`).
struct NoticeCallout<Content: View>: View {
    var tone: NoticeTone = .amber
    @ViewBuilder var content: Content

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: TL.Space.s2) {
            Image(systemName: tone.symbol)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(tone.color)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: TL.Space.s2) { content }
                .font(TL.Typeface.sans(14, .medium))
                .foregroundStyle(TL.Palette.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, TL.Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ChamferedRectangle(cut: TL.Chamfer.sm).fill(tone.color.opacity(0.12)))
        .background(ChamferedRectangle(cut: TL.Chamfer.sm).fill(TL.Palette.surface1))
    }
}

extension NoticeCallout where Content == Text {
    init(_ text: String, tone: NoticeTone = .amber) {
        self.init(tone: tone) { Text(text) }
    }
}
