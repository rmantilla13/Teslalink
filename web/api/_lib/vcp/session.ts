// Ported from teslamotors/vehicle-command internal/dispatcher/dispatcher.go, internal/dispatcher/session.go,
// internal/authentication/signer.go and native.go @ f7be19ab (Apache-2.0); modified: translated to
// TypeScript for TeslaLink.
//
// A session with one of the car's two command domains (2 = VCSEC, the security controller that
// locks and opens; 3 = Infotainment, everything else). The handshake asks the domain for its
// session info: its public key, an epoch (which changes when it restarts), its message counter and
// its clock. The answer is tagged with an HMAC only the car and TeslaLink can compute, so it is
// checked before anything is stored. Later error replies may carry fresh session info, which
// updates the stored session by Go's rules. Also here: a command's expiry time on the car's clock,
// and when the counter has run out. See docs/research/vehicle-commands-spec.md §3 and §4.2.
// Nothing here logs; nothing stored is secret (K is derived again from the car's key per request).

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import * as sig from "./gen/signatures_pb.js";
import * as um from "./gen/universal_message_pb.js";
import { InvalidPublicKeyError, sessionInfoKey, sharedKey, type AppKey } from "./keys.js";
import { verifySessionInfoTag } from "./sign.js";

/** One domain's session, as stored between requests (vehicle_command_sessions). */
export interface SessionState {
  domain: 2 | 3;
  /** The domain's own public key (65 bytes). K is derived from it and TeslaLink's key. */
  vehiclePublicKey: Uint8Array;
  /** 16 bytes; changes when the domain restarts, which resets its counter and clock. */
  epoch: Uint8Array;
  /** The last counter spent (or the car's, after a handshake). The next message uses counter + 1. */
  counter: number;
  /** When the car's session clock read 0, in our milliseconds (Go `timeZero`). */
  timeZeroMs: number;
  /** The car's clock_time (seconds) in the session info last applied. */
  setTime: number;
  /** The domain accepts AES_GCM_DETACHED (session info flags bit 0). Only set by a handshake. */
  supportsDetached: boolean;
}

/** Session info older than this is discarded (Go inet `MaxLatency`). */
export const MAX_LATENCY_MS = 10_000;
/** A counter that can't be incremented: the session needs a new handshake (Go "counter rollover"). */
export const COUNTER_MAX = 0xffffffff;
/** Go `epochLength`: an expiry more than 2^30 s into the session is refused. */
export const MAX_EXPIRES_AT = 2 ** 30;
/** RoutableMessage.flags for every command: 1 << FLAG_ENCRYPT_RESPONSE, i.e. 2 (Go `DefaultFlags`). */
export const ENCRYPT_RESPONSE = 1 << um.Flags.FLAG_ENCRYPT_RESPONSE;

const ID_BYTES = 16;
const EPOCH_BYTES = 16;
const PUBLIC_KEY_BYTES = 65;
const SUPPORTS_DETACHED = 1 << sig.SessionInfoFlags.SESSION_INFO_FLAG_SUPPORTS_DETACHED_ENCRYPTION;

export type RandomBytes = (n: number) => Uint8Array;

/** What a reply is matched against: the domain we wrote to, the routing address we gave as our
 *  return address, and the message's uuid. */
export interface SentMessage {
  domain: 2 | 3;
  routingAddress: Uint8Array;
  uuid: Uint8Array;
}

/** When the request went out and its reply came back, on the same clock. */
export interface Timing {
  sentAtMs: number;
  receivedAtMs: number;
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a).equals(b);

// ---- handshake request (§3.1) --------------------------------------------------------------------

/** The handshake: a SessionInfoRequest with TeslaLink's public key, a fresh routing address and
 *  uuid, no challenge, no flags and no signature (Go sends it with AuthMethodNone). Random bytes
 *  are drawn in this order: routing address, then uuid. */
export function handshakeRequest(domain: 2 | 3, appPublicKey: Uint8Array, randomBytes: RandomBytes): { bytes: Uint8Array; sent: SentMessage } {
  const routingAddress = randomBytes(ID_BYTES);
  const uuid = randomBytes(ID_BYTES);
  const message = create(um.RoutableMessageSchema, {
    toDestination: { subDestination: { case: "domain", value: domain } },
    fromDestination: { subDestination: { case: "routingAddress", value: routingAddress } },
    payload: { case: "sessionInfoRequest", value: { publicKey: appPublicKey } },
    uuid,
  });
  return { bytes: toBinary(um.RoutableMessageSchema, message), sent: { domain, routingAddress, uuid } };
}

