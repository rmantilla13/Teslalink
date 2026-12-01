import Foundation

/// Where TeslaLink's server lives, from Config/App.xcconfig through Info.plist. All public values:
/// the website ships the same ones in its code.
struct ServerConfig: Sendable, Equatable {
    /// The Supabase project (sign-in, the logged tables, live updates).
    let supabaseURL: URL
    /// Supabase's publishable key. Row-level security, not this key, keeps people to their own rows.
    let publishableKey: String
    /// The website, whose functions (web/api) the app calls: https://teslalink.vercel.app
    let origin: URL
    /// Where sign-in links come back to the app: teslalink://auth/callback
    let redirectURL: URL

    /// The website's Settings, where Tesla accounts are linked and logging is set up.
    var websiteSettingsURL: URL { origin.appending(path: "settings") }

    /// nil when a value is missing or malformed (a build without Config/App.xcconfig).
    static func fromBundle(_ bundle: Bundle = .main) -> ServerConfig? {
        func value(_ key: String) -> String? {
            guard let raw = bundle.object(forInfoDictionaryKey: key) as? String else { return nil }
            let s = raw.trimmingCharacters(in: .whitespaces)
            return s.isEmpty || s.hasPrefix("$(") ? nil : s
        }
        func web(_ key: String) -> URL? {
            guard let s = value(key), let url = URL(string: s), url.scheme == "https",
                  let host = url.host(percentEncoded: false), !host.isEmpty else { return nil }
            return url
        }
        guard let supabase = web("SupabaseURL"), let key = value("SupabasePublishableKey"), let origin = web("ServerOrigin"),
              let redirectText = value("AuthRedirectURI"), let redirect = URL(string: redirectText), redirect.scheme != nil
        else { return nil }
        return ServerConfig(supabaseURL: supabase, publishableKey: key, origin: origin, redirectURL: redirect)
    }
}
