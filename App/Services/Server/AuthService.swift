import Foundation
import Supabase

/// A message to show as it is: what went wrong and what to do.
struct UserFacingError: LocalizedError, Equatable, Sendable {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// Sign-in with an email and password (Supabase Auth), like the website. The SDK keeps the session
/// in the Keychain and refreshes it. "Forgot password" emails a link that opens the website, which
/// asks for the new password; the person then signs in here with it.
///
/// `handle(url:)` still trades an older email sign-in link (`teslalink://auth/callback?code=…`)
/// for a session, so a link sent by an earlier build keeps working.
struct AuthService: Sendable {
    let client: SupabaseClient
    let redirectURL: URL
    /// Where a "set a new password" link opens: the website, which asks for it.
    let passwordResetURL: URL
    /// Asks for "set a new password" links in the website's style (implicit flow): a PKCE link
    /// would carry a code only this iPhone could redeem, and the website opens it.
    let resetClient: SupabaseClient

    /// The stored session, possibly expired (the SDK refreshes it and reports `tokenRefreshed`,
    /// or `signedOut` when it can't).
    var currentSession: Session? { client.auth.currentSession }

    /// Sign-ins, sign-outs and refreshes, starting with the stored session.
    var stateChanges: AsyncStream<(event: AuthChangeEvent, session: Session?)> { client.auth.authStateChanges }

    /// A valid access token for the server's functions, refreshed if needed; nil when signed out.
    func accessToken() async -> String? {
        try? await client.auth.session.accessToken
    }

    /// Signs in with an email and password. The session change takes the app past the sign-in screen.
    @discardableResult
    func signIn(email: String, password: String) async throws(UserFacingError) -> Session {
        let address = try Self.checkedEmail(email)
        guard !password.isEmpty else { throw UserFacingError("Enter your password.") }
        do {
            return try await client.auth.signIn(email: address, password: password)
        } catch {
            throw UserFacingError(Self.message(for: error))
        }
    }

    /// Emails a link to set a new password (opened on the website). Returns the address.
    func sendPasswordLink(email: String) async throws(UserFacingError) -> String {
        let address = try Self.checkedEmail(email)
        do {
            try await resetClient.auth.resetPasswordForEmail(address, redirectTo: passwordResetURL)
        } catch {
            throw UserFacingError(Self.message(for: error))
        }
        return address
    }

    private static func checkedEmail(_ email: String) throws(UserFacingError) -> String {
        let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard address.wholeMatch(of: /\S+@\S+\.\S+/) != nil else {
            throw UserFacingError("Enter the email address you sign in with.")
        }
        return address
    }

    /// Whether `url` is the sign-in link coming back (teslalink://auth/callback).
    func isSignInLink(_ url: URL) -> Bool {
        url.scheme?.lowercased() == redirectURL.scheme?.lowercased()
            && url.host()?.lowercased() == redirectURL.host()?.lowercased()
            && url.path() == redirectURL.path()
    }

    /// Signs in with the link from the email. Throws what to tell the person when the link
    /// doesn't work (expired, already used, from an older request or another device).
    @discardableResult
    func handle(url: URL) async throws(UserFacingError) -> Session {
        if let problem = Self.linkError(in: url) { throw UserFacingError(problem) }
        do {
            return try await client.auth.session(from: url)
        } catch {
            throw UserFacingError(Self.message(for: error))
        }
    }

    /// Signs out of this iPhone only (the website stays signed in). The local session goes even
    /// when the server can't be reached.
    func signOut() async {
        try? await client.auth.signOut(scope: .local)
    }

    // MARK: Messages (web/src/data/authLink.ts)

    /// The error Supabase sent back in the link (query or fragment), in words that say what to do;
    /// nil when the link carries none.
    static func linkError(in url: URL) -> String? {
        // Form-encoded pairs ("+" is a space), from the query and then the fragment.
        var params: [String: String] = [:]
        let parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        for encoded in [parts?.percentEncodedQuery, parts?.percentEncodedFragment] {
            for pair in (encoded ?? "").split(separator: "&") {
                let kv = pair.split(separator: "=", maxSplits: 1).map {
                    String($0).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String($0)
                }
                if let key = kv.first { params[key] = kv.count > 1 ? kv[1] : "" }
            }
        }
        guard params["error"] != nil || params["error_code"] != nil || params["error_description"] != nil else { return nil }
        return linkErrorMessage(code: params["error_code"] ?? params["error"], description: params["error_description"])
    }

    static func linkErrorMessage(code: String?, description: String?) -> String {
        if code == "otp_expired" { return "That sign-in link has expired or was already used. Send yourself a new one." }
        if let description, !description.isEmpty {
            return "That sign-in link didn't work (\(description)). Send yourself a new one."
        }
        return "That sign-in link didn't work. Send yourself a new one."
    }

    /// Supabase Auth's errors in words that say what to do (`signInErrorMessage` on the website).
    static func message(for error: Error) -> String {
        switch error {
        case let AuthError.api(message, code, _, response):
            switch code.rawValue {
            case "invalid_credentials":
                return "That email and password don't match. Check them, or use “Forgot password” to set a new one."
            case "email_not_confirmed":
                return "This email isn't confirmed yet. Open the confirmation link you were sent, then sign in."
            case "user_banned":
                return "This account is turned off."
            case "email_address_not_authorized":
                return "Supabase's built-in email only sends to members of the project's team. Use that address, or set up custom SMTP in Supabase."
            case "over_email_send_rate_limit", "over_request_rate_limit":
                return "Too many attempts for now. Wait a few minutes and try again."
            case "signup_disabled", "otp_disabled":
                return "That email doesn't have an account, and new sign-ups are turned off."
            case "otp_expired", "flow_state_expired", "flow_state_not_found", "bad_code_verifier":
                return "That sign-in link has expired or was already used. Send yourself a new one."
            default:
                return response.statusCode == 429 ? "Too many attempts for now. Wait a few minutes and try again." : message
            }
        case AuthError.pkceGrantCodeExchange(_, _, let code):
            // No stored verifier: the link belongs to an earlier request, or was asked for on
            // another device or before the app was reinstalled.
            if code == "otp_expired" { return linkErrorMessage(code: code, description: nil) }
            return "That sign-in link doesn't match this iPhone's latest request. Use the newest link, on this iPhone, or send yourself a new one."
        case let error as URLError where error.code != .cancelled:
            return "Couldn't reach the server. Check the connection and try again."
        default:
            return "Signing in didn't work. Try again."
        }
    }
}
