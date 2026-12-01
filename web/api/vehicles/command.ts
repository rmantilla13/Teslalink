// Car controls: signed commands (Tesla's Vehicle Command Protocol, through Fleet API).
//
// GET  /api/vehicles/command?vin=…  What the owner can send to this car, whether everything's in
//                                   place, and the latest commands.
// POST /api/vehicles/command {vin, command, celsius?, percent?, confirmed?}
//                                   Sends one command (or "check_connection", a handshake that
//                                   changes nothing on the car) and records what happened.
//
// Only the site's owner, only their own cars. One command at a time per car, under its command
// lock. Unlocking, opening the frunk or trunk, Sentry off and venting the windows need
// `confirmed: true` in the request (the site sends it; it no longer shows a dialog). A sleeping car is never woken here: the answer says so
// and the site offers Wake. Every attempt is recorded in vehicle_commands, refused ones included,
// and every request Tesla bills is counted in api_usage.command_requests.

import { CommandClient, type CommandResult } from "../_lib/vcp/client.js";
import { buildCommand, COMMANDS, CommandParamError, isCommandName, type CommandName } from "../_lib/vcp/commands.js";
import { loadAppKey } from "../_lib/vcp/keys.js";
import { countCommandRequests, PgSessionStore, releaseCommandLock, takeCommandLock } from "../_lib/vcp/pgStore.js";
import { FleetTransport } from "../_lib/vcp/transport.js";
import type { FleetRegion } from "../../src/core/fleet/accounts.js";
import { adminClient, guarded, isOwner, json, setting, userFrom } from "../_lib/supabase.js";
import { AccountTokens, grantedScopes, teslaApp } from "../_lib/tesla.js";

type Group = "security" | "climate" | "charging" | "closures";
/** What the site offers, in its order (ping stays server-side). */
const OFFERED: { name: CommandName; group: Group }[] = [
  { name: "lock", group: "security" }, { name: "unlock", group: "security" },
  { name: "sentry_on", group: "security" }, { name: "sentry_off", group: "security" },
  { name: "flash_lights", group: "security" }, { name: "honk", group: "security" },
  { name: "climate_on", group: "climate" }, { name: "climate_off", group: "climate" }, { name: "set_temps", group: "climate" },
  { name: "vent_windows", group: "climate" }, { name: "close_windows", group: "climate" },
  { name: "charge_start", group: "charging" }, { name: "charge_stop", group: "charging" }, { name: "set_charge_limit", group: "charging" },
  { name: "charge_port_open", group: "charging" }, { name: "charge_port_close", group: "charging" },
  { name: "frunk_open", group: "closures" }, { name: "trunk_open", group: "closures" }, { name: "trunk_close", group: "closures" },
];
const OFFERED_NAMES = new Set<string>(OFFERED.map((c) => c.name));
const CHECK = "check_connection";

/** Tesla allows 30 commands a minute per car; stay under it, counting every billed request. */
const MAX_REQUESTS_PER_MINUTE = 24;
const LOCK_MS = 45_000;
/** A record still pending after this was cut off (the function's limit is 60 s). */
const LOST_AFTER_MS = 90_000;
const COMMAND_BUDGET_MS = 25_000;

interface Car { id: number; account_id: string | null }
interface Account { id: string; user_id: string; region: FleetRegion; status: string }

const scopeWords = { vehicle_cmds: "Vehicle Commands", vehicle_charging_cmds: "Vehicle Charging Management" } as const;
const label = (command: string) => (command === CHECK ? "Check connection" : isCommandName(command) ? COMMANDS[command].label : command);

export async function GET(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    if (!isOwner(user)) return json({ error: "Only the site's owner can control a car." }, 403);
    const vin = new URL(req.url).searchParams.get("vin");
    if (!vin) return json({ error: "Which car?" }, 400);

    const db = adminClient();
    const found = await carAndAccount(db, user.id, vin);
    if ("error" in found) return json({ error: found.error }, found.status);
    const { car, account } = found;

    const scopes = (await grantedScopes(db, account.id).catch(() => null)) ?? [];
    const key = keyProblem();
    const { count: sameCar } = await db.from("vehicles").select("id", { count: "exact", head: true }).eq("vin", vin);
    const problem = key
      ?? ((sameCar ?? 0) > 1 ? "This car is linked more than once (by two people on this site), so TeslaLink won't send it commands." : null)
      ?? (account.status === "needs_reconnect" ? "This car's Tesla account needs signing in again: Settings › Tesla accounts." : null)
      ?? (!scopes.includes("vehicle_cmds") ? "This account hasn't granted control access yet: Settings › Tesla accounts › Grant control access." : null);

    const { data: rows } = await db.from("vehicle_commands").select("id,command,outcome,detail,requested_at")
      .eq("vehicle_id", car.id).order("requested_at", { ascending: false }).limit(10);
    return json({
      ready: problem == null,
      problem,
      pairingUrl: pairingUrl(req),
      commands: OFFERED.map(({ name, group }) => {
        const info = COMMANDS[name];
        const available = scopes.includes(info.scope);
        return { name, label: info.label, group, confirm: info.confirm, available, why: available ? null : `Needs the ${scopeWords[info.scope]} permission: Grant control access in Settings.` };
      }),
      history: ((rows ?? []) as { id: number; command: string; outcome: string; detail: string | null; requested_at: string }[]).map((r) => {
        // Still "pending" long after any command could take: the server stopped before recording.
        const lost = r.outcome === "pending" && Date.now() - Date.parse(r.requested_at) > LOST_AFTER_MS;
        return {
          id: r.id, command: r.command, label: label(r.command), requestedAt: Date.parse(r.requested_at),
          outcome: lost ? "maybe" : r.outcome, detail: lost ? "TeslaLink lost track of this one; check the car" : r.detail,
        };
      }),
    });
  });
}

