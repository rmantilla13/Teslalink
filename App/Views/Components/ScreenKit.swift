import SwiftUI
import TeslaLinkCore

// Small pieces the screens share, ported from the website (web/src/ui/format.ts and
// web/src/ui/components.tsx) into the app's own design system.

/// The website's glance formats: "Updated 3 min ago", "in 12 min", "Today", "NE".
enum Glance {
    /// "Updated just now", "Updated 3 min ago", "Updated 2 h ago", "Updated yesterday".
    static func updatedAgo(_ t: Date?, now: Date = .now) -> String {
        guard let t else { return "Not updated yet" }
        let s = max(0, Int(now.timeIntervalSince(t).rounded()))
        if s < 45 { return "Updated just now" }
        let m = Int((Double(s) / 60).rounded())
        if m < 60 { return "Updated \(m) min ago" }
        let h = Int((Double(m) / 60).rounded())
        if h < 24 { return "Updated \(h) h ago" }
        return "Updated \(dayWords(t, now: now))"
    }

    /// How long until `t`, rounded for a glance: "now", "in 12 min", "in 2 h".
    static func inAbout(_ t: Date, now: Date = .now) -> String {
        let s = Int(t.timeIntervalSince(now).rounded())
        if s <= 30 { return "now" }
        let m = Int((Double(s) / 60).rounded())
        if m < 60 { return "in \(max(1, m)) min" }
        return "in \(Int((Double(m) / 60).rounded())) h"
    }

    /// "Today", "Yesterday", "Mon" within the week (unless `long`), else "Saturday, Nov 7", with the
    /// year when it isn't this year. For section headers.
    static func dayLabel(_ t: Date, now: Date = .now, long: Bool = false) -> String {
        let cal = Calendar.current
        let diff = cal.dateComponents([.day], from: cal.startOfDay(for: t), to: cal.startOfDay(for: now)).day ?? 0
        if diff == 0 { return "Today" }
        if diff == 1 { return "Yesterday" }
        if !long, diff > 1, diff < 7 { return t.formatted(.dateTime.weekday(.abbreviated)) }
        let sameYear = cal.component(.year, from: t) == cal.component(.year, from: now)
        return sameYear
            ? t.formatted(.dateTime.weekday(.wide).month(.abbreviated).day())
            : t.formatted(.dateTime.weekday(.wide).month(.abbreviated).day().year())
    }

    /// `dayLabel` inside a sentence: "today", "yesterday", "Saturday, Nov 7".
    static func dayWords(_ t: Date, now: Date = .now) -> String {
        let day = dayLabel(t, now: now, long: true)
        return day == "Today" || day == "Yesterday" ? day.lowercased() : day
    }

    /// "14:02" or "2:02 PM", as the phone is set.
    static func clock(_ t: Date) -> String { t.formatted(date: .omitted, time: .shortened) }

    /// "Mon, Nov 3 · 14:02 – 14:40", for a drive's or a charge's header.
    static func span(_ start: Date, _ end: Date?) -> String {
        let day = start.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
        return "\(day) · \(clock(start))" + (end.map { " – \(clock($0))" } ?? "")
    }

