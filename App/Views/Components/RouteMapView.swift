import MapKit
import SwiftUI
import TeslaLinkCore

/// What a drive's route is coloured by.
enum RouteColoring: String, CaseIterable {
    case speed = "Speed", power = "Power", elevation = "Elevation"

    func value(_ p: Position) -> Double? {
        switch self {
        case .speed: p.speedKmh
        case .power: p.powerKw
        case .elevation: p.elevationM
        }
    }
}

/// A marker on a map: where a drive started and ended, the car, where it charged.
struct MapMark: Equatable {
    enum Kind: Equatable { case start, end, car, charge }
    var kind: Kind
    var latitude: Double
    var longitude: Double
    /// The car's heading while it drives: an arrow instead of a dot.
    var heading: Double?

    var coordinate: CLLocationCoordinate2D { .init(latitude: latitude, longitude: longitude) }

    var title: String {
        switch kind {
        case .start: "Start"
        case .end: "End"
        case .car: "The car"
        case .charge: "Where it charged"
        }
    }
}

/// A map with a route and markers (web/src/ui/RouteMap.tsx), in MapKit. It frames the route and
/// markers, and keeps following them as a drive grows until someone pans or zooms, so a live
/// drive's map doesn't jump back while it's being looked at.
struct RouteMapView: View {
    var positions: [Position] = []
    /// A drive's simplified route, drawn plain when there are no positions.
    var route: [RoutePoint] = []
    /// Stretches the car didn't report, drawn dashed and muted: from where a drive first seen
    /// moving was last parked to its first reading, or an inferred drive's before and after.
    var unseen: [[CLLocationCoordinate2D]] = []
    var marks: [MapMark] = []
    /// Colour the route by a reading (edge-strong → ion → lightbar), or nil for a plain ion line.
    var coloring: RouteColoring? = .speed
    /// A value tag on the map, such as the top speed.
    var tag: MapTag?
    var height: CGFloat = 240
    var cut: CGFloat = TL.Chamfer.sm
    /// What the map shows, for VoiceOver.
    let label: String

    @Environment(\.colorScheme) private var scheme
    /// False behind another tab (PhoneRoot keeps tabs alive, hidden). A map made while hidden
    /// doesn't load its tiles until someone pans it, so a hidden tab gets a placeholder and the
    /// map is made when the tab comes to the front.
    @Environment(\.tabIsActive) private var tabIsActive
    @State private var camera: MapCameraPosition = .automatic

    struct MapTag: Equatable {
        var latitude: Double
        var longitude: Double
        var text: String
        var coordinate: CLLocationCoordinate2D { .init(latitude: latitude, longitude: longitude) }
    }

    var body: some View {
        Group {
            if tabIsActive {
                map
            } else {
                TL.Palette.ground.opacity(0.6)
            }
        }
        .frame(height: height)
        .clipShape(ChamferedRectangle(cut: cut))
        .accessibilityLabel(label)
    }

    private var map: some View {
        let coords = coordinates
        return Map(position: $camera) {
            ForEach(Array(unseen.enumerated()), id: \.offset) { _, line in
                MapPolyline(coordinates: line)
                    .stroke(TL.Palette.inkMuted.opacity(0.8), style: StrokeStyle(lineWidth: 2.5, lineCap: .round, dash: [5, 6]))
            }
            if coords.count > 1 {
                MapPolyline(coordinates: coords)
                    .stroke(TL.Palette.ion.opacity(0.22), style: StrokeStyle(lineWidth: 9, lineCap: .round, lineJoin: .round))
                if let runs = coloredRuns {
                    ForEach(runs) { run in
                        MapPolyline(coordinates: run.coordinates)
                            .stroke(run.color, style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round))
                    }
                } else {
                    MapPolyline(coordinates: coords)
                        .stroke(TL.Palette.ion, style: StrokeStyle(lineWidth: 3.5, lineCap: .round, lineJoin: .round))
                }
            }
            ForEach(Array(marks.enumerated()), id: \.offset) { _, mark in
                Annotation(mark.title, coordinate: mark.coordinate, anchor: .center) { MarkView(mark: mark) }
                    .annotationTitles(.hidden)
            }
            if let tag {
                Annotation(tag.text, coordinate: tag.coordinate, anchor: .bottom) {
                    ValueTag(text: tag.text, color: TL.Palette.lightbar).padding(.bottom, 6)
                }
                .annotationTitles(.hidden)
            }
        }
        .mapStyle(.standard(elevation: .flat, emphasis: .muted, pointsOfInterest: .excludingAll))
        .onAppear { camera = fitted }
        .onChange(of: fitKey) {
            // Follow new data until the person moves the map themselves.
            guard !camera.positionedByUser else { return }
            withAnimation(.easeInOut(duration: 0.6)) { camera = fitted }
        }
    }

    private var coordinates: [CLLocationCoordinate2D] {
        positions.isEmpty ? route.map { .init(latitude: $0.lat, longitude: $0.lon) } : positions.map(\.coordinate)
    }

    /// The route in runs of one colour. Readings are bucketed into a dozen steps, so a long drive
    /// is a few dozen lines instead of one per reading.
    private var coloredRuns: [Run]? {
        guard let coloring, positions.count > 1 else { return nil }
        let values = positions.map(coloring.value)
        let known = values.compactMap { $0 }
        guard let lo = known.min(), let top = known.max() else { return nil }
        let hi = max(top, lo + 1)
        let steps = 12.0
        var runs: [Run] = []
        var current: (step: Int, coords: [CLLocationCoordinate2D])?
        for i in 1..<positions.count {
            let v = values[i] ?? values[i - 1]
            let t = v.map { ($0 - lo) / (hi - lo) } ?? 0.5
            let step = Int((t * steps).rounded())
            let a = positions[i - 1].coordinate, b = positions[i].coordinate
            if let c = current, c.step == step {
                current?.coords.append(b)
            } else {
                if let c = current { runs.append(Run(id: runs.count, coordinates: c.coords, color: RouteHeat.color(Double(c.step) / steps, light: scheme == .light))) }
                current = (step, [a, b])
            }
        }
        if let c = current { runs.append(Run(id: runs.count, coordinates: c.coords, color: RouteHeat.color(Double(c.step) / steps, light: scheme == .light))) }
        return runs
    }

    struct Run: Identifiable {
        let id: Int
        let coordinates: [CLLocationCoordinate2D]
        let color: Color
    }

    /// What decides the framing: the route's length and ends, and the markers.
    private struct FitKey: Equatable {
        var count: Int
        var first: [Double]
        var last: [Double]
        var marks: [MapMark]
        var unseen: Int
    }

    private var fitKey: FitKey {
        let c = coordinates
        return FitKey(count: c.count, first: c.first.map { [$0.latitude, $0.longitude] } ?? [],
                      last: c.last.map { [$0.latitude, $0.longitude] } ?? [], marks: marks, unseen: unseen.count)
    }

    /// The route and markers with some room around them; about 700 m across for a single point.
    private var fitted: MapCameraPosition {
        let points = coordinates + unseen.flatMap { $0 } + marks.map(\.coordinate)
        guard let minLat = points.map(\.latitude).min(), let maxLat = points.map(\.latitude).max(),
              let minLon = points.map(\.longitude).min(), let maxLon = points.map(\.longitude).max() else { return .automatic }
        let center = CLLocationCoordinate2D(latitude: (minLat + maxLat) / 2, longitude: (minLon + maxLon) / 2)
        let minSpan = 0.006
        let lonScale = max(cos(center.latitude * .pi / 180), 0.2)
        let span = MKCoordinateSpan(latitudeDelta: max((maxLat - minLat) * 1.45, minSpan),
                                    longitudeDelta: max((maxLon - minLon) * 1.45, minSpan / lonScale))
        return .region(MKCoordinateRegion(center: center, span: span))
    }
}

