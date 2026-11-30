// Polling one car, shared by the minute-by-minute cron (api/cron/poll.ts) and Refresh now
// (api/vehicles/refresh.ts): the lease that keeps two runs off the same car, the logger restored
// from its checkpoint, the account's state, request counting, and writing back what the car said.

import type { SupabaseClient } from "@supabase/supabase-js";
import { REGION_NAME, type FleetRegion } from "../../src/core/fleet/accounts.js";
import { FleetClient } from "../../src/core/fleet/client.js";
import { VehicleLogger } from "../../src/core/logger.js";
import { SLEEP_BLOCKER_LABEL, type LoggerSettings } from "../../src/core/stateMachine.js";
import { PgStore } from "./pgStore.js";
import { AccountTokens, teslaApp, UsageCounter } from "./tesla.js";
import { accountProblem } from "./vehicles.js";

/** Cadence for a logger that runs around the clock on a per-request bill. The iOS defaults (status
 *  every 2 minutes asleep, vehicle_data every 2 minutes while Sentry is on) would cost ~$40 a month
 *  each; these keep a typical car near $15–25 before Tesla's $10 credit. People can override any
 *  of them in user_settings.logger_settings. */
export const SERVER_DEFAULTS: Partial<LoggerSettings> = {
  drivingInterval: 15,
  chargingInterval: 60,
  onlineInterval: 120,
  blockedSleepInterval: 900,
  statusInterval: 300,
  asleepInterval: 900,
  retryInterval: 60,
};

/** Waits after a failure retrying won't fix soon. Tesla bills refused requests too (anything
 *  below 500), so a car whose account needs attention is asked again hourly, not every minute. */
const ACCOUNT_PROBLEM_WAIT_MS = 3_600_000;
const OTHER_FAILURE_WAIT_MS = 300_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DueVehicle { id: number; user_id: string; vin: string; account_id: string }
interface Account { id: string; user_id: string; region: FleetRegion; status: string }
type UserSettings = { user_id: string; time_zone: string; logger_settings: Partial<LoggerSettings> };

export interface PollResult { vin: string; state?: string; error?: string }

/** Takes the car's lease for `ms`, unless another run holds it. */
export async function lease(db: SupabaseClient, vehicleId: number, runId: string, now: number, ms: number): Promise<boolean> {
  const nowISO = new Date(now).toISOString();
  const { data } = await db.from("vehicles").update({ lease_until: new Date(now + ms).toISOString(), lease_owner: runId })
    .eq("id", vehicleId).or(`lease_until.is.null,lease_until.lt.${nowISO}`).select("id");
  return !!data?.length;
}

/** What polling a set of leased cars needs: their accounts, their owners' settings, and one token
 *  provider per account so a refresh happens once. */
export class PollRun {
  readonly usage = new UsageCounter();
  private readonly tokens = new Map<string, AccountTokens>();
  private readonly recovered = new Set<string>();

  private constructor(
    readonly db: SupabaseClient, readonly runId: string,
    private readonly accounts: Map<string, Account>, private readonly settings: Map<string, UserSettings>,
  ) {}

  static async load(db: SupabaseClient, runId: string, cars: DueVehicle[]): Promise<PollRun> {
    const accountIds = [...new Set(cars.map((v) => v.account_id))];
    const userIds = [...new Set(cars.map((v) => v.user_id))];
    const [{ data: accountRows }, { data: settingRows }] = await Promise.all([
      db.from("tesla_accounts").select("id,user_id,region,status").in("id", accountIds),
      db.from("user_settings").select("user_id,time_zone,logger_settings").in("user_id", userIds),
    ]);
    return new PollRun(db, runId,
      new Map(((accountRows ?? []) as Account[]).map((a) => [a.id, a])),
      new Map(((settingRows ?? []) as UserSettings[]).map((s) => [s.user_id, s])));
  }