// ---- reading replies -----------------------------------------------------------------------------

/** Decodes a reply; null when it isn't a RoutableMessage. */
export function decodeReply(bytes: Uint8Array): um.RoutableMessage | null {
  try {
    return fromBinary(um.RoutableMessageSchema, bytes);
  } catch {
    return null;
  }
}

/** The checks Go's dispatcher makes before it hands a reply to anyone (§3.2 step 2): it comes from
 *  the domain we wrote to, it's addressed to our routing address, and its request_uuid is empty or
 *  ours. Returns why it doesn't match, or null when it does. */
export function replyMismatch(reply: um.RoutableMessage, sent: SentMessage): string | null {
  const from = reply.fromDestination?.subDestination;
  if (from?.case !== "domain" || from.value !== sent.domain) return "the answer came from a different part of the car";
  const to = reply.toDestination?.subDestination;
  if (to?.case !== "routingAddress" || to.value.length !== ID_BYTES || !same(to.value, sent.routingAddress)) return "the answer was addressed to a different request";
  const id = reply.requestUuid;
  if (id.length !== 0 && (id.length !== ID_BYTES || !same(id, sent.uuid))) return "the answer was for a different request";
  return null;
}

/** The reply's signed_message_fault (0 when there is none). */
export const faultOf = (reply: um.RoutableMessage): number => reply.signedMessageStatus?.signedMessageFault ?? 0;

/** Session info the car sent, checked: status OK, tagged, recent, from the expected key, and the
 *  tag verifies. `notPaired` is set when the car says TeslaLink's key isn't on its list. */
export type SessionInfoCheck =
  | { ok: true; info: sig.SessionInfo }
  | { ok: false; notPaired: boolean; reason: string };

/** Reads and verifies the session info in a reply (§3.2 steps 4–7). The challenge is the reply's
 *  request_uuid, left out when empty (Go `processHello(message.GetRequestUuid(), …)`).
 *  `expectedPublicKey` is the stored key, for updates; a handshake leaves it out and K comes from
 *  the key in the reply itself, which the tag then proves. */
export function checkSessionInfo(reply: um.RoutableMessage, ctx: { app: AppKey; vin: string; timing: Timing; expectedPublicKey?: Uint8Array }): SessionInfoCheck {
  const fail = (reason: string, notPaired = false): SessionInfoCheck => ({ ok: false, notPaired, reason });
  if (reply.payload.case !== "sessionInfo") return fail("the answer has no session info");
  const raw = reply.payload.value;
  let info: sig.SessionInfo;
  try {
    info = fromBinary(sig.SessionInfoSchema, raw);
  } catch {
    return fail("the session info couldn't be read");
  }
  // Go's GetError reads the status before anything checks the tag: "not paired" isn't a secret.
  if (info.status === sig.Session_Info_Status.SESSION_INFO_STATUS_KEY_NOT_ON_WHITELIST) return fail("TeslaLink's key isn't on the car's key list", true);
  if (info.status !== sig.Session_Info_Status.SESSION_INFO_STATUS_OK) return fail(`the session info has an unknown status (${info.status})`);
  const sigType = reply.subSigData.case === "signatureData" ? reply.subSigData.value.sigType : undefined;
  if (sigType?.case !== "sessionInfoTag") return fail("the session info isn't tagged"); // Go ignores untagged session info
  if (ctx.timing.receivedAtMs - ctx.timing.sentAtMs > MAX_LATENCY_MS) return fail("the session info arrived too late to trust");
  if (ctx.expectedPublicKey && !same(info.publicKey, ctx.expectedPublicKey)) return fail("the session info is from a different car key");
  if (info.epoch.length !== EPOCH_BYTES) return fail("the session info has a malformed epoch");
  let sik: Buffer;
  try {
    sik = sessionInfoKey(sharedKey(ctx.app, info.publicKey));
  } catch (e) {
    if (e instanceof InvalidPublicKeyError) return fail("the car sent an invalid public key");
    throw e;
  }
  const challenge = reply.requestUuid.length > 0 ? reply.requestUuid : undefined;
  if (!verifySessionInfoTag(sik, ctx.vin, challenge, raw, sigType.value.tag)) return fail("the session info's tag doesn't verify");
  return { ok: true, info };
}

