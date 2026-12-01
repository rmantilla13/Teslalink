import { describe, expect, it } from "vitest";
import { MIN_PASSWORD, passwordErrorMessage, readLinkError, signInErrorMessage } from "./authLink";

describe("email link errors", () => {
  it("reads an expired link from the fragment and clears it", () => {
    const r = readLinkError("https://teslalink.example/#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired");
    expect(r?.message).toMatch(/expired or was already used/);
    expect(r?.cleanURL).toBe("https://teslalink.example/");
  });

  it("reads a PKCE-style error from the query and keeps the rest", () => {
    const r = readLinkError("https://teslalink.example/settings?tesla=linked&error=server_error&error_code=unexpected_failure&error_description=Database+error");
    expect(r?.message).toBe("That link didn't work (Database error). Ask for a new one with “Forgot password”.");
    expect(r?.cleanURL).toBe("https://teslalink.example/settings?tesla=linked");
  });

  it("leaves a successful sign-in and ordinary addresses alone", () => {
    expect(readLinkError("https://teslalink.example/#access_token=abc&refresh_token=def&token_type=bearer&expires_in=3600")).toBeNull();
    expect(readLinkError("https://teslalink.example/drives?error=1")).toBeNull(); // not Supabase's shape
    expect(readLinkError("https://teslalink.example/")).toBeNull();
  });

  it("turns Supabase's sign-in errors into next steps", () => {
    expect(signInErrorMessage({ code: "email_address_not_authorized", status: 400, message: "Email address not authorized" })).toMatch(/project's team/);
    expect(signInErrorMessage({ code: "over_email_send_rate_limit", status: 429, message: "email rate limit exceeded" })).toMatch(/Wait a few minutes/);
    expect(signInErrorMessage({ status: 429, message: "Too many requests" })).toMatch(/Wait a few minutes/);
    expect(signInErrorMessage({ status: 500, message: "Something else" })).toBe("Something else");
  });

  it("explains password sign-in and password changes", () => {
    expect(signInErrorMessage({ code: "invalid_credentials", status: 400, message: "Invalid login credentials" })).toMatch(/don't match.*Forgot password/);
    expect(signInErrorMessage({ code: "email_not_confirmed", status: 400, message: "Email not confirmed" })).toMatch(/isn't confirmed/);
    expect(passwordErrorMessage({ code: "weak_password", status: 422, message: "Password is too weak" })).toMatch(new RegExp(`at least ${MIN_PASSWORD} characters`));
    expect(passwordErrorMessage({ code: "same_password", status: 422, message: "New password should be different" })).toMatch(/current password/);
    expect(passwordErrorMessage({ status: 500, message: "Something else" })).toBe("Something else");
  });
});