  /** Polls one leased car and releases it. `deadline` set (the cron): poll again within the run
   *  while the next request comes due before it. `userAsked` (Refresh now): someone is looking, so
   *  read the car now; a sleeping car only gets a connection check and is never woken. */
  async poll(v: DueVehicle, opts: { deadline?: number; userAsked?: boolean }): Promise<PollResult> {
    const { db, runId } = this;
    const account = this.accounts.get(v.account_id);
    if (!account || account.status === "needs_reconnect") {
      await release(db, v.id, runId, { next_poll_at: new Date(Date.now() + ACCOUNT_PROBLEM_WAIT_MS).toISOString() });
      return { vin: v.vin, error: "account needs reconnecting" };
    }

    let logger: VehicleLogger | null = null;
    let failure: { code?: string; message: string } | null = null;
    try {
      let auth = this.tokens.get(account.id);
      if (!auth) { auth = new AccountTokens(db, account.id, account.user_id, teslaApp(account.region)); this.tokens.set(account.id, auth); }
      const client = new FleetClient({ region: account.region, tokens: auth, onRequest: (i) => this.usage.add(v.id, v.user_id, i.status) });
      const s = this.settings.get(v.user_id);
      logger = await VehicleLogger.open({ vin: v.vin, source: client, store: new PgStore(db, v.user_id), settings: { ...SERVER_DEFAULTS, ...s?.logger_settings }, timeZone: s?.time_zone });
      if (opts.userAsked) {
        await logger.userBecameActive(Date.now());
        await logger.poll(Date.now(), true);
        // A connection check that finds the car awake plans a full reading right away: take it.
        if (logger.nextPoll.request === "vehicleData" && logger.dueAt <= Date.now() + 1_000) await logger.poll(Date.now(), true);
      } else {
        // Poll now, then again within this run while the next request falls before the deadline.
        for (;;) {
          await logger.poll(Date.now());
          if (opts.deadline == null || logger.dueAt > opts.deadline - 2_000) break;
          await sleep(Math.max(0, logger.dueAt - Date.now()));
        }
      }
    } catch (e) {
      failure = { code: (e as { code?: string }).code, message: e instanceof Error ? e.message : String(e) };
      console.error(`poll ${v.vin.slice(-4)}:`, failure.message);
    }

    // The account's state follows what Tesla said: refused for a reason only the owner can fix, or
    // answering again after such a problem.
    const problem = accountProblem(failure?.code, REGION_NAME[account.region]);
    if (problem) {
      await db.from("tesla_accounts").update({ status: failure?.code === "token_expired" ? "needs_reconnect" : "problem", status_detail: problem, updated_at: new Date().toISOString() }).eq("id", account.id);
    } else if (!failure && account.status === "problem" && !this.recovered.has(account.id)) {
      this.recovered.add(account.id);
      await db.from("tesla_accounts").update({ status: "connected", status_detail: null, updated_at: new Date().toISOString() }).eq("id", account.id);
    }

    // Count this car's requests while its lease still keeps other runs off its usage row.
    try { await this.usage.flush(db, v.id); } catch (e) { console.error(`usage ${v.vin.slice(-4)}:`, e); }

    const latest = logger?.latest ?? null;
    const wait = problem ? ACCOUNT_PROBLEM_WAIT_MS : failure ? OTHER_FAILURE_WAIT_MS : 5_000;
    await release(db, v.id, runId, {
      next_poll_at: new Date(Math.max(failure ? 0 : logger?.dueAt ?? 0, Date.now() + wait)).toISOString(),
      ...(logger ? {
        latest_state: logger.state.tag === "start" ? null : logger.state.tag,
        sleep_blocker: logger.sleepBlocker ? SLEEP_BLOCKER_LABEL[logger.sleepBlocker].toLowerCase() : null,
      } : {}),
      latest_snapshot: latest,
      last_seen_at: latest ? new Date(latest.timestamp).toISOString() : null,
      poll_error: problem ?? failure?.message ?? logger?.lastError ?? null,
    });
    return { vin: v.vin, state: logger?.state.tag, ...(failure ? { error: problem ?? failure.message } : {}) };
  }
}

async function release(db: SupabaseClient, vehicleId: number, runId: string, fields: Record<string, unknown>) {
  // Never write over a missing snapshot with null: keep the last one the car sent.
  const patch = Object.fromEntries(Object.entries(fields).filter(([k, val]) => !((k === "latest_snapshot" || k === "last_seen_at") && val == null)));
  const { error } = await db.from("vehicles").update({ ...patch, lease_until: null, lease_owner: null, updated_at: new Date().toISOString() })
    .eq("id", vehicleId).eq("lease_owner", runId);
  if (error) console.error(`release ${vehicleId}:`, error.message);
}
