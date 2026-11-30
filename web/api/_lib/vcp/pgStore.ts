// Command sessions, the per-car command lock and command billing counts, in Postgres (Supabase).
// Schema: supabase/migrations/20261201000000_vehicle_commands.sql. TeslaLink's own code, not a port:
// Go keeps its sessions in a local cache file, and Vercel functions keep nothing between requests.
//
// A session row holds no secret (K is derived again from the car's public key and TeslaLink's
// private key for each command). The counter is spent here, with a guarded update, before each
// message is sent, and commands to one car are serialized by its command lock (vehicles.command_lock_*).

import type { SupabaseClient } from "@supabase/supabase-js";
import type { SessionStore } from "./client.js";
import { COUNTER_MAX, sessionLooksValid, type SessionState } from "./session.js";

/** A vehicle_command_sessions row as supabase-js returns it (bytea as "\x…" hex, bigint as a number). */
export interface SessionRow {
  vehicle_id: number;
  user_id: string;
  domain: number;
  vehicle_public_key: string;
  epoch: string;
  counter: number | string;
  time_zero_ms: number | string;
  set_time: number | string;
  supports_detached: boolean;
  updated_at?: string;
}

const COLUMNS = "domain,vehicle_public_key,epoch,counter,time_zero_ms,set_time,supports_detached";
/** Lost races on the counter before giving up (only another request for the same car can cause one). */
const RESERVE_TRIES = 3;

/** bytea for supabase-js: PostgREST reads and writes it as "\x" followed by hex. */
export function toBytea(bytes: Uint8Array): string {
  return `\\x${Buffer.from(bytes).toString("hex")}`;
}

/** Bytes from a bytea value as supabase-js returns it ("\x…" hex). Throws on anything else. */
export function fromBytea(value: unknown): Buffer {
  if (typeof value !== "string" || !/^\\x(?:[0-9a-fA-F]{2})*$/.test(value)) throw new Error("expected a bytea value in hex form (\\x…)");
  return Buffer.from(value.slice(2), "hex");
}

/** A session from its row; null when the row is malformed (the client then hand-shakes again). */
export function sessionFromRow(row: Pick<SessionRow, "domain" | "vehicle_public_key" | "epoch" | "counter" | "time_zero_ms" | "set_time" | "supports_detached">): SessionState | null {
  const domain = Number(row.domain);
  if (domain !== 2 && domain !== 3) return null;
  try {
    const s: SessionState = {
      domain,
      vehiclePublicKey: fromBytea(row.vehicle_public_key),
      epoch: fromBytea(row.epoch),
      counter: Number(row.counter),
      timeZeroMs: Number(row.time_zero_ms),
      setTime: Number(row.set_time),
      supportsDetached: row.supports_detached === true,
    };
    return sessionLooksValid(s) ? s : null;
  } catch {
    return null;
  }
}

/** The row for a session. */
export function sessionToRow(s: SessionState, vehicleId: number, userId: string): SessionRow {
  return {
    vehicle_id: vehicleId,
    user_id: userId,
    domain: s.domain,
    vehicle_public_key: toBytea(s.vehiclePublicKey),
    epoch: toBytea(s.epoch),
    counter: s.counter,
    time_zero_ms: Math.round(s.timeZeroMs),
    set_time: s.setTime,
    supports_detached: s.supportsDetached,
  };
}

/** One car's command sessions (one row per domain). */
export class PgSessionStore implements SessionStore {
  constructor(private readonly db: SupabaseClient, private readonly vehicleId: number, private readonly userId: string) {}

  async get(domain: 2 | 3): Promise<SessionState | null> {
    const { data, error } = await this.db.from("vehicle_command_sessions").select(COLUMNS)
      .eq("vehicle_id", this.vehicleId).eq("domain", domain).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    const s = sessionFromRow(data as unknown as SessionRow);
    if (!s) console.error(`command session ${this.vehicleId}/${domain}: malformed row, starting a new session`);
    return s;
  }

  async put(s: SessionState): Promise<void> {
    const { error } = await this.db.from("vehicle_command_sessions")
      .upsert({ ...sessionToRow(s, this.vehicleId, this.userId), updated_at: new Date().toISOString() }, { onConflict: "vehicle_id,domain" });
    if (error) throw new Error(error.message);
  }

