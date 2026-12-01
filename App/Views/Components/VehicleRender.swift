import SwiftUI
import TeslaLinkCore

/// The car on the Car screen (web/src/ui/CarRender.tsx). Best first, as `VehicleImage.choices` lists
/// them: Tesla's configurator render in the car's own paint (cropped to where the car sits), a
/// photo of its model from the TeslaLink site, then the drawn steel side view. An image that fails
/// to load is skipped. The car stands on a floor light that turns green and pulses while it
/// charges, and ion while the charge port is open.
struct VehicleVisual: View {
    let vin: String
    let config: VehicleConfig?
    let name: String
    var charging = false
    var portOpen = false
    var height: CGFloat = 168
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var failed: Set<URL> = []
    @State private var pulse = false

    private enum Pick: Equatable {
        case builder(VehicleImage.BuilderImage)
        case photo(VehiclePhoto, URL)
        case drawn
    }

    /// The first image that hasn't failed. Photos live on the TeslaLink site, so they need its
    /// address (a build without server settings skips them).
    private var pick: Pick {
        for choice in VehicleImage.choices(for: config, vin: vin) {
            switch choice {
            case .builder(let b):
                if !failed.contains(b.url) { return .builder(b) }
            case .photo(let p):
                if let origin = model.config?.origin {
                    let url = p.url(origin: origin)
                    if !failed.contains(url) { return .photo(p, url) }
                }
            }
        }
        return .drawn
    }

    var body: some View {
        let glow = charging ? TL.Palette.charge : portOpen ? TL.Palette.ion : TL.Palette.lightbar
        ZStack(alignment: .bottom) {
            Ellipse()
                .fill(RadialGradient(colors: [glow.opacity(charging ? 0.34 : 0.2), .clear], center: .center, startRadius: 0, endRadius: 170))
                .frame(height: 54)
                .padding(.horizontal, 20)
                .opacity(charging && pulse ? 0.5 : 1)
                .accessibilityHidden(true)
            image
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.bottom, 12)
        }
        .frame(maxWidth: .infinity)
        .frame(height: height)
        .onChange(of: charging, initial: true) { _, on in
            guard !reduceMotion else { return }
            if on {
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { pulse = true }
            } else {
                withAnimation(.easeOut(duration: 0.3)) { pulse = false }
            }
        }
    }

    @ViewBuilder private var image: some View {
        switch pick {
        case .builder(let b):
            BuilderImageView(image: b) { failed.insert(b.url) }
                .accessibilityLabel("\(name) in its paint")
        case .photo(let p, let url):
            AsyncImage(url: url, transaction: Transaction(animation: .easeInOut)) { phase in
                switch phase {
                case .success(let img): img.resizable().scaledToFit().transition(.opacity)
                case .failure: Color.clear.task { failed.insert(url) }
                default: ProgressView().tint(TL.Palette.steel)
                }
            }
            .padding(.horizontal, TL.Space.s4)
            .accessibilityLabel("\(name), \(p.label)")
        case .drawn:
            CarSideRender(paint: config?.exteriorColor, charging: charging, portOpen: portOpen)
                .padding(.horizontal, TL.Space.s6)
                .accessibilityLabel("\(name), side view")
        }
    }
}

/// Tesla's configurator render (720 × 405, transparent), cropped to the car: the frame takes the
/// car's own proportions and the render is placed so only the car shows.
private struct BuilderImageView: View {
    let image: VehicleImage.BuilderImage
    let onFailure: () -> Void

    var body: some View {
        AsyncImage(url: image.url, transaction: Transaction(animation: .easeInOut)) { phase in
            switch phase {
            case .success(let img):
                GeometryReader { geo in
                    let fullWidth = geo.size.width / image.crop.width
                    let fullHeight = fullWidth * VehicleImage.BuilderImage.renderHeight / VehicleImage.BuilderImage.renderWidth
                    img.resizable()
                        .frame(width: fullWidth, height: fullHeight)
                        .offset(x: -image.crop.x * fullWidth, y: -image.crop.y * fullHeight)
                }
                .aspectRatio(image.aspectRatio, contentMode: .fit)
                .clipped()
                .transition(.opacity)
            case .failure:
                Color.clear.task { onFailure() }
            default:
                ProgressView().tint(TL.Palette.steel)
            }
        }
    }
}

