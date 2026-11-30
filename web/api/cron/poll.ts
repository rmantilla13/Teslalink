// GET /api/cron/poll: Vercel runs this every minute (with Authorization: Bearer CRON_SECRET).
//
// It only touches cars whose next_poll_at has come, takes a lease on each so overlapping runs
// never poll the same car twice, and runs each car's logger restored from its checkpoint. A car
// that's driving or charging is polled again within the same run when its next request comes
// due before the run's deadline.

import type { SupabaseClient } from "@supabase/supabase-js";
import { REGION_NAME, type FleetRegion } from "../../src/core/fleet/accounts.js";
import { FleetClient } from "../../src/core/fleet/client.js";
import { VehicleLogger } from "../../src/core/logger.js";
import { SLEEP_BLOCKER_LABEL, type LoggerSettings } from "../../src/core/stateMachine.js";
import { safeEqual } from "../_lib/crypto.js";
import { PgStore } from "../_lib/pgStore.js";
import { adminClient, guarded, json } from "../_lib/supabase.js";
import { AccountTokens, teslaApp, UsageCounter } from "../_lib/tesla.js";
import { accountProblem } from "../_lib/vehicles.js";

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

const RUN_MS = 50_000; // Vercel stops the function at 60 s
const LEASE_MS = 58_000;
const BATCH = 25;
/** Waits after a failure retrying won't fix soon. Tesla bills refused requests too (anything
 *  below 500), so a car whose account needs attention is asked again hourly, not every minute. */
const ACCOUNT_PROBLEM_WAIT_MS = 3_600_000;
const OTHER_FAILURE_WAIT_MS = 300_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface DueVehicle { id: number; user_id: string; vin: string; account_id: string }
interface Account { id: string; user_id: string; region: FleetRegion; status: string }

export async function GET(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET?.trim(); // a pasted or piped value may end in a newline
  if (!secret || !safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return json({ error: "Not allowed." }, 401);
  return guarded(() => run());
}

async function run(): Promise<Response> {
  const db = adminClient();
  const runId = crypto.randomUUID();
  const started = Date.now();
  const deadline = started + RUN_MS;
  const nowISO = new Date(started).toISOString();

  const { data: due, error } = await db.from("vehicles").select("id,user_id,vin,account_id")
    .eq("polling_enabled", true).not("account_id", "is", null).lte("next_poll_at", nowISO)
    .or(`lease_until.is.null,lease_until.lt.${nowISO}`).order("next_poll_at").limit(BATCH);
  if (error) throw new Error(error.message);

  // Lease each car; another run that got there first keeps it.
  const leased: DueVehicle[] = [];
  for (const v of (due ?? []) as DueVehicle[]) {
    const { data } = await db.from("vehicles").update({ lease_until: new Date(started + LEASE_MS).toISOString(), lease_owner: runId })
      .eq("id", v.id).or(`lease_until.is.null,lease_until.lt.${nowISO}`).select("id");
    if (data?.length) leased.push(v);
  }
  if (leased.length === 0) return json({ polled: 0 });

  const accountIds = [...new Set(leased.map((v) => v.account_id))];
  const userIds = [...new Set(leased.map((v) => v.user_id))];
  const [{ data: accountRows }, { data: settingRows }] = await Promise.all([
    db.from("tesla_accounts").select("id,user_id,region,status").in("id", accountIds),
    db.from("user_settings").select("user_id,time_zone,logger_settings").in("user_id", userIds),
  ]);
  const accounts = new Map(((accountRows ?? []) as Account[]).map((a) => [a.id, a]));
  const settings = new Map(((settingRows ?? []) as { user_id: string; time_zone: string; logger_settings: Partial<LoggerSettings> }[]).map((s) => [s.user_id, s]));
  const tokens = new Map<string, AccountTokens>();
  const usage = new UsageCounter();
  const recovered = new Set<string>();

  const results = await Promise.all(leased.map((v) => pollVehicle(v)));
  return json({ polled: leased.length, results });

  async function pollVehicle(v: DueVehicle): Promise<{ vin: string; state?: string; error?: string }> {
    const account = accounts.get(v.account_id);
    if (!account || account.status === "needs_reconnect") {
      await release(db, v.id, runId, { next_poll_at: new Date(Date.now() + ACCOUNT_PROBLEM_WAIT_MS).toISOString() });
      return { vin: v.vin, error: "account needs reconnecting" };
    }

    let logger: VehicleLogger | null = null;
    let failure: { code?: string; message: string } | null = null;
    try {
      let auth = tokens.get(account.id);
      if (!auth) { auth = new AccountTokens(db, account.id, account.user_id, teslaApp(account.region)); tokens.set(account.id, auth); }
      const client = new FleetClient({ region: account.region, tokens: auth, onRequest: (i) => usage.add(v.id, v.user_id, i.status) });
      const s = settings.get(v.user_id);
      logger = await VehicleLogger.open({ vin: v.vin, source: client, store: new PgStore(db, v.user_id), settings: { ...SERVER_DEFAULTS, ...s?.logger_settings }, timeZone: s?.time_zone });
      // Poll now, then again within this run while the next request falls before the deadline.
      for (;;) {
        await logger.poll(Date.now());
        if (logger.dueAt > deadline - 2_000) break;
        await sleep(Math.max(0, logger.dueAt - Date.now()));
      }
    } catch (e) {
      failure = { code: (e as { code?: string }).code, message: e instanceof Error ? e.message : String(e) };
      console.error(`poll ${v.vin}:`, failure.message);
    }

    // The account's state follows what Tesla said: refused for a reason only the owner can fix, or
    // answering again after such a problem.
    const problem = accountProblem(failure?.code, REGION_NAME[account.region]);
    if (problem) {
      await db.from("tesla_accounts").update({ status: failure?.code === "token_expired" ? "needs_reconnect" : "problem", status_detail: problem, updated_at: new Date().toISOString() }).eq("id", account.id);
    } else if (!failure && account.status === "problem" && !recovered.has(account.id)) {
      recovered.add(account.id);
      await db.from("tesla_accounts").update({ status: "connected", status_detail: null, updated_at: new Date().toISOString() }).eq("id", account.id);
    }

    // Count this car's requests while its lease still keeps other runs off its usage row.
    try { await usage.flush(db, v.id); } catch (e) { console.error(`usage ${v.vin}:`, e); }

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
    return { vin: v.vin, state: logger?.state.tag, ...(failure ? { error: failure.message } : {}) };
  }
}

async function release(db: SupabaseClient, vehicleId: number, runId: string, fields: Record<string, unknown>) {
  // Never write over a missing snapshot with null: keep the last one the car sent.
  const patch = Object.fromEntries(Object.entries(fields).filter(([k, val]) => !((k === "latest_snapshot" || k === "last_seen_at") && val == null)));
  const { error } = await db.from("vehicles").update({ ...patch, lease_until: null, lease_owner: null, updated_at: new Date().toISOString() })
    .eq("id", vehicleId).eq("lease_owner", runId);
  if (error) console.error(`release ${vehicleId}:`, error.message);
}
