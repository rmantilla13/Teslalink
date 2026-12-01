import Foundation

/// Timestamps as TeslaLink's server (Supabase / PostgREST) writes them.
///
/// Row columns are Postgres `timestamptz`, which PostgREST sends as ISO-8601 text with 0 to 6
/// fractional digits and an offset: `2026-11-30T17:51:11.587879+00:00`, `2026-11-30T21:10:11.317+00:00`,
/// `2026-11-30T22:00:00+00:00`. JSON written by the TypeScript logger (`vehicles.latest_snapshot`,
/// `vehicles.latest_place`) uses epoch milliseconds instead.
///
/// Hand-rolled rather than `ISO8601DateFormatter`, which treats fractional digits differently on
/// Linux and Apple platforms and isn't `Sendable`.
public enum ServerDate {
    /// Parses ISO-8601 / Postgres timestamps: `T`, `t` or a space between date and time; seconds
    /// and any number of fractional digits optional; `Z`, `±HH:MM`, `±HHMM`, `±HH` or no offset
    /// (read as UTC). A bare date is midnight UTC. Returns nil for anything else.
    public static func parse(_ text: String) -> Date? {
        let b = Array(text.utf8)
        var start = 0, end = b.count
        while start < end, b[start] == 0x20 { start += 1 }
        while end > start, b[end - 1] == 0x20 { end -= 1 }
        var i = start

        func digits(_ n: Int) -> Int? {
            guard i + n <= end else { return nil }
            var v = 0
            for k in 0..<n {
                let c = b[i + k]
                guard c >= 0x30, c <= 0x39 else { return nil }
                v = v * 10 + Int(c - 0x30)
            }
            i += n
            return v
        }
        func take(_ c: UInt8) -> Bool {
            guard i < end, b[i] == c else { return false }
            i += 1
            return true
        }

        guard let year = digits(4), take(0x2D), let month = digits(2), take(0x2D), let day = digits(2),
              (1...12).contains(month), day >= 1, day <= daysInMonth(year: year, month: month) else { return nil }

        var hour = 0, minute = 0, second = 0, fraction = 0.0, offsetSeconds = 0
        if i < end {
            guard b[i] == 0x54 || b[i] == 0x74 || b[i] == 0x20 else { return nil } // T, t, space
            i += 1
            guard let h = digits(2), take(0x3A), let m = digits(2) else { return nil }
            hour = h; minute = m
            if take(0x3A) {
                guard let s = digits(2) else { return nil }
                second = s
                if i < end, b[i] == 0x2E || b[i] == 0x2C { // . or ,
                    i += 1
                    var value = 0, count = 0
                    while i < end, b[i] >= 0x30, b[i] <= 0x39 {
                        // Beyond 15 digits a Double can't tell the difference anyway.
                        if count < 15 { value = value * 10 + Int(b[i] - 0x30); count += 1 }
                        i += 1
                    }
                    guard count > 0 else { return nil }
                    fraction = Double(value) / powersOfTen[count]
                }
            }
            guard hour <= 23 || (hour == 24 && minute == 0 && second == 0 && fraction == 0),
                  minute <= 59, second <= 60 else { return nil }

            if i < end {
                switch b[i] {
                case 0x5A, 0x7A: // Z, z
                    i += 1
                case 0x2B, 0x2D: // + or -
                    let sign = b[i] == 0x2D ? -1 : 1
                    i += 1
                    guard let oh = digits(2), oh <= 23 else { return nil }
                    var om = 0, os = 0
                    if take(0x3A) {
                        guard let m = digits(2) else { return nil }
                        om = m
                        if take(0x3A) { guard let s = digits(2) else { return nil }; os = s }
                    } else if i < end {
                        guard let m = digits(2) else { return nil }
                        om = m
                    }
                    guard om <= 59, os <= 59 else { return nil }
                    offsetSeconds = sign * (oh * 3600 + om * 60 + os)
                default:
                    return nil
                }
            }
        }
        guard i == end else { return nil }

        let days = daysFromCivil(year: year, month: month, day: day)
        let whole = days * 86_400 + hour * 3600 + minute * 60 + second - offsetSeconds
        return Date(timeIntervalSince1970: Double(whole) + fraction)
    }

    /// ISO-8601 in UTC the way JavaScript's `toISOString()` writes it (`2026-11-30T21:10:11.317Z`),
    /// with six fractional digits instead of three when the date has sub-millisecond precision, so
    /// a timestamp read from Postgres comes back unchanged. Postgres and PostgREST filters accept it.
    public static func string(from date: Date) -> String {
        let t = date.timeIntervalSince1970
        var seconds = t.rounded(.down)
        var micros = Int(((t - seconds) * 1_000_000).rounded())
        if micros >= 1_000_000 { seconds += 1; micros -= 1_000_000 }
        let whole = Int(seconds)
        let days = Int((Double(whole) / 86_400).rounded(.down))
        let rest = whole - days * 86_400
        let (y, m, d) = civilFromDays(days)
        let frac = micros % 1000 == 0 ? pad(micros / 1000, 3) : pad(micros, 6)
        return "\(pad(y, 4))-\(pad(m, 2))-\(pad(d, 2))T\(pad(rest / 3600, 2)):\(pad(rest % 3600 / 60, 2)):\(pad(rest % 60, 2)).\(frac)Z"
    }

    /// Epoch milliseconds (TypeScript's `Millis`) to a date.
    public static func fromMillis(_ ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }

    /// A date to whole epoch milliseconds, as the TypeScript side writes them.
    public static func millis(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1000).rounded()) }

    // MARK: Calendar arithmetic (proleptic Gregorian, H. Hinnant's algorithms)

    private static let powersOfTen: [Double] = (0...15).map { n in (0..<n).reduce(1.0) { a, _ in a * 10 } }

    private static func isLeap(_ y: Int) -> Bool { (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 }

    private static func daysInMonth(year: Int, month: Int) -> Int {
        switch month {
        case 2: isLeap(year) ? 29 : 28
        case 4, 6, 9, 11: 30
        default: 31
        }
    }

    static func daysFromCivil(year: Int, month: Int, day: Int) -> Int {
        let y = month <= 2 ? year - 1 : year
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let mp = (month + 9) % 12
        let doy = (153 * mp + 2) / 5 + day - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146_097 + doe - 719_468
    }

    static func civilFromDays(_ days: Int) -> (year: Int, month: Int, day: Int) {
        let z = days + 719_468
        let era = (z >= 0 ? z : z - 146_096) / 146_097
        let doe = z - era * 146_097
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        let mp = (5 * doy + 2) / 153
        let d = doy - (153 * mp + 2) / 5 + 1
        let m = mp < 10 ? mp + 3 : mp - 9
        return (yoe + era * 400 + (m <= 2 ? 1 : 0), m, d)
    }

    private static func pad(_ v: Int, _ width: Int) -> String {
        let s = String(v)
        return s.count >= width ? s : String(repeating: "0", count: width - s.count) + s
    }
}
