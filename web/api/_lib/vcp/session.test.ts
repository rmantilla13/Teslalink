// Ported from teslamotors/vehicle-command pkg/protocol/protocol.md (handshake vectors) and
// internal/authentication/signer.go (UpdateSessionInfo) @ f7be19ab (Apache-2.0); modified:
// translated to TypeScript for TeslaLink.
//
// Sessions: the handshake request and Tesla's documented handshake reply (spec §3.1, §9.2), every
// check on the reply, the update rule for later session info (§3.3), expiry and counter limits
// (§4.2), and how pgStore.ts stores sessions (bytea as "\x" hex, the guarded counter update).

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import * as sig from "./gen/signatures_pb.js";
import * as um from "./gen/universal_message_pb.js";
import { appKeyFromScalar } from "./keys.js";
import { countCommandRequests, fromBytea, PgSessionStore, releaseCommandLock, sessionFromRow, sessionToRow, takeCommandLock, toBytea } from "./pgStore.js";
import {
  checkSessionInfo, COUNTER_MAX, counterExhausted, decodeReply, expiresAtFor, handshakeRequest, MAX_EXPIRES_AT, newSession,
  readHandshakeReply, replyMismatch, sessionLooksValid, updateSession, type SentMessage, type SessionState,
} from "./session.js";
import { CLIENT_SCALAR, TEST_VIN } from "./testing/fakeCar.js";

const H = (s: string) => Buffer.from(s, "hex");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
/** Re-encodes a message so two encodings compare by content, not field order. */
const canonical = (b: Uint8Array) => hex(toBinary(um.RoutableMessageSchema, fromBinary(um.RoutableMessageSchema, b)));

const app = appKeyFromScalar(CLIENT_SCALAR);
const C = "04b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e";
const V = H("04c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d97");
const EPOCH = H("4c463f9cc0d3d26906e982ed224adde6");
const ROUTING = H("2c907bd76c640d360b3027dc7404efde");
const REQUEST_UUID = H("1588d5a30eabc6f8fc9a951b11f6fd11");
/** §3.1: the handshake request built from the doc's values [derived]. */
const HANDSHAKE_REQUEST = "320208033a1212102c907bd76c640d360b3027dc7404efde72430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e9a03101588d5a30eabc6f8fc9a951b11f6fd11";
/** §9.2: the reply envelope around Tesla's documented session info and tag [derived envelope]. */
const HANDSHAKE_REPLY = "321212102c907bd76c640d360b3027dc7404efde3a0208036a2432220a20996c1fe38331be138f8039c194b14db2198846ed7d8251e6749284d7b32ea0027a5c0806124104c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d971a104c463f9cc0d3d26906e982ed224adde6255a0a00009203101588d5a30eabc6f8fc9a951b11f6fd11";

const T = 1_764_500_000_000;
const sent: SentMessage = { domain: 3, routingAddress: ROUTING, uuid: REQUEST_UUID };
const timing = { sentAtMs: T, receivedAtMs: T + 400 };
const docReply = () => {
  const r = decodeReply(H(HANDSHAKE_REPLY));
  if (!r) throw new Error("vector didn't decode");
  return r;
};
const tagOf = (r: um.RoutableMessage) => {
  if (r.subSigData.case !== "signatureData" || r.subSigData.value.sigType.case !== "sessionInfoTag") throw new Error("no tag");
  return r.subSigData.value.sigType.value;
};
const read = (r: um.RoutableMessage, overrides: Partial<{ sent: SentMessage; timing: typeof timing; vin: string }> = {}) =>
  readHandshakeReply(r, { app, vin: TEST_VIN, sent, timing, ...overrides });
/** A queue of random bytes, handed out in order. */
const queue = (...items: Buffer[]) => (n: number) => {
  const next = items.shift();
  if (!next || next.length !== n) throw new Error(`random queue: wanted ${n} bytes`);
  return next;
};

describe("session: handshake request (§3.1)", () => {
  it("matches the doc's request: domain, routing address, public key, uuid; no challenge, flags or signature", () => {
    const { bytes, sent: s } = handshakeRequest(3, app.publicKey, queue(ROUTING, REQUEST_UUID));
    expect(canonical(bytes)).toBe(canonical(H(HANDSHAKE_REQUEST)));
    expect(hex(s.routingAddress)).toBe(hex(ROUTING));
    expect(hex(s.uuid)).toBe(hex(REQUEST_UUID));
    const m = fromBinary(um.RoutableMessageSchema, bytes);
    expect(m.payload.case).toBe("sessionInfoRequest");
    if (m.payload.case === "sessionInfoRequest") {
      expect(hex(m.payload.value.publicKey)).toBe(C);
      expect(m.payload.value.challenge.length).toBe(0);
    }
    expect(m.flags).toBe(0);
    expect(m.subSigData.case).toBeUndefined();
  });
});

