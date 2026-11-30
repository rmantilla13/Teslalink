// Port of API/FleetAuth.swift: OAuth 2 (authorization code + PKCE) against Tesla's auth servers,
// with refresh. On the web the code exchange runs on the server, with the client secret.
//
// Tesla refresh tokens are single-use. A refresh hands the new tokens to the store and waits for
// it to finish saving before anyone uses the new access token, so a crash in between can't lose
// the only valid refresh token.

import type { Millis } from "../models.js";
import { combinedClaims, FLEET_API_BASE, type FleetRegion, type TokenClaims } from "./accounts.js";
import type { TokenResponse } from "./models.js";

export const AUTHORIZE_URL = "https://auth.tesla.com/oauth2/v3/authorize";
export const TOKEN_URL = "https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token";
export const DEFAULT_SCOPES = ["openid", "offline_access", "vehicle_device_data", "vehicle_location"];

export interface OAuthToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: Millis;
}

export const tokenExpired = (t: OAuthToken, now: Millis = Date.now(), leewayS = 300) => t.expiresAt - now < leewayS * 1000;

/** The app registration from developer.tesla.com. */
export interface FleetAppConfig {
  clientID: string;
  /** Required for third-party code exchange. Server-side only. */
  clientSecret?: string | null;
  redirectURI: string;
  region: FleetRegion;
  scopes?: string[];
}

export type AuthErrorCode = "not_signed_in" | "state_mismatch" | "missing_code" | "token_expired" | "token_endpoint";

export class AuthError extends Error {
  constructor(readonly code: AuthErrorCode, message: string, readonly status: number | null = null, readonly body: string | null = null) {
    super(message);
    this.name = "AuthError";
  }
}

// MARK: PKCE

export interface PKCE { verifier: string; challenge: string; state: string }

export function base64URL(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const randomURLSafe = (n: number) => base64URL(crypto.getRandomValues(new Uint8Array(n)));

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return base64URL(await sha256(new TextEncoder().encode(verifier)));
}

export async function generatePKCE(): Promise<PKCE> {
  const verifier = randomURLSafe(48);
  return { verifier, challenge: await pkceChallenge(verifier), state: randomURLSafe(16) };
}

// MARK: Sign-in

export function authorizationURL(config: FleetAppConfig, pkce: PKCE): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: config.clientID,
    redirect_uri: config.redirectURI,
    scope: (config.scopes ?? DEFAULT_SCOPES).join(" "),
    state: pkce.state,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    prompt_missing_scopes: "true",
  });
  return `${AUTHORIZE_URL}?${q.toString()}`;
}

/** The code from the redirect back from Tesla, after checking it answers our own request. */
export function codeFromCallback(callbackURL: string, expectedState: string): string {
  const q = new URL(callbackURL).searchParams;
  if (q.get("state") !== expectedState) throw new AuthError("state_mismatch", "This sign-in didn't come from TeslaLink's request.");
  const code = q.get("code");
  if (!code) throw new AuthError("missing_code", q.get("error_description") ?? q.get("error") ?? "Tesla didn't return a sign-in code.");
  return code;
}

export interface SignInResult { token: OAuthToken; idToken: string | null; claims: TokenClaims | null }

type Fetch = typeof fetch;

async function requestToken(form: Record<string, string>, previousRefresh: string | null, now: Millis, fetchFn: Fetch): Promise<{ token: OAuthToken; idToken: string | null }> {
  const body = new URLSearchParams(Object.entries(form).sort(([a], [b]) => a.localeCompare(b)));
  // Bounded, so a stalled token server can't hold a poll or a car command past its function's limit.
  const res = await fetchFn(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  if (!res.ok) {
    // A rejected refresh token (used, revoked, expired) means signing in again.
    const code: AuthErrorCode = previousRefresh && (res.status === 400 || res.status === 401) ? "token_expired" : "token_endpoint";
    throw new AuthError(code, code === "token_expired" ? "Tesla needs you to sign in again." : `Tesla's token endpoint answered ${res.status}.`, res.status, text.slice(0, 500));
  }
  const r = JSON.parse(text) as TokenResponse;
  const refresh = r.refresh_token ?? previousRefresh;
  if (!refresh) throw new AuthError("token_endpoint", "Tesla's answer had no refresh token.", res.status, text.slice(0, 500));
  return { token: { accessToken: r.access_token, refreshToken: refresh, expiresAt: now + r.expires_in * 1000 }, idToken: r.id_token ?? null };
}

/** Exchanges the authorization code for tokens (server-side: needs the client secret). */
export async function exchangeCode(opts: { config: FleetAppConfig; code: string; verifier: string; now?: Millis; fetch?: Fetch }): Promise<SignInResult> {
  const { config } = opts;
  const form: Record<string, string> = {
    grant_type: "authorization_code", client_id: config.clientID, code: opts.code, code_verifier: opts.verifier,
    redirect_uri: config.redirectURI, audience: FLEET_API_BASE[config.region],
  };
  if (config.clientSecret) form.client_secret = config.clientSecret;
  const { token, idToken } = await requestToken(form, null, opts.now ?? Date.now(), opts.fetch ?? fetch);
  return { token, idToken, claims: combinedClaims(token.accessToken, idToken) };
}

/** Uses a refresh token once. The caller must save the result before using it (see FleetAuth). */
export async function refreshTokens(opts: { config: FleetAppConfig; refreshToken: string; now?: Millis; fetch?: Fetch }): Promise<OAuthToken> {
  const form = { grant_type: "refresh_token", client_id: opts.config.clientID, refresh_token: opts.refreshToken };
  return (await requestToken(form, opts.refreshToken, opts.now ?? Date.now(), opts.fetch ?? fetch)).token;
}

// MARK: Tokens in use

/** Where an account's tokens live: the database on the server, memory in tests. */
export interface TokenStore {
  load(): Promise<OAuthToken | null>;
  save(token: OAuthToken | null): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  constructor(private token: OAuthToken | null = null) {}
  async load() { return this.token; }
  async save(t: OAuthToken | null) { this.token = t; }
}

/** Supplies a valid access token, refreshing when needed. */
export interface AccessTokenProvider {
  validAccessToken(): Promise<string>;
  forceRefresh(): Promise<string>;
}

export class FleetAuth implements AccessTokenProvider {
  private refreshing: Promise<OAuthToken> | null = null;

  constructor(readonly config: FleetAppConfig, private readonly store: TokenStore, private readonly fetchFn: Fetch = fetch, private readonly clock: () => Millis = Date.now) {}

  async validAccessToken(): Promise<string> {
    const t = await this.store.load();
    if (!t) throw new AuthError("not_signed_in", "This Tesla account isn't signed in.");
    if (!tokenExpired(t, this.clock())) return t.accessToken;
    return (await this.refresh()).accessToken;
  }

  async forceRefresh(): Promise<string> {
    return (await this.refresh()).accessToken;
  }

  /** Coalesces concurrent refreshes in this process; the server's store adds a database lock for
   *  refreshes in different processes. */
  private refresh(): Promise<OAuthToken> {
    this.refreshing ??= (async () => {
      try {
        const t = await this.store.load();
        if (!t) throw new AuthError("not_signed_in", "This Tesla account isn't signed in.");
        try {
          const next = await refreshTokens({ config: this.config, refreshToken: t.refreshToken, now: this.clock(), fetch: this.fetchFn });
          await this.store.save(next); // saved before anyone uses it
          return next;
        } catch (e) {
          if (e instanceof AuthError && e.code === "token_expired") await this.store.save(null);
          throw e;
        }
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }
}
