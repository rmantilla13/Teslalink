// The server's side of Tesla: the developer app's settings, each account's tokens (encrypted, with
// a database lock so overlapping cron runs never spend the same single-use refresh token), and
// counting billed requests.

import type { SupabaseClient } from "@supabase/supabase-js";
import { claimsFromJWT, type FleetRegion } from "../../src/core/fleet/accounts.js";
import { refreshTokens, tokenExpired, type AccessTokenProvider, type FleetAppConfig, type OAuthToken } from "../../src/core/fleet/auth.js";
import { FleetClient } from "../../src/core/fleet/client.js";
import { open, seal } from "./crypto.js";
import type { PartnerApp } from "./partner.js";
import { setting } from "./supabase.js";

/** The site's public origin, e.g. https://teslalink.example (no trailing slash). */
export function publicOrigin(req?: Request): string {
  const configured = process.env.PUBLIC_ORIGIN?.replace(/\/$/, "");
  if (configured) return configured;
  if (req) return new URL(req.url).origin;
  return setting("PUBLIC_ORIGIN");
}

export function teslaApp(region: FleetRegion, req?: Request): FleetAppConfig {
  return {
    clientID: setting("TESLA_CLIENT_ID"),
    clientSecret: setting("TESLA_CLIENT_SECRET"),
    redirectURI: `${publicOrigin(req)}/api/tesla/callback`,
    region,
  };
}

/** The developer app's credentials for partner (machine-to-machine) calls. */
export function partnerApp(): PartnerApp {
  return { clientID: setting("TESLA_CLIENT_ID"), clientSecret: setting("TESLA_CLIENT_SECRET") };
}

interface TokenRow { account_id: string; access_token: string; refresh_token: string; expires_at: string; refresh_lock_until: string | null }

export async function saveTokens(db: SupabaseClient, accountId: string, userId: string, t: OAuthToken) {
  const { error } = await db.from("tesla_tokens").upsert({
    account_id: accountId, user_id: userId, access_token: await seal(t.accessToken), refresh_token: await seal(t.refreshToken),
    expires_at: new Date(t.expiresAt).toISOString(), refresh_lock_until: null, updated_at: new Date().toISOString(),
  }, { onConflict: "account_id" });
  if (error) throw new Error(error.message);
}