export async function POST(req: Request): Promise<Response> {
  return guarded(async () => {
    const user = await userFrom(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    if (!isOwner(user)) return json({ error: "Only the site's owner can control a car." }, 403);
    const body = (await req.json().catch(() => ({}))) as { vin?: unknown; command?: unknown; celsius?: unknown; percent?: unknown; confirmed?: unknown };
    const vin = typeof body.vin === "string" ? body.vin : null;
    const command = typeof body.command === "string" ? body.command : null;
    if (!vin || !command) return json({ error: "Which car, and which command?" }, 400);
    if (command !== CHECK && !(isCommandName(command) && OFFERED_NAMES.has(command))) return json({ error: "TeslaLink doesn't send that command." }, 400);

    const db = adminClient();
    const found = await carAndAccount(db, user.id, vin);
    if ("error" in found) return json({ error: found.error }, found.status);
    const { car, account } = found;
    if (account.status === "needs_reconnect") return json({ error: "This car's Tesla account needs signing in again: Settings › Tesla accounts." }, 409);

    // Recorded as sent, but only as numbers (anything else is refused below anyway).
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const params = command === "set_temps" ? { celsius: num(body.celsius) } : command === "set_charge_limit" ? { percent: num(body.percent) } : null;
    /** A refused attempt is recorded too (with nothing sent), then answered. */
    const refuse = async (detail: string, status: number, answer: Record<string, unknown> = { error: detail }) => {
      const { error } = await db.from("vehicle_commands").insert({
        user_id: user.id, vehicle_id: car.id, command, params, outcome: "refused", detail, requests: 0, finished_at: new Date().toISOString(),
      });
      if (error) console.error(`command ${vin.slice(-4)} audit:`, error.message);
      return json(answer, status);
    };

    // Sessions and the command lock belong to one linked row; a second owner linking the same car
    // would have a second row, and their messages could step on each other's counters.
    const { count: sameCar } = await db.from("vehicles").select("id", { count: "exact", head: true }).eq("vin", vin);
    if ((sameCar ?? 0) > 1) return refuse("This car is linked more than once (by two people on this site), so TeslaLink won't send it commands.", 409);

    // What to send, checked before anything reaches Tesla.
    let built: { domain: 2 | 3; payload: Uint8Array; toggles: boolean } | null = null;
    if (command !== CHECK) {
      const info = COMMANDS[command as CommandName];
      if (info.confirm && body.confirmed !== true) return refuse(`Confirm first: ${info.confirm}`, 400);
      const scopes = (await grantedScopes(db, account.id).catch(() => null)) ?? [];
      if (!scopes.includes(info.scope)) return refuse(`This needs the ${scopeWords[info.scope]} permission: Grant control access in Settings › Tesla accounts.`, 403);
      try {
        const values = { celsius: typeof body.celsius === "number" ? body.celsius : undefined, percent: typeof body.percent === "number" ? body.percent : undefined };
        built = { ...buildCommand(command as CommandName, values), toggles: info.toggles };
      } catch (e) {
        if (e instanceof CommandParamError) return refuse(e.message, 400);
        throw e;
      }
    }
    const appKey = loadAppKey(setting("TESLA_PRIVATE_KEY")); // a missing setting comes back as a 503 naming it

    // Stay under Tesla's per-car limit, counting the requests recent commands took.
    const since = new Date(Date.now() - 60_000).toISOString();
    const { data: recent } = await db.from("vehicle_commands").select("requests").eq("vehicle_id", car.id).gte("requested_at", since);
    const used = ((recent ?? []) as { requests: number }[]).reduce((s, r) => s + r.requests, 0);
    if (used >= MAX_REQUESTS_PER_MINUTE) {
      const detail = "Tesla allows only so many commands a minute. Try again shortly.";
      return refuse(detail, 200, { outcome: "refused", detail });
    }
    const { data: logged, error: logError } = await db.from("vehicle_commands")
      .insert({ user_id: user.id, vehicle_id: car.id, command, params }).select("id").single();
    if (logError || !logged) throw new Error(logError?.message ?? "Couldn't record the command.");
    const logId = (logged as { id: number }).id;

    const owner = crypto.randomUUID();
    let requests = 0; // the ones Tesla bills: answered below 500
    let locked = false;
    let result: CommandResult;
    try {
      locked = await lockCar(db, car.id, owner);
      if (!locked) {
        result = { outcome: "refused", detail: "Another command is being sent to this car. Try again in a moment.", attempts: 0 };
      } else {
        const tokens = new AccountTokens(db, account.id, account.user_id, teslaApp(account.region, req));
        const transport = new FleetTransport({ vin, region: account.region, tokens, onRequest: (status) => { if (status > 0 && status < 500) requests++; } });
        const client = new CommandClient({ vin, appKey, store: new PgSessionStore(db, car.id, user.id), transport });
        const deadline = Date.now() + COMMAND_BUDGET_MS;
        result = built ? await client.send(built, deadline) : await checkConnection(client, deadline);
      }
    } catch (e) {
      console.error(`command ${vin.slice(-4)} ${command}:`, e instanceof Error ? e.message : e);
      result = { outcome: "error", detail: "Something went wrong on TeslaLink's side before the car answered.", attempts: 0 };
    } finally {
      // Counted while the lock still keeps the next command's count off the same usage row.
      if (requests > 0) await countCommandRequests(db, user.id, car.id, requests).catch((e) => console.error("command usage:", e instanceof Error ? e.message : e));
      if (locked) await releaseCommandLock(db, car.id, owner).catch(() => undefined);
    }

    // The record, tried twice: a row left "pending" reads as "may have run" after a while (GET).
    const final = { outcome: result.outcome, detail: result.detail || null, requests, finished_at: new Date().toISOString() };
    for (let i = 0; i < 2; i++) {
      const { error } = await db.from("vehicle_commands").update(final).eq("id", logId);
      if (!error) break;
      console.error(`command ${vin.slice(-4)} audit ${logId}:`, error.message);
    }
    return json({ outcome: result.outcome, detail: result.detail, method: result.method });
  });
}

/** A handshake with both of the car's parts that take commands (its security controller and its
 *  infotainment computer): proves the car knows TeslaLink's key without changing anything. */
async function checkConnection(client: CommandClient, deadline: number): Promise<CommandResult> {
  const security = await client.handshake(2, deadline);
  if (!security.ok) return security.result;
  const infotainment = await client.handshake(3, deadline);
  if (!infotainment.ok) return infotainment.result;
  return { outcome: "ok", detail: "the car knows TeslaLink's key", attempts: 2 };
}

/** The command lock, waiting a few seconds for a command that's finishing. */
async function lockCar(db: ReturnType<typeof adminClient>, vehicleId: number, owner: string): Promise<boolean> {
  for (let i = 0; i < 6; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1_000));
    if (await takeCommandLock(db, vehicleId, owner, LOCK_MS)) return true;
  }
  return false;
}