describe("session: Tesla's handshake reply (§9.2)", () => {
  it("accepts it and stores counter 6, the car's key and epoch, and its clock", () => {
    const out = read(docReply());
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") return;
    const s = out.session;
    expect(s.domain).toBe(3);
    expect(hex(s.vehiclePublicKey)).toBe(hex(V));
    expect(hex(s.epoch)).toBe(hex(EPOCH));
    expect(s.counter).toBe(6);
    expect(s.setTime).toBe(2650);
    expect(s.timeZeroMs).toBe(T + 400 - 2_650_000);
    expect(s.supportsDetached).toBe(false);
  });

  it("rejects a tag with one bit changed, and session info with one byte changed", () => {
    const r1 = docReply();
    tagOf(r1).tag[5] ^= 1;
    expect(read(r1)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("doesn't verify") });

    const r2 = docReply();
    if (r2.payload.case !== "sessionInfo") throw new Error("no session info");
    r2.payload.value[0x50] ^= 1; // inside the epoch (bytes 0x47–0x56)
    expect(read(r2)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("doesn't verify") });
  });

  it("rejects an untagged answer and one with no session info", () => {
    const r1 = docReply();
    r1.subSigData = { case: undefined };
    expect(read(r1)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("isn't tagged") });
    const r2 = docReply();
    r2.payload = { case: undefined };
    expect(read(r2)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("no session info") });
  });

  it("discards an answer more than 10 s after the request (exactly 10 s is fine)", () => {
    expect(read(docReply(), { timing: { sentAtMs: T, receivedAtMs: T + 10_001 } })).toMatchObject({ kind: "invalid", reason: expect.stringContaining("too late") });
    expect(read(docReply(), { timing: { sentAtMs: T, receivedAtMs: T + 10_000 } }).kind).toBe("ok");
  });

  it("rejects an answer from another domain, to another routing address, or for another request", () => {
    expect(read(docReply(), { sent: { ...sent, domain: 2 } }).kind).toBe("invalid");
    const otherRouting = Buffer.from(ROUTING);
    otherRouting[0] ^= 1;
    expect(read(docReply(), { sent: { ...sent, routingAddress: otherRouting } }).kind).toBe("invalid");
    const otherUuid = Buffer.from(REQUEST_UUID);
    otherUuid[15] ^= 1;
    expect(read(docReply(), { sent: { ...sent, uuid: otherUuid } }).kind).toBe("invalid");

    const r = docReply();
    r.requestUuid = new Uint8Array(8); // neither empty nor 16 bytes
    expect(replyMismatch(r, sent)).toContain("different request");
    const noRouting = docReply();
    noRouting.toDestination = create(um.DestinationSchema, { subDestination: { case: "domain", value: 3 } });
    expect(replyMismatch(noRouting, sent)).toContain("addressed");
  });

  it("with no request_uuid in the reply, leaves the challenge out (Go's rule), so the doc's tag fails", () => {
    const r = docReply();
    r.requestUuid = new Uint8Array(0);
    expect(read(r)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("doesn't verify") });
  });

  it("is tied to the VIN", () => {
    expect(read(docReply(), { vin: "5YJ30123456789ABD" }).kind).toBe("invalid");
  });

  it("reports not paired: status KEY_NOT_ON_WHITELIST (tagged or not), or fault UNKNOWN_KEY_ID", () => {
    const r1 = docReply();
    const info = fromBinary(sig.SessionInfoSchema, r1.payload.value as Uint8Array);
    info.status = sig.Session_Info_Status.SESSION_INFO_STATUS_KEY_NOT_ON_WHITELIST;
    r1.payload = { case: "sessionInfo", value: toBinary(sig.SessionInfoSchema, info) };
    r1.subSigData = { case: undefined };
    expect(read(r1)).toEqual({ kind: "not_paired" });

    const r2 = docReply();
    r2.signedMessageStatus = create(um.MessageStatusSchema, { operationStatus: um.OperationStatus_E.OPERATIONSTATUS_ERROR, signedMessageFault: um.MessageFault_E.MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID });
    expect(read(r2)).toEqual({ kind: "not_paired" });

    const r3 = docReply();
    r3.signedMessageStatus = create(um.MessageStatusSchema, { signedMessageFault: um.MessageFault_E.MESSAGEFAULT_ERROR_BUSY });
    expect(read(r3)).toEqual({ kind: "fault", fault: um.MessageFault_E.MESSAGEFAULT_ERROR_BUSY });
  });

  it("refuses an unknown session status and an invalid car key", () => {
    const r1 = docReply();
    const info = fromBinary(sig.SessionInfoSchema, r1.payload.value as Uint8Array);
    info.status = 7 as sig.Session_Info_Status;
    r1.payload = { case: "sessionInfo", value: toBinary(sig.SessionInfoSchema, info) };
    expect(read(r1)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("unknown status") });

    const r2 = docReply();
    const bad = fromBinary(sig.SessionInfoSchema, r2.payload.value as Uint8Array);
    bad.publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]);
    r2.payload = { case: "sessionInfo", value: toBinary(sig.SessionInfoSchema, bad) };
    expect(read(r2)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("invalid public key") });
  });

  it("checks later session info against the stored car key", () => {
    const other = Buffer.from(V);
    other[64] ^= 1;
    expect(checkSessionInfo(docReply(), { app, vin: TEST_VIN, timing, expectedPublicKey: V }).ok).toBe(true);
    expect(checkSessionInfo(docReply(), { app, vin: TEST_VIN, timing, expectedPublicKey: other })).toMatchObject({ ok: false, notPaired: false });
  });

  it("reads the detached-support flag (bit 0) from the handshake only", () => {
    const info = create(sig.SessionInfoSchema, { counter: 1, publicKey: V, epoch: EPOCH, clockTime: 5, flags: 1 });
    expect(newSession(3, info, T).supportsDetached).toBe(true);
    expect(newSession(3, { ...info, flags: 2 }, T).supportsDetached).toBe(false);
  });
});