async function loadTokens(db: SupabaseClient, accountId: string): Promise<(OAuthToken & { lockedUntil: number | null }) | null> {
  const { data, error } = await db.from("tesla_tokens").select("*").eq("account_id", accountId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const r = data as TokenRow;
  return {
    accessToken: await open(r.access_token), refreshToken: await open(r.refresh_token), expiresAt: Date.parse(r.expires_at),
    lockedUntil: r.refresh_lock_until ? Date.parse(r.refresh_lock_until) : null,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An account's access token, refreshed under a database lock. */
export class AccountTokens implements AccessTokenProvider {
  private refreshing: Promise<string> | null = null;

  constructor(private readonly db: SupabaseClient, private readonly accountId: string, private readonly userId: string, private readonly config: FleetAppConfig) {}

  async validAccessToken(): Promise<string> {
    const t = await loadTokens(this.db, this.accountId);
    if (!t) throw Object.assign(new Error("This Tesla account isn't signed in."), { code: "token_expired" });
    if (!tokenExpired(t)) return t.accessToken;
    return this.refresh(t.accessToken);
  }

  async forceRefresh(): Promise<string> {
    const t = await loadTokens(this.db, this.accountId);
    return this.refresh(t?.accessToken ?? null);
  }

  /** `stale` is the access token the caller found wanting; if someone else already replaced it,
   *  use theirs instead of refreshing again. */
  private refresh(stale: string | null): Promise<string> {
    this.refreshing ??= this.refreshLocked(stale).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async refreshLocked(stale: string | null): Promise<string> {
    const now = new Date();
    const { data: locked, error } = await this.db.from("tesla_tokens")
      .update({ refresh_lock_until: new Date(now.getTime() + 30_000).toISOString() })
      .eq("account_id", this.accountId)
      .or(`refresh_lock_until.is.null,refresh_lock_until.lt.${now.toISOString()}`)
      .select("account_id");
    if (error) throw new Error(error.message);

    if (!locked?.length) {
      // Another run is refreshing this account: wait for its new token.
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        const t = await loadTokens(this.db, this.accountId);
        if (t && t.accessToken !== stale && !tokenExpired(t)) return t.accessToken;
      }
      throw new Error("Timed out waiting for another refresh of this Tesla account.");
    }

    try {
      const current = await loadTokens(this.db, this.accountId);
      if (!current) throw Object.assign(new Error("This Tesla account isn't signed in."), { code: "token_expired" });
      if (current.accessToken !== stale && !tokenExpired(current)) return current.accessToken; // refreshed just before us
      const next = await refreshTokens({ config: this.config, refreshToken: current.refreshToken });
      await saveTokens(this.db, this.accountId, this.userId, next); // saved (and unlocked) before it's used
      return next.accessToken;
    } catch (e) {
      await this.db.from("tesla_tokens").update({ refresh_lock_until: null }).eq("account_id", this.accountId);
      throw e;
    }
  }
}

/** What the account let TeslaLink do (its access token's scopes), e.g. vehicle_cmds for control.
 *  Read from the stored token, which may have expired: the claim is still there. */
export async function grantedScopes(db: SupabaseClient, accountId: string): Promise<string[] | null> {
  const t = await loadTokens(db, accountId);
  return t ? claimsFromJWT(t.accessToken)?.scopes ?? null : null;
}

/** A Fleet API client for one of a person's linked accounts, its requests counted against a car. */
export function accountClient(db: SupabaseClient, account: { id: string; user_id: string; region: FleetRegion }, usage: { counter: UsageCounter; vehicleId: number } | null, req?: Request): FleetClient {
  return new FleetClient({
    region: account.region, tokens: new AccountTokens(db, account.id, account.user_id, teslaApp(account.region, req)),
    onRequest: usage ? (i) => usage.counter.add(usage.vehicleId, account.user_id, i.status) : undefined,
  });
}

/** Counts billed Fleet API requests per vehicle and day, flushed to api_usage. The poller flushes
 *  a car's count while it still holds the car's lease, so no other run writes that row at the same
 *  time and reading, adding and writing back can't lose a count. */
export class UsageCounter {
  private counts = new Map<number, { userId: string; data: number }>();

  add(vehicleId: number, userId: string, status: number) {
    if (status >= 500) return; // Tesla doesn't bill 5xx answers
    const c = this.counts.get(vehicleId) ?? { userId, data: 0 };
    c.data++;
    this.counts.set(vehicleId, c);
  }

  /** Writes one car's count (or every car's) and forgets it. */
  async flush(db: SupabaseClient, vehicleId?: number) {
    const day = new Date().toISOString().slice(0, 10);
    for (const [id, c] of [...this.counts]) {
      if (vehicleId != null && id !== vehicleId) continue;
      this.counts.delete(id);
      if (c.data === 0) continue;
      const { data, error } = await db.from("api_usage").select("data_requests").eq("vehicle_id", id).eq("day", day).maybeSingle();
      if (error) throw new Error(error.message);
      const prior = (data as { data_requests: number } | null)?.data_requests ?? 0;
      const { error: saveError } = await db.from("api_usage").upsert({ user_id: c.userId, vehicle_id: id, day, data_requests: prior + c.data }, { onConflict: "vehicle_id,day" });
      if (saveError) throw new Error(saveError.message);
    }
  }
}

/** Tesla's published rates (developer.tesla.com, checked 2026-11-29). */
export const PRICE_PER_DATA_REQUEST = 1 / 500;
export const PRICE_PER_WAKE = 1 / 50;
/** Signed commands, the handshakes before them included (Tesla: 1,000 commands per $1). */
export const PRICE_PER_COMMAND = 1 / 1000;