async function carAndAccount(db: ReturnType<typeof adminClient>, userId: string, vin: string):
  Promise<{ car: Car; account: Account } | { error: string; status: number }> {
  const { data } = await db.from("vehicles").select("id,account_id").eq("user_id", userId).eq("vin", vin).maybeSingle();
  const car = data as Car | null;
  if (!car) return { error: "That car isn't linked to you.", status: 404 };
  if (!car.account_id) return { error: "That car's Tesla account isn't connected.", status: 409 };
  const { data: acc } = await db.from("tesla_accounts").select("id,user_id,region,status").eq("id", car.account_id).maybeSingle();
  const account = acc as Account | null;
  if (!account) return { error: "That car's Tesla account isn't connected.", status: 409 };
  return { car, account };
}

/** Why commands can't be signed yet, from the private key setting (never its value). */
function keyProblem(): string | null {
  const pem = process.env.TESLA_PRIVATE_KEY?.trim();
  if (!pem) return "The server doesn't have TeslaLink's private key yet (TESLA_PRIVATE_KEY in Vercel).";
  try {
    loadAppKey(pem);
    return null;
  } catch {
    return "TESLA_PRIVATE_KEY in Vercel isn't a P-256 private key in PEM form.";
  }
}

const pairingUrl = (req: Request) => {
  const origin = process.env.PUBLIC_ORIGIN?.trim() || new URL(req.url).origin;
  return `https://tesla.com/_ak/${new URL(origin).hostname}`;
};