describe("session: updates from later session info (§3.3, Go UpdateSessionInfo)", () => {
  const base: SessionState = { domain: 3, vehiclePublicKey: V, epoch: EPOCH, counter: 20, timeZeroMs: T - 2_650_000, setTime: 2650, supportsDetached: true };
  const info = (o: Partial<{ counter: number; epoch: Uint8Array; clockTime: number; publicKey: Uint8Array }>) =>
    create(sig.SessionInfoSchema, { counter: 20, publicKey: V, epoch: EPOCH, clockTime: 2650, ...o });

  it("rejects session info from a different car key", () => {
    const other = Buffer.from(V);
    other[1] ^= 1;
    expect(updateSession(base, info({ publicKey: other }), T).kind).toBe("rejected");
  });

  it("same epoch, later clock: takes the clock and raises the counter to the car's", () => {
    const u = updateSession(base, info({ counter: 60, clockTime: 2700 }), T + 50_000);
    expect(u).toMatchObject({ kind: "updated", session: { counter: 60, setTime: 2700, timeZeroMs: T + 50_000 - 2_700_000, supportsDetached: true } });
  });

  it("never lowers the counter, even when the epoch changes", () => {
    const same = updateSession(base, info({ counter: 3, clockTime: 2650 }), T);
    expect(same).toMatchObject({ kind: "updated", session: { counter: 20 } });
    const newEpoch = H("00112233445566778899aabbccddeeff");
    const rebooted = updateSession(base, info({ counter: 0, clockTime: 4, epoch: newEpoch }), T + 1_000);
    expect(rebooted.kind).toBe("updated");
    if (rebooted.kind !== "updated") return;
    expect(rebooted.session.counter).toBe(20);
    expect(hex(rebooted.session.epoch)).toBe(hex(newEpoch));
    expect(rebooted.session.setTime).toBe(4);
    expect(rebooted.session.timeZeroMs).toBe(T + 1_000 - 4_000);
  });

  it("ignores session info with the same epoch and an older clock", () => {
    expect(updateSession(base, info({ counter: 99, clockTime: 2649 }), T)).toEqual({ kind: "ignored" });
  });
});