  async drop(domain: 2 | 3): Promise<void> {
    const { error } = await this.db.from("vehicle_command_sessions").delete().eq("vehicle_id", this.vehicleId).eq("domain", domain);
    if (error) throw new Error(error.message);
  }

  /** Spends the next counter: a guarded update from the counter just read, so two writers can
   *  never both get one. The epoch is compared after the read (commands to a car are serialized by
   *  its command lock, so it can't change in between), which keeps bytea out of the filter. Never
   *  lower than the caller's own counter + 1. */
  async reserve(domain: 2 | 3, s: SessionState): Promise<number> {
    /** The counter a guarded update just missed, to tell a lost race from a filter that never matches. */
    let missed: number | null = null;
    for (let i = 0; i < RESERVE_TRIES; i++) {
      const { data, error } = await this.db.from("vehicle_command_sessions").select("counter,epoch")
        .eq("vehicle_id", this.vehicleId).eq("domain", domain).maybeSingle();
      if (error) throw new Error(error.message);
      const row = data as { counter: number | string; epoch: string } | null;
      if (!row) throw new Error("the command session is gone");
      if (!fromBytea(row.epoch).equals(Buffer.from(s.epoch))) throw new Error("the command session changed (new epoch)");
      const current = Number(row.counter);
      if (missed === current) throw new Error("the guarded counter update matched no row although the session hadn't changed");
      const next = Math.max(current, s.counter) + 1;
      if (!Number.isSafeInteger(current) || next > COUNTER_MAX) throw new Error("the command session's counter has run out");
      const { data: updated, error: updateError } = await this.db.from("vehicle_command_sessions")
        .update({ counter: next, updated_at: new Date().toISOString() })
        .eq("vehicle_id", this.vehicleId).eq("domain", domain).eq("counter", current)
        .select("counter");
      if (updateError) throw new Error(updateError.message);
      if (updated?.length) return next;
      // Zero rows: someone moved the counter between the read and the update. Read again.
      missed = current;
    }
    throw new Error("couldn't reserve a command counter");
  }
}

/** Takes the car's command lock for `ms`, unless someone else holds it (the pattern of lease() in
 *  poller.ts, on columns of its own so the poller and commands don't block each other). */
export async function takeCommandLock(db: SupabaseClient, vehicleId: number, owner: string, ms: number): Promise<boolean> {
  const now = Date.now();
  const nowISO = new Date(now).toISOString();
  const { data, error } = await db.from("vehicles").update({ command_lock_owner: owner, command_lock_until: new Date(now + ms).toISOString() })
    .eq("id", vehicleId).or(`command_lock_until.is.null,command_lock_until.lt.${nowISO}`).select("id");
  if (error) throw new Error(error.message);
  return !!data?.length;
}

/** Releases the command lock, if `owner` still holds it. */
export async function releaseCommandLock(db: SupabaseClient, vehicleId: number, owner: string): Promise<void> {
  const { error } = await db.from("vehicles").update({ command_lock_owner: null, command_lock_until: null })
    .eq("id", vehicleId).eq("command_lock_owner", owner);
  if (error) throw new Error(error.message);
}

/** Adds `n` signed-command requests (handshakes included) to today's api_usage row, the way
 *  countWake in api/vehicles/wake.ts counts wakes. */
export async function countCommandRequests(db: SupabaseClient, userId: string, vehicleId: number, n: number): Promise<void> {
  if (!(n > 0)) return;
  const day = new Date().toISOString().slice(0, 10);
  const { data, error } = await db.from("api_usage").select("command_requests").eq("vehicle_id", vehicleId).eq("day", day).maybeSingle();
  if (error) throw new Error(error.message);
  const prior = (data as { command_requests: number } | null)?.command_requests ?? 0;
  const { error: saveError } = await db.from("api_usage")
    .upsert({ user_id: userId, vehicle_id: vehicleId, day, command_requests: prior + n }, { onConflict: "vehicle_id,day" });
  if (saveError) throw new Error(saveError.message);
}