extension Position {
    var coordinate: CLLocationCoordinate2D { .init(latitude: latitude, longitude: longitude) }
}

/// The route's colour scale. Night: edge-strong → ion → lightbar. Daylight swaps the near-white
/// lightbar end for the deep ion, which reads on a light map (as the website does).
enum RouteHeat {
    static func color(_ t: Double, light: Bool) -> Color {
        let stops: [(Double, Double, Double)] = light
            ? [(0.50, 0.53, 0.56), (0.30, 0.79, 1.0), (0.0, 0.42, 0.61)]
            : [(0.40, 0.44, 0.48), (0.30, 0.79, 1.0), (0.91, 0.97, 1.0)]
        let x = max(0, min(1, t))
        let (a, b, u) = x < 0.5 ? (stops[0], stops[1], x / 0.5) : (stops[1], stops[2], (x - 0.5) / 0.5)
        return Color(red: a.0 + (b.0 - a.0) * u, green: a.1 + (b.1 - a.1) * u, blue: a.2 + (b.2 - a.2) * u)
    }
}

/// The route's colour scale under the map: low and high values either side of the gradient.
struct HeatLegend: View {
    let low: String
    let high: String
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let light = scheme == .light
        HStack(spacing: TL.Space.s2) {
            Text(low)
            LinearGradient(colors: [RouteHeat.color(0, light: light), RouteHeat.color(0.5, light: light), RouteHeat.color(1, light: light)],
                           startPoint: .leading, endPoint: .trailing)
                .frame(height: 3)
            Text(high)
        }
        .font(TL.Typeface.mono(10))
        .foregroundStyle(TL.Palette.inkMuted)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Colour scale from \(low) to \(high)")
    }
}

/// A marker: chamfered squares for a route's ends, a glowing dot (or heading arrow) for the car,
/// a green dot where it charged.
private struct MarkView: View {
    let mark: MapMark

    var body: some View {
        switch mark.kind {
        case .start: square(TL.Palette.charge)
        case .end: square(TL.Palette.ink)
        case .charge: dot(TL.Palette.charge)
        case .car:
            if let heading = mark.heading {
                Image(systemName: "location.north.fill")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(TL.Palette.onIon)
                    .rotationEffect(.degrees(heading))
                    .frame(width: 26, height: 26)
                    .background(Circle().fill(TL.Palette.ion))
                    .overlay(Circle().stroke(TL.Palette.surface1, lineWidth: 2))
                    .tlGlow(radius: 8)
            } else {
                dot(TL.Palette.ion)
            }
        }
    }

    private func square(_ color: Color) -> some View {
        ChamferedRectangle(cut: 3)
            .fill(color)
            .frame(width: 12, height: 12)
            .padding(3)
            .background(ChamferedRectangle(cut: 4).fill(TL.Palette.surface1))
            .shadow(color: color.opacity(0.6), radius: 6)
    }

    private func dot(_ color: Color) -> some View {
        Circle()
            .fill(color)
            .frame(width: 13, height: 13)
            .padding(3)
            .background(Circle().fill(TL.Palette.surface1))
            .shadow(color: color.opacity(0.7), radius: 8)
    }
}