describe("session: expiry and counter limits (§4.2)", () => {
  const s: SessionState = { domain: 3, vehiclePublicKey: V, epoch: EPOCH, counter: 6, timeZeroMs: T - 2_650_000, setTime: 2650, supportsDetached: false };

  it("expires_at = floor((now + lifetime − timeZero) / 1000): the doc's 2655 for a 5 s lifetime at clock 2650", () => {
    expect(expiresAtFor(s, T, 5_000)).toBe(2655);
    expect(expiresAtFor(s, T, 5_999)).toBe(2655);
    expect(expiresAtFor(s, T + 999, 10_000)).toBe(2660);
  });

  it("refuses an expiry past 2^30 s or before the session started", () => {
    expect(expiresAtFor({ ...s, timeZeroMs: T - MAX_EXPIRES_AT * 1000 }, T, 0)).toBe(MAX_EXPIRES_AT);
    expect(expiresAtFor({ ...s, timeZeroMs: T - MAX_EXPIRES_AT * 1000 }, T, 1_000)).toBeNull();
    expect(expiresAtFor({ ...s, timeZeroMs: T + 60_000 }, T, 10_000)).toBeNull();
  });

  it("needs a new handshake only at 0xFFFFFFFF", () => {
    expect(counterExhausted({ ...s, counter: COUNTER_MAX - 1 })).toBe(false);
    expect(counterExhausted({ ...s, counter: COUNTER_MAX })).toBe(true);
  });

  it("checks a stored session's sizes and ranges", () => {
    expect(sessionLooksValid(s)).toBe(true);
    expect(sessionLooksValid({ ...s, epoch: EPOCH.subarray(1) })).toBe(false);
    expect(sessionLooksValid({ ...s, vehiclePublicKey: V.subarray(1) })).toBe(false);
    expect(sessionLooksValid({ ...s, counter: COUNTER_MAX + 1 })).toBe(false);
    expect(sessionLooksValid({ ...s, counter: -1 })).toBe(false);
  });
});

// ---- pgStore ----

type Query = { table: string; op: "select" | "update" | "upsert" | "delete"; values?: unknown; options?: unknown; filters: string[]; columns?: string };

/** A stand-in for supabase-js's query builder: records each query and answers from `handler`. */
function fakeDb(handler: (q: Query) => { data: unknown; error: { message: string } | null }) {
  const queries: Query[] = [];
  const db = {
    from(table: string) {
      const q: Query = { table, op: "select", filters: [] };
      queries.push(q);
      const builder = {
        select(columns: string) { q.columns = columns; return builder; },
        update(values: unknown) { q.op = "update"; q.values = values; return builder; },
        upsert(values: unknown, options: unknown) { q.op = "upsert"; q.values = values; q.options = options; return builder; },
        delete() { q.op = "delete"; return builder; },
        eq(column: string, value: unknown) { q.filters.push(`${column}=${String(value)}`); return builder; },
        or(expr: string) { q.filters.push(`or(${expr})`); return builder; },
        maybeSingle() { return builder; },
        then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) { return Promise.resolve().then(() => handler(q)).then(resolve, reject); },
      };
      return builder;
    },
  };
  return { db: db as unknown as SupabaseClient, queries };
}

