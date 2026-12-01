import Foundation
import Security

/// Earlier builds linked Tesla accounts on the phone and kept their sign-ins and the developer
/// app's secret in the Keychain, with the account list in UserDefaults. The app no longer holds
/// any Tesla credentials (the server does), so those go, once. The on-phone history database,
/// if any, is left alone.
///
/// It also clears a sign-in left behind by a deleted copy of the app: iOS keeps Keychain items when
/// an app is deleted (UserDefaults go), so without this a reinstall would open straight into the
/// previous account. Runs before the Supabase client is made.
enum LegacyCleanup {
    private static let doneKey = "app.legacyCleanup.v1"
    /// Present once this install has started; missing on a fresh install (or after a delete).
    private static let installKey = "app.installed.v1"

    static func run() {
        let defaults = UserDefaults.standard
        if !defaults.bool(forKey: installKey) {
            // Supabase's sessions (the signed-in one, PKCE verifiers, the password-reset client's).
            let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "supabase.gotrue.swift"]
            SecItemDelete(query as CFDictionary)
            defaults.set(true, forKey: installKey)
        }
        guard !defaults.bool(forKey: doneKey) else { return }
        for service in ["com.teslalink.fleet-token", "com.teslalink.developer-app"] {
            let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
            SecItemDelete(query as CFDictionary)
        }
        defaults.removeObject(forKey: "app.accounts.v1")
        defaults.set(true, forKey: doneKey)
    }
}
