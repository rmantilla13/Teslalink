import SwiftUI
import UIKit

/// The FZERO wordmark: the owner's logo, brushed steel by default and plain ink where it's small,
/// optionally over the light bar as on the app icon. Size it with a width or a height; it keeps
/// its own proportions. Never Tesla red, never a Tesla mark.
struct FZEROWordmark: View {
    enum Finish { case steel, ink }

    var finish: Finish = .steel
    /// The light bar under the letters, the wordmark's width (the app icon's lockup).
    var lightBar = false

    var body: some View {
        let board = lightBar ? Brand.lockup : Brand.wordmarkSize
        ZStack {
            BrandShape(art: .wordmark, artboard: board).fill(fill(board))
            if lightBar {
                BrandShape(art: .lightBar, artboard: board)
                    .fill(TL.Palette.lightbar)
                    .tlGlow(TL.Palette.lightbar, radius: 4)
            }
        }
        .aspectRatio(board.width / board.height, contentMode: .fit)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("FZERO")
    }

    private func fill(_ board: CGSize) -> AnyShapeStyle {
        switch finish {
        case .ink:
            AnyShapeStyle(TL.Palette.ink)
        case .steel:
            // Ends at the letters' foot, not under the light bar, so they keep their full range.
            AnyShapeStyle(LinearGradient(stops: Brand.steel, startPoint: .top,
                                         endPoint: UnitPoint(x: 0.5, y: Brand.wordmarkSize.height / board.height)))
        }
    }
}

/// One piece of brand art scaled to fit its rect, proportions kept, centred.
private struct BrandShape: Shape {
    let art: Brand.Art
    /// The box the art is drawn in, in the art's units.
    let artboard: CGSize

    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width / artboard.width, rect.height / artboard.height)
        let origin = CGPoint(x: rect.midX - artboard.width * scale / 2, y: rect.midY - artboard.height * scale / 2)
        return art.path.applying(CGAffineTransform(translationX: origin.x, y: origin.y).scaledBy(x: scale, y: scale))
    }
}

private enum Brand {
    enum Art {
        case wordmark, lightBar

        var path: Path {
            switch self {
            case .wordmark: Brand.wordmarkPath
            case .lightBar: Path(CGRect(x: 0, y: wordmarkSize.height + barGap, width: wordmarkSize.width, height: barHeight))
            }
        }
    }

    /// Parsed once.
    static let wordmarkPath = Path(parse(wordmarkData))

    /// The wordmark's artboard (the logo's), y down.
    static let wordmarkSize = CGSize(width: 447.982, height: 114)
    /// The light bar's gap and thickness under the letters, in the same units (as on the app icon).
    static let barGap: CGFloat = 38
    static let barHeight: CGFloat = 8
    static let lockup = CGSize(width: wordmarkSize.width, height: wordmarkSize.height + barGap + barHeight)

    /// Light to mid steel at Night (the app icon's), dark steel by Daylight so it reads on the
    /// light ground.
    static let steel: [Gradient.Stop] = [
        .init(color: dyn(0xF2F5F7, 0x5B646C), location: 0),
        .init(color: dyn(0xB9C1C8, 0x2A3036), location: 0.55),
        .init(color: dyn(0x8A939B, 0x1D2227), location: 1),
    ]

    private static func dyn(_ night: UInt32, _ day: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .light ? UIColor(hex: day) : UIColor(hex: night) })
    }

    /// The wordmark as one SVG path (absolute M, L, C and Z with "x,y" pairs) in `wordmarkSize`.
    /// From the owner's FZERO logo artwork.
    static let wordmarkData = """
        M97.7,0.1L94.7,23.8L43.7,23.8C41.3,23.8 39.6,24.3 38.6,25.3C37.6,26.3 37,27.7 36.7,29.5L34.6,45.6L91.8,45.6\
        L88.9,68.8L31.7,68.8L26,113.8L0,113.8L11.2,26C13.4,8.7 23,0 40,0Z\
        M94.2,90.1L151.3,23.4L102.7,23.4L105.7,0L184.9,0L181.9,23.4L124.8,90.1L173.4,90.1L170.4,113.8L91.2,113.8Z\
        M189.2,0.1L272.4,0.1L269.4,23.8L212.2,23.8L209.4,45.7L266.6,45.7L263.7,68.9L206.5,68.9L204.5,84.5\
        C204.3,86.3 204.5,87.7 205.3,88.7C206.1,89.7 207.6,90.2 210,90.2L260.9,90.2L257.9,113.9L200.2,113.9\
        C183.2,113.9 175.9,105.2 178.1,87.9Z\
        M307.7,23.9C305.3,23.9 303.6,24.4 302.6,25.4C301.6,26.4 301,27.8 300.7,29.6L297.3,56.6L322,56.6\
        C324.4,56.6 326.1,56.1 327.1,55.1C328.1,54.1 328.7,52.7 329,50.9L331.7,29.6C331.9,27.8 331.7,26.4 330.9,25.4\
        C330.1,24.4 328.6,23.9 326.2,23.9Z\
        M290,114L264,114L275.2,26.2C277.4,8.9 287,0.2 304,0.2L336.1,0.2C353.1,0.2 360.4,8.9 358.2,26.2L354.7,53.7\
        C352.7,69.5 344.4,78.1 330,79.5L354.3,113.9L321.8,113.9L298.8,79.7L294.4,79.7Z\
        M407.5,90.5C409.9,90.5 411.6,90 412.6,89C413.6,88 414.2,86.6 414.5,84.8L421.6,29.1C421.8,27.3 421.6,25.9 420.8,24.9\
        C420,23.9 418.5,23.4 416.1,23.4L396.5,23.4C394.1,23.4 392.4,23.9 391.4,24.9C390.4,25.9 389.8,27.3 389.5,29.1\
        L382.4,84.8C382.2,86.6 382.4,88 383.2,89C384,90 385.5,90.5 387.9,90.5Z\
        M378.5,114C361.5,114 354.2,105.3 356.4,88L364.2,26.3C366.4,9 376,0.3 393,0.3L425.5,0.3C442.5,0.3 449.8,9 447.6,26.3\
        L439.8,88C437.6,105.3 428,114 411,114Z
        """

    /// Parses an SVG path made of absolute M, L, C and Z commands.
    static func parse(_ d: String) -> CGPath {
        let path = CGMutablePath()
        let scanner = Scanner(string: d)
        scanner.charactersToBeSkipped = CharacterSet(charactersIn: " ,\n")
        func point() -> CGPoint { CGPoint(x: scanner.scanDouble() ?? 0, y: scanner.scanDouble() ?? 0) }
        while let command = scanner.scanCharacter() {
            switch command {
            case "M": path.move(to: point())
            case "L": path.addLine(to: point())
            case "C":
                let c1 = point(), c2 = point()
                path.addCurve(to: point(), control1: c1, control2: c2)
            case "Z": path.closeSubpath()
            default: assertionFailure("Unexpected path command \(command)")
            }
        }
        return path
    }
}