describe("pgStore: sessions in Postgres", () => {
  const s: SessionState = { domain: 2, vehiclePublicKey: V, epoch: EPOCH, counter: 7, timeZeroMs: T - 2_650_000, setTime: 2650, supportsDetached: false };

  it("writes and reads bytea as \\x hex, and refuses anything else", () => {
    expect(toBytea(H("00ff10"))).toBe("\\x00ff10");
    expect(toBytea(new Uint8Array(0))).toBe("\\x");
    expect(hex(fromBytea("\\x00ff10"))).toBe("00ff10");
    expect(hex(fromBytea("\\x00FF10"))).toBe("00ff10");
    expect(hex(fromBytea(toBytea(V)))).toBe(hex(V));
    for (const bad of ["00ff10", "\\x0ff", "\\xzz", "x00", "\\\\x00", null, 12, undefined]) expect(() => fromBytea(bad)).toThrow();
  });

  it("round-trips a session through its row; a malformed row reads as no session", () => {
    const row = sessionToRow(s, 42, "user-1");
    expect(row).toMatchObject({ vehicle_id: 42, user_id: "user-1", domain: 2, epoch: `\\x${hex(EPOCH)}`, counter: 7, set_time: 2650, supports_detached: false });
    const back = sessionFromRow({ ...row, counter: "7", time_zero_ms: String(T - 2_650_000) });
    expect(back).toEqual({ ...s, vehiclePublicKey: Buffer.from(V), epoch: Buffer.from(EPOCH) });
    expect(sessionFromRow({ ...row, epoch: "\\x00" })).toBeNull();
    expect(sessionFromRow({ ...row, domain: 4 })).toBeNull();
    expect(sessionFromRow({ ...row, vehicle_public_key: "nope" })).toBeNull();
  });

  it("reserve: a guarded update from the counter just read (epoch checked on the read)", async () => {
    const { db, queries } = fakeDb((q) => q.op === "select" ? { data: { counter: 7, epoch: toBytea(EPOCH) }, error: null } : { data: [{ counter: 8 }], error: null });
    expect(await new PgSessionStore(db, 42, "user-1").reserve(2, s)).toBe(8);
    const update = queries.find((q) => q.op === "update");
    expect(update?.values).toMatchObject({ counter: 8 });
    expect(update?.filters).toEqual(["vehicle_id=42", "domain=2", "counter=7"]); // no bytea in the filter
  });

  it("reserve: reads again after a lost race, and throws when the epoch changed", async () => {
    let stored = 7;
    let updates = 0;
    const { db } = fakeDb((q) => {
      if (q.op === "select") return { data: { counter: stored, epoch: toBytea(EPOCH) }, error: null };
      updates++;
      if (updates === 1) { stored = 9; return { data: [], error: null }; } // someone else moved it
      return { data: [{ counter: 10 }], error: null };
    });
    expect(await new PgSessionStore(db, 42, "user-1").reserve(2, s)).toBe(10);

    const other = fakeDb(() => ({ data: { counter: 7, epoch: toBytea(H("00".repeat(16))) }, error: null }));
    await expect(new PgSessionStore(other.db, 42, "user-1").reserve(2, s)).rejects.toThrow(/epoch/);
    // An update that never matches while nothing changes is reported, not retried for ever.
    const neverMatches = fakeDb((q) => q.op === "select" ? { data: { counter: 7, epoch: toBytea(EPOCH) }, error: null } : { data: [], error: null });
    await expect(new PgSessionStore(neverMatches.db, 42, "user-1").reserve(2, s)).rejects.toThrow(/matched no row/);
    const gone = fakeDb(() => ({ data: null, error: null }));
    await expect(new PgSessionStore(gone.db, 42, "user-1").reserve(2, s)).rejects.toThrow(/gone/);
  });

  it("put upserts on (vehicle_id, domain); get decodes the row", async () => {
    const { db, queries } = fakeDb((q) => q.op === "select" ? { data: sessionToRow(s, 42, "user-1"), error: null } : { data: null, error: null });
    const store = new PgSessionStore(db, 42, "user-1");
    await store.put(s);
    expect(queries[0]).toMatchObject({ table: "vehicle_command_sessions", op: "upsert", options: { onConflict: "vehicle_id,domain" } });
    expect(await store.get(2)).toEqual({ ...s, vehiclePublicKey: Buffer.from(V), epoch: Buffer.from(EPOCH) });
  });

  it("the command lock is a lease on vehicles.command_lock_*, released only by its owner", async () => {
    const { db, queries } = fakeDb(() => ({ data: [{ id: 42 }], error: null }));
    expect(await takeCommandLock(db, 42, "owner-a", 45_000)).toBe(true);
    expect(queries[0].values).toMatchObject({ command_lock_owner: "owner-a" });
    expect(queries[0].filters[0]).toBe("id=42");
    expect(queries[0].filters[1]).toMatch(/^or\(command_lock_until\.is\.null,command_lock_until\.lt\./);
    await releaseCommandLock(db, 42, "owner-a");
    expect(queries[1]).toMatchObject({ op: "update", values: { command_lock_owner: null, command_lock_until: null }, filters: ["id=42", "command_lock_owner=owner-a"] });
    const taken = fakeDb(() => ({ data: [], error: null }));
    expect(await takeCommandLock(taken.db, 42, "owner-b", 45_000)).toBe(false);
  });

  it("adds command requests to today's usage row", async () => {
    const { db, queries } = fakeDb((q) => q.op === "select" ? { data: { command_requests: 5 }, error: null } : { data: null, error: null });
    await countCommandRequests(db, "user-1", 42, 3);
    expect(queries[1]).toMatchObject({ table: "api_usage", op: "upsert", values: { user_id: "user-1", vehicle_id: 42, command_requests: 8 }, options: { onConflict: "vehicle_id,day" } });
  });
});