/** A new session from verified handshake session info (Go `ImportSessionInfo`). */
export function newSession(domain: 2 | 3, info: sig.SessionInfo, receivedAtMs: number): SessionState {
  return {
    domain,
    vehiclePublicKey: Buffer.from(info.publicKey),
    epoch: Buffer.from(info.epoch),
    counter: info.counter,
    timeZeroMs: receivedAtMs - info.clockTime * 1000,
    setTime: info.clockTime,
    supportsDetached: (info.flags & SUPPORTS_DETACHED) !== 0,
  };
}

export type HandshakeOutcome =
  | { kind: "ok"; session: SessionState }
  | { kind: "not_paired" }
  /** The car's signed_message_fault, other than UNKNOWN_KEY_ID. */
  | { kind: "fault"; fault: number }
  | { kind: "invalid"; reason: string };

/** What a handshake reply means (§3.2, in order): routing checks, fault, session info and its
 *  status, tag, latency, verification. */
export function readHandshakeReply(reply: um.RoutableMessage, ctx: { app: AppKey; vin: string; sent: SentMessage; timing: Timing }): HandshakeOutcome {
  const mismatch = replyMismatch(reply, ctx.sent);
  if (mismatch) return { kind: "invalid", reason: mismatch };
  const fault = faultOf(reply);
  if (fault === um.MessageFault_E.MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID) return { kind: "not_paired" };
  if (fault !== 0) return { kind: "fault", fault };
  const check = checkSessionInfo(reply, { app: ctx.app, vin: ctx.vin, timing: ctx.timing });
  if (!check.ok) return check.notPaired ? { kind: "not_paired" } : { kind: "invalid", reason: check.reason };
  return { kind: "ok", session: newSession(ctx.sent.domain, check.info, ctx.timing.receivedAtMs) };
}

// ---- updates from later session info (§3.3) ------------------------------------------------------

export type SessionUpdate =
  | { kind: "updated"; session: SessionState }
  /** Same epoch and an older clock time than the one applied last: nothing changes. */
  | { kind: "ignored" }
  | { kind: "rejected"; reason: string };

/** Applies verified session info from an error reply to a session (Go `UpdateSessionInfo`): the
 *  car's key must be the stored one; with a new epoch, or a clock at least as late as the last one
 *  applied, the epoch and clock are taken and the counter is raised to the car's but never lowered
 *  (even when the epoch changes: any higher counter is accepted, a reused one never is).
 *  supportsDetached stays as the handshake set it. */
export function updateSession(s: SessionState, info: sig.SessionInfo, receivedAtMs: number): SessionUpdate {
  if (!same(info.publicKey, s.vehiclePublicKey)) return { kind: "rejected", reason: "the session info is from a different car key" };
  if (info.epoch.length !== EPOCH_BYTES) return { kind: "rejected", reason: "the session info has a malformed epoch" };
  if (same(info.epoch, s.epoch) && s.setTime > info.clockTime) return { kind: "ignored" };
  return {
    kind: "updated",
    session: {
      ...s,
      counter: Math.max(s.counter, info.counter),
      epoch: Buffer.from(info.epoch),
      setTime: info.clockTime,
      timeZeroMs: receivedAtMs - info.clockTime * 1000,
    },
  };
}

// ---- counters and expiry (§4.2) ------------------------------------------------------------------

/** The session's counter can't go up again: a new handshake is needed before the next command. */
export const counterExhausted = (s: SessionState): boolean => s.counter >= COUNTER_MAX;

/** A command's expires_at, in seconds on the car's session clock: now + lifetime − timeZero,
 *  rounded down (Go `uint32(time.Now().Add(expiresIn).Sub(s.timeZero) / time.Second)`). null when
 *  that falls outside 0..2^30, which only a very old or corrupt session gives: hand-shake again. */
export function expiresAtFor(s: SessionState, nowMs: number, lifetimeMs: number): number | null {
  const t = Math.floor((nowMs + lifetimeMs - s.timeZeroMs) / 1000);
  return Number.isSafeInteger(t) && t >= 0 && t <= MAX_EXPIRES_AT ? t : null;
}

/** A stored session that can be used as is: the right sizes and a counter in range. */
export function sessionLooksValid(s: SessionState): boolean {
  return (s.domain === 2 || s.domain === 3) &&
    s.vehiclePublicKey.length === PUBLIC_KEY_BYTES && s.vehiclePublicKey[0] === 0x04 &&
    s.epoch.length === EPOCH_BYTES &&
    Number.isInteger(s.counter) && s.counter >= 0 && s.counter <= COUNTER_MAX &&
    Number.isFinite(s.timeZeroMs) && Number.isInteger(s.setTime) && s.setTime >= 0;
}
