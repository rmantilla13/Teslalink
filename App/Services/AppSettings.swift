import Foundation
import SwiftUI

enum UnitSystem: String, Codable, CaseIterable, Identifiable {
    case metric, imperial
    var id: String { rawValue }
    var label: String { self == .metric ? "Metric (km, °C)" : "Imperial (mi, °F)" }

    /// The phone's own choice: miles in the US, the UK, Liberia and Myanmar, like the website.
    static var phoneDefault: UnitSystem {
        switch Locale.current.measurementSystem {
        case .us, .uk: .imperial
        default: .metric
        }
    }
}

/// Night, Daylight or whatever the phone uses (the website's three themes).
enum ThemePreference: String, Codable, CaseIterable, Identifiable {
    case system, night, daylight
    var id: String { rawValue }

    var label: String {
        switch self {
        case .system: "Same as the phone"
        case .night: "Night"
        case .daylight: "Daylight"
        }
    }

    /// For `.preferredColorScheme`: nil follows the phone.
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .night: .dark
        case .daylight: .light
        }
    }
}

/// What this phone remembers between launches. Display choices only: what the server logs, and
/// how, is set on the website.
struct AppSettings: Codable, Equatable {
    var units: UnitSystem = .phoneDefault
    var theme: ThemePreference = .system
    /// The car on screen. nil picks the first one.
    var selectedVIN: String?
    /// The simulated car and its generated history, kept on the phone and never sent anywhere.
    var demoMode: Bool?

    static let key = "app.settings.v1"

    init() {}

    /// Every field is optional on the way in: settings saved by earlier builds (which also held
    /// Tesla and logging options) keep their units and car instead of starting over.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        units = (try? c.decodeIfPresent(UnitSystem.self, forKey: .units)) ?? .phoneDefault
        theme = (try? c.decodeIfPresent(ThemePreference.self, forKey: .theme)) ?? .system
        selectedVIN = try? c.decodeIfPresent(String.self, forKey: .selectedVIN)
        demoMode = try? c.decodeIfPresent(Bool.self, forKey: .demoMode)
    }

    static func load() -> AppSettings {
        guard let data = UserDefaults.standard.data(forKey: key),
              let s = try? JSONDecoder().decode(AppSettings.self, from: data) else { return AppSettings() }
        return s
    }

    /// The demo flag as saved before this launch. A `-TLDemo` launch shows the demo for that run only.
    static let storedDemoMode: Bool? = load().demoMode

    func save() {
        var stored = self
        if DebugLaunch.demo { stored.demoMode = Self.storedDemoMode }
        if let data = try? JSONEncoder().encode(stored) { UserDefaults.standard.set(data, forKey: Self.key) }
    }
}