/// The steel side view from the design (iPad and Car artboards): the body in the car's paint, a
/// dark glasshouse, the light-bar tail lamp and a charge port light.
struct CarSideRender: View {
    let paint: String?
    var charging = false
    var portOpen = false

    var body: some View {
        let (top, bottom) = Self.paintStops(paint)
        let port: Color? = charging ? TL.Palette.charge : portOpen ? TL.Palette.ion : nil
        Canvas { ctx, size in
            let s = min(size.width / 300, size.height / 110)
            let ox = (size.width - 300 * s) / 2, oy = (size.height - 110 * s) / 2
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + x * s, y: oy + y * s) }
            func poly(_ xy: [(CGFloat, CGFloat)]) -> Path {
                var p = Path()
                p.addLines(xy.map { pt($0.0, $0.1) })
                p.closeSubpath()
                return p
            }
            func circle(_ cx: CGFloat, _ cy: CGFloat, _ r: CGFloat) -> Path {
                Path(ellipseIn: CGRect(x: ox + (cx - r) * s, y: oy + (cy - r) * s, width: 2 * r * s, height: 2 * r * s))
            }
            let body = poly([(10, 78), (14, 60), (62, 51), (150, 21), (232, 29), (288, 47), (292, 78)])
            ctx.fill(body, with: .linearGradient(Gradient(colors: [top, bottom]), startPoint: pt(0, 21), endPoint: pt(0, 78)))
            // Glass and tyres stay dark in both themes; only the body takes the paint.
            ctx.fill(poly([(92, 51), (150, 30), (222, 35), (252, 51)]), with: .color(Color(red: 0.07, green: 0.08, blue: 0.09)))
            var sill = Path()
            sill.move(to: pt(10, 66))
            sill.addLine(to: pt(292, 66))
            ctx.stroke(sill, with: .color(Color(red: 0.36, green: 0.39, blue: 0.42)), lineWidth: max(1, s))
            ctx.fill(Path(CGRect(x: ox + 258 * s, y: oy + 48 * s, width: 32 * s, height: 2.5 * s)), with: .color(TL.Palette.lightbar))
            for cx in [72.0, 232.0] {
                ctx.fill(circle(cx, 80, 19), with: .color(Color(red: 0.10, green: 0.12, blue: 0.13)))
                ctx.stroke(circle(cx, 80, 19), with: .color(Color(red: 0.23, green: 0.25, blue: 0.28)), lineWidth: 3 * s)
                ctx.fill(circle(cx, 80, 7), with: .color(Color(red: 0.23, green: 0.25, blue: 0.28)))
            }
            if let port {
                ctx.fill(circle(14, 64, 8), with: .color(port.opacity(0.25)))
                ctx.fill(circle(14, 64, 3.5), with: .color(port))
            }
        }
        .aspectRatio(300 / 110, contentMode: .fit)
    }

    /// Approximate paint colours, top and bottom of the body (as the website's `paintColor`).
    static func paintStops(_ name: String?) -> (Color, Color) {
        func hex(_ v: UInt32) -> Color { Color(UIColor(hex: v)) }
        return switch name?.lowercased().replacingOccurrences(of: " ", with: "") {
        case "solidblack", "obsidianblack", "diamondblack": (hex(0x2A2D31), hex(0x0D0F11))
        case "pearlwhite": (hex(0xF2F4F5), hex(0xB9BFC4))
        case "deepblue", "deepbluemetallic": (hex(0x3A5A92), hex(0x14244A))
        case "midnightsilver", "stealthgrey": (hex(0x5A6068), hex(0x2B2F34))
        case "redmulticoat", "ultrared": (hex(0xC2262F), hex(0x5E0C10))
        case "midnightcherryred": (hex(0x6B1424), hex(0x2C050C))
        case "quicksilver", "silvermetallic": (hex(0xD4D8DB), hex(0x878D92))
        case "marineblue": (hex(0x2D5E93), hex(0x122A48))
        default: (hex(0xD4DADE), hex(0x7F8890))   // brushed steel
        }
    }
}