    /// A heading in degrees as a compass point.
    static func compass(_ degrees: Double) -> String {
        let points = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
        let d = (degrees.truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(dividingBy: 360)
        return points[Int((d / 45).rounded()) % 8]
    }

    /// Missing data is an en dash, never a guess.
    static func word(_ value: Bool?, _ yes: String, _ no: String) -> String {
        value.map { $0 ? yes : no } ?? "–"
    }
}

extension Fmt {
    /// "21°", for tight readouts.
    func degrees(_ c: Double?) -> String { c.map { "\(Int(celsius($0).rounded()))°" } ?? "–" }
    var elevationUnit: String { units == .metric ? "m" : "ft" }
    /// "+12.3 kWh" for energy added, "–" when unknown.
    func added(_ kwh: Double?) -> String { kwh.map { "+" + energy($0) } ?? "–" }
    /// A charge's cost in its place's currency (the place's prices set it), else the phone's.
    func cost(_ value: Double?, currency: String?) -> String {
        if let currency { return money(value, currency: currency) }
        return money(value)
    }
}

/// One reading whose value is words or carries its own unit ("In the car", "230 V · 16 A"): the
/// same look as `Metric`, without splitting off the last word as a unit.
struct Readout: View {
    let label: String
    let value: String
    var tone: Color = TL.Palette.ink
    /// Plex Mono, for version numbers.
    var mono = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).tlLabel()
            Text(value)
                .font(mono ? TL.Typeface.mono(15) : TL.Typeface.display(22, .medium))
                .monospacedDigit()
                .foregroundStyle(tone)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .frame(minHeight: 28, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Readouts in equal columns (the website's `.readouts`); `ruled` puts a hairline above them.
struct ReadoutGrid<Content: View>: View {
    var columns = 2
    var ruled = false
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: TL.Space.s3) {
            if ruled { Rectangle().fill(TL.Palette.edge).frame(height: 1) }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: TL.Space.s3, alignment: .topLeading), count: max(1, columns)),
                      alignment: .leading, spacing: TL.Space.s3) {
                content
            }
        }
    }
}

/// Period totals in a grid: two across on a phone, four when there's room, never three (the
/// four tiles would leave one alone on a row, as beside the open Duo's side rail).
struct TileGrid<Content: View>: View {
    @ViewBuilder var content: Content
    @State private var width: CGFloat = 0

    var body: some View {
        let four = width >= 4 * 150 + 3 * TL.Space.s3
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: TL.Space.s3, alignment: .top), count: four ? 4 : 2),
                  spacing: TL.Space.s3) {
            content
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }
}

/// A period total with a note under it ("Needs a few charges"): `StatTile` with the website's note.
struct NoteTile: View {
    let title: String
    let value: String
    var tone: Color = TL.Palette.ink
    var note: String?

    var body: some View {
        VStack(alignment: .leading, spacing: TL.Space.s2) {
            Text(title).tlLabel()
            Metric.withUnit(value)
                .font(TL.Typeface.readout)
                .monospacedDigit()
                .foregroundStyle(tone)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
            if let note {
                Text(note).font(TL.Typeface.sans(12, .medium)).foregroundStyle(TL.Palette.inkMuted).lineLimit(2)
            }
        }
        .padding(.horizontal, TL.Space.s4)
        .padding(.top, TL.Space.s3)
        .padding(.bottom, TL.Space.s4)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .tlSurface()
        .accessibilityElement(children: .combine)
    }
}

/// Nothing to show yet, and why (the website's `Empty`).
struct EmptyNote: View {
    let symbol: String
    let title: String
    var text: String?

    var body: some View {
        VStack(spacing: TL.Space.s2) {
            Image(systemName: symbol).font(.system(size: 26, weight: .semibold)).foregroundStyle(TL.Palette.steelDeep)
                .accessibilityHidden(true)
            Text(title).font(TL.Typeface.bodyStrong).foregroundStyle(TL.Palette.ink)
            if let text {
                Text(text).font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, TL.Space.s6)
        .padding(.horizontal, TL.Space.s4)
        .accessibilityElement(children: .combine)
    }
}

/// A caption across the screen, for the quieter lines ("A drive is in progress...").
struct ScreenCaption: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(TL.Typeface.caption).foregroundStyle(TL.Palette.inkMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// A text link in a panel header ("Details", "See all").
struct PanelLinkLabel: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(TL.Typeface.sans(14, .semibold)).foregroundStyle(TL.Palette.ion)
            .frame(minHeight: 28)
            .contentShape(Rectangle())
    }
}

/// A day's heading over its rows: "Today" and the day's total.
struct DayHeader: View {
    let title: String
    let total: String

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).tlLabel().foregroundStyle(TL.Palette.ink)
            Spacer()
            Text(total).font(TL.Typeface.mono(12)).foregroundStyle(TL.Palette.inkMuted)
        }
        .padding(.top, 6)
        .padding(.horizontal, 2)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}
