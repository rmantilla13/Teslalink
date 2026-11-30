// Ported from teslamotors/vehicle-command internal/dispatcher/dispatcher.go, internal/dispatcher/session.go,
// pkg/vehicle/vehicle.go (getReceiver, trySend), pkg/protocol/error.go and internal/authentication/signer.go
// @ f7be19ab (Apache-2.0); modified: translated to TypeScript for TeslaLink.
//
// Sending one command to a car and saying plainly what happened. For each command: take the
// domain's stored session (or hand-shake for a new one), spend the next counter in the store before
// anything is sent, sign the command (detached when the domain supports it and the command splits,
// HMAC otherwise), post it, and read the answer in Go's order: routing checks, fresh session info,
// decryption, the envelope's status, then the domain's own answer (commands.ts).
//
// Retries are strict (spec §6, §10.11): at most three messages per command, each a brand-new one
// (new uuid, routing address, counter, nonce and expiry), 1 s apart, within the deadline, and only
// when the car or Tesla's server turned the message away. Anything that may have run (a 5xx, a
// timeout, a 408 from Tesla's server, a part of the car that didn't answer in time, an answer that
// can't be read or verified) ends as "maybe" and is never sent again. A command that toggles
// (COMMANDS[x].toggles) is only sent again when the car verifiably didn't act on it, because a
// second honk or trunk MOVE would undo the first; the car's internal error isn't that certain, so
// only the other commands are retried after one. A handshake changes nothing on the car, so it is
// retried after any of those. A sleeping car is reported, never woken.

import { create, toBinary } from "@bufbuild/protobuf";
import * as crypto from "node:crypto";
import * as um from "./gen/universal_message_pb.js";
import { parseInfotainmentResponse, parseVcsecResponse } from "./commands.js";
import { sharedKey, type AppKey } from "./keys.js";
import {
  checkSessionInfo, counterExhausted, decodeReply, ENCRYPT_RESPONSE, expiresAtFor, faultOf, handshakeRequest, readHandshakeReply,
  replyMismatch, sessionLooksValid, updateSession, type RandomBytes, type SentMessage, type SessionState, type Timing,
} from "./session.js";
import { decryptResponse, ResponseDecryptError, signDetached, signHmac, splitPayload } from "./sign.js";
import type { Transport, TransportResult } from "./transport.js";

/** ok: the car ran it. failed: the car refused it (it didn't run). maybe: it may or may not have
 *  run. not_paired: the car doesn't know TeslaLink's key. asleep: the car is asleep (nothing sent
 *  to it). refused: Tesla's server refused it (scope or rate limit). error: it didn't run. */
export type CommandOutcome = "ok" | "failed" | "maybe" | "not_paired" | "asleep" | "refused" | "error";

export interface CommandResult {
  outcome: CommandOutcome;
  /** Plain words for the owner; empty for a plain success. */
  detail: string;
  /** How the last command message was signed. */
  method?: "hmac" | "detached";
  /** Signed command messages sent (handshakes not counted); for handshake(), handshake requests. */
  attempts: number;
}

/** Where sessions live between requests (PgSessionStore on the server, in memory in tests). */
export interface SessionStore {
  get(domain: 2 | 3): Promise<SessionState | null>;
  put(s: SessionState): Promise<void>;
  drop(domain: 2 | 3): Promise<void>;
  /** Persists counter + 1 for that exact epoch and returns it; throws if the stored epoch changed. */
  reserve(domain: 2 | 3, s: SessionState): Promise<number>;
}

export interface CommandClientOptions {
  vin: string;
  appKey: AppKey;
  store: SessionStore;
  transport: Transport;
  /** Clock, randomness and waiting, replaceable in tests. */
  now?: () => number;
  randomBytes?: RandomBytes;
  sleep?: (ms: number) => Promise<void>;
}

/** Command messages per send (spec §6 [TeslaLink]). */
const MAX_ATTEMPTS = 3;
/** Handshake requests for handshake() on its own, and per send (a first one, and one after a
 *  sync fault the car didn't explain with session info). */
const MAX_HANDSHAKE_TRIES = 3;
const MAX_HANDSHAKES_PER_SEND = 2;
/** Go `RetryInterval()`. */
const RETRY_INTERVAL_MS = 1_000;
/** Don't start a request with less time than this left: a message living under a second can
 *  round down to an expiry the car already counts as past. */
const MIN_REQUEST_MS = 2_000;
/** A command's lifetime on the car: min(time left, 10 s) (spec §4.2 [TeslaLink]). */
const MAX_LIFETIME_MS = 10_000;
const ID_BYTES = 16;
const NONCE_BYTES = 12;

const F = um.MessageFault_E;
/** Faults after which a handshake is sent again: the car was busy, slow or had an internal error,
 *  and a handshake changes nothing on it. A command is only resent after BUSY for certain (TIMEOUT
 *  and INTERNAL are read in readCommandReply). */
const HANDSHAKE_RETRY_FAULTS = new Set<number>([F.MESSAGEFAULT_ERROR_BUSY, F.MESSAGEFAULT_ERROR_TIMEOUT, F.MESSAGEFAULT_ERROR_INTERNAL]);
/** The message didn't match the car's session, so the car turned it away while checking it:
 *  resync (from the reply's session info, or by a new handshake) and send a new message. */
const SYNC_FAULTS = new Set<number>([
  F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE, F.MESSAGEFAULT_ERROR_INVALID_TOKEN_OR_COUNTER, F.MESSAGEFAULT_ERROR_INCORRECT_EPOCH,
  F.MESSAGEFAULT_ERROR_TIME_EXPIRED, F.MESSAGEFAULT_ERROR_TIME_TO_LIVE_TOO_LONG,
]);

/** MessageFault_E in plain words. */
const FAULT_WORDS: Record<number, string> = {
  [F.MESSAGEFAULT_ERROR_BUSY]: "the car was busy",
  [F.MESSAGEFAULT_ERROR_TIMEOUT]: "a part of the car didn't respond in time",
  [F.MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID]: "the car doesn't know TeslaLink's key",
  [F.MESSAGEFAULT_ERROR_INACTIVE_KEY]: "TeslaLink's key is inactive on this car",
  [F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE]: "the car didn't accept the message's signature",
  [F.MESSAGEFAULT_ERROR_INVALID_TOKEN_OR_COUNTER]: "the message's counter was out of step with the car",
  [F.MESSAGEFAULT_ERROR_INSUFFICIENT_PRIVILEGES]: "TeslaLink's key isn't allowed to do that on this car",
  [F.MESSAGEFAULT_ERROR_INVALID_DOMAINS]: "the message went to the wrong part of the car",
  [F.MESSAGEFAULT_ERROR_INVALID_COMMAND]: "the car didn't recognise the command",
  [F.MESSAGEFAULT_ERROR_DECODING]: "the car couldn't decode the message",
  [F.MESSAGEFAULT_ERROR_INTERNAL]: "the car had an internal error",
  [F.MESSAGEFAULT_ERROR_WRONG_PERSONALIZATION]: "the message was made for a different car",
  [F.MESSAGEFAULT_ERROR_BAD_PARAMETER]: "the car rejected one of the message's values",
  [F.MESSAGEFAULT_ERROR_KEYCHAIN_IS_FULL]: "the car's key list is full",
  [F.MESSAGEFAULT_ERROR_INCORRECT_EPOCH]: "the car's session had changed (it may have restarted)",
  [F.MESSAGEFAULT_ERROR_IV_INCORRECT_LENGTH]: "the message's nonce had the wrong length",
  [F.MESSAGEFAULT_ERROR_TIME_EXPIRED]: "the message had expired by the car's clock",
  [F.MESSAGEFAULT_ERROR_NOT_PROVISIONED_WITH_IDENTITY]: "the car isn't set up to check keys",
  [F.MESSAGEFAULT_ERROR_COULD_NOT_HASH_METADATA]: "the car couldn't check the message",
  [F.MESSAGEFAULT_ERROR_TIME_TO_LIVE_TOO_LONG]: "the message was set to live too long",
  [F.MESSAGEFAULT_ERROR_REMOTE_ACCESS_DISABLED]: "remote access is turned off on this car",
  [F.MESSAGEFAULT_ERROR_REMOTE_SERVICE_ACCESS_DISABLED]: "remote service access is turned off on this car",
  [F.MESSAGEFAULT_ERROR_COMMAND_REQUIRES_ACCOUNT_CREDENTIALS]: "the car wants this command sent with account credentials",
  [F.MESSAGEFAULT_ERROR_REQUEST_MTU_EXCEEDED]: "the message was too large for the car",
  [F.MESSAGEFAULT_ERROR_RESPONSE_MTU_EXCEEDED]: "the car's answer was too large to send back",
  [F.MESSAGEFAULT_ERROR_REPEATED_COUNTER]: "the car had already seen this message's counter",
  [F.MESSAGEFAULT_ERROR_INVALID_KEY_HANDLE]: "the message named an unknown key handle",
  [F.MESSAGEFAULT_ERROR_REQUIRES_RESPONSE_ENCRYPTION]: "the car wants its answers encrypted",
};
const faultWords = (fault: number) => FAULT_WORDS[fault] ?? `the car reported fault ${fault}`;

const NOT_PAIRED = "This car doesn't have TeslaLink's key yet. Add it with the pairing link, then try again.";
const ASLEEP = "The car is asleep. Wake it, then try again.";
const UNENCRYPTED = "The car's answer wasn't encrypted (older car software), so this relies on Tesla's server reporting it truthfully.";

// ---- reading a command's reply (spec §5) ---------------------------------------------------------

/** What to do after a reply: report it, or send a new message (after a new handshake when the
 *  session couldn't be corrected from the reply). `didNotRun` on a retry: the car verifiably didn't
 *  act on the message (it turned it away while checking it, or was busy); false when it may have
 *  (its internal error), and then send() doesn't resend a command that toggles. */
export type ReplyVerdict =
  | { kind: "done"; outcome: CommandOutcome; detail: string }
  | { kind: "retry"; reason: string; rehandshake: boolean; didNotRun: boolean };

export interface ReplyReading {
  verdict: ReplyVerdict;
  /** The session moved on by verified session info in the reply; the caller stores it. */
  session?: SessionState;
  /** The domain's answer: decrypted, or as sent when the car didn't encrypt it. */
  plaintext?: Uint8Array;
}

/** Reads the car's reply to a command, in Go's order (dispatcher.process, then trySend, then the
 *  domain's answer). `session` is the one the command was signed with (its counter the one spent);
 *  `requestId` is the id the signature produced, which the reply's encryption binds. Pure: storing
 *  the new session and retrying are the caller's. */
export function readCommandReply(reply: um.RoutableMessage, ctx: {
  app: AppKey; vin: string; session: SessionState; sent: SentMessage; requestId: Uint8Array; timing: Timing;
}): ReplyReading {
  let session: SessionState | undefined;
  const out = (verdict: ReplyVerdict, plaintext?: Uint8Array): ReplyReading => ({ verdict, ...(session ? { session } : {}), ...(plaintext ? { plaintext } : {}) });
  const maybe = (why: string) => out({ kind: "done", outcome: "maybe", detail: `${why}, so the command may or may not have run.` });
  const notPaired = () => out({ kind: "done", outcome: "not_paired", detail: NOT_PAIRED });

  // 1. Is it the answer to this message? Go drops anything else and times out.
  const mismatch = replyMismatch(reply, ctx.sent);
  if (mismatch) return maybe(`TeslaLink couldn't match the car's answer to the command (${mismatch})`);

  // 2. Fresh session info, verified, before the fault is looked at (Go checkForSessionUpdate), so
  //    the next message is signed with what the car expects. Untagged or stale info is ignored.
  let resynced = false;
  if (reply.payload.case === "sessionInfo") {
    const check = checkSessionInfo(reply, { app: ctx.app, vin: ctx.vin, timing: ctx.timing, expectedPublicKey: ctx.session.vehiclePublicKey });
    if (check.ok) {
      const update = updateSession(ctx.session, check.info, ctx.timing.receivedAtMs);
      if (update.kind === "updated") {
        session = update.session;
        resynced = true;
      }
    } else if (check.notPaired) {
      return notPaired();
    }
  }

  // 3. Decrypt the domain's answer, bound to this request's id and the reply's own fault and flags.
  const fault = faultOf(reply);
  let plaintext: Uint8Array = reply.payload.case === "protobufMessageAsBytes" ? reply.payload.value : new Uint8Array(0);
  let encrypted = false;
  const sigType = reply.subSigData.case === "signatureData" ? reply.subSigData.value.sigType : undefined;
  if (sigType?.case === "AESGCMResponseData") {
    const r = sigType.value;
    try {
      plaintext = decryptResponse({
        K: sharedKey(ctx.app, ctx.session.vehiclePublicKey), vin: ctx.vin, domain: ctx.sent.domain, counter: r.counter,
        flags: reply.flags, requestId: ctx.requestId, fault, nonce: r.nonce, ciphertext: plaintext, tag: r.tag,
      });
      encrypted = true;
    } catch (e) {
      if (e instanceof ResponseDecryptError) return maybe("TeslaLink couldn't verify the car's answer");
      throw e;
    }
  }

  // 4. The envelope's status (Go protocol.GetError).
  if (fault === F.MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID) return notPaired();
  if (fault === F.MESSAGEFAULT_ERROR_BUSY) return out({ kind: "retry", reason: faultWords(fault), rehandshake: false, didNotRun: true });
  // Go retries INTERNAL, but the car may have acted before it failed: send() decides.
  if (fault === F.MESSAGEFAULT_ERROR_INTERNAL) return out({ kind: "retry", reason: faultWords(fault), rehandshake: false, didNotRun: false });
  // Go retries TIMEOUT too, but a part of the car that didn't answer in time may still have acted.
  if (fault === F.MESSAGEFAULT_ERROR_TIMEOUT) return maybe(capitalise(faultWords(fault)));
  if (SYNC_FAULTS.has(fault)) return out({ kind: "retry", reason: faultWords(fault), rehandshake: !resynced, didNotRun: true });
  // RESPONSE_MTU_EXCEEDED: it ran but the answer was lost. REPEATED_COUNTER: this copy was turned
  // away, but only because a copy of the same message already arrived, which may have run.
  if (fault === F.MESSAGEFAULT_ERROR_RESPONSE_MTU_EXCEEDED || fault === F.MESSAGEFAULT_ERROR_REPEATED_COUNTER) return maybe(capitalise(faultWords(fault)));
  if (fault !== 0) return out({ kind: "done", outcome: "error", detail: `The car turned the command away: ${faultWords(fault)}.` });
  // Session info without a fault isn't an answer to a command. Go would carry on and call the empty
  // payload a success; TeslaLink doesn't claim one it can't see.
  if (reply.payload.case === "sessionInfo") return maybe("The car answered with session details instead of a result");
  const operation = reply.signedMessageStatus?.operationStatus ?? um.OperationStatus_E.OPERATIONSTATUS_OK;
  if (operation === um.OperationStatus_E.OPERATIONSTATUS_WAIT) return out({ kind: "retry", reason: "the car was busy", rehandshake: false, didNotRun: true });
  // ERROR without a fault carries on to the domain's answer, as in Go.
  if (operation !== um.OperationStatus_E.OPERATIONSTATUS_OK && operation !== um.OperationStatus_E.OPERATIONSTATUS_ERROR) {
    return out({ kind: "done", outcome: "error", detail: `The car sent a status TeslaLink doesn't know (${operation}).` });
  }

  // 5. The domain's own answer.
  const answer = ctx.sent.domain === 2 ? parseVcsecResponse(plaintext) : parseInfotainmentResponse(plaintext);
  switch (answer.kind) {
    case "ok": return out({ kind: "done", outcome: "ok", detail: encrypted ? "" : UNENCRYPTED }, plaintext);
    case "failed": return out({ kind: "done", outcome: "failed", detail: `The car refused: ${answer.reason}.` }, plaintext);
    case "busy": return out({ kind: "retry", reason: "the car was busy", rehandshake: false, didNotRun: true }, plaintext);
    case "unverified": return { ...maybe(`The car's answer was unclear (${answer.reason})`), plaintext };
  }
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ---- the client ----------------------------------------------------------------------------------

type HandshakeRun = { ok: true; session: SessionState; requests: number } | { ok: false; result: CommandResult; requests: number };

/** One attempt's result: done (report it), retry (send a new message; `didNotRun` as in
 *  ReplyVerdict), or not sent at all. */
type Attempt =
  | { kind: "done"; outcome: CommandOutcome; detail: string; method: "hmac" | "detached" }
  | { kind: "retry"; reason: string; rehandshake: boolean; didNotRun: boolean; method: "hmac" | "detached" }
  | { kind: "not_sent"; result?: CommandResult }
  /** Too little time left to send a message. */
  | { kind: "no_time" };

export class CommandClient {
  private readonly vin: string;
  private readonly appKey: AppKey;
  private readonly store: SessionStore;
  private readonly transport: Transport;
  private readonly now: () => number;
  private readonly randomBytes: RandomBytes;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(o: CommandClientOptions) {
    this.vin = o.vin;
    this.appKey = o.appKey;
    this.store = o.store;
    this.transport = o.transport;
    this.now = o.now ?? Date.now;
    this.randomBytes = o.randomBytes ?? ((n) => crypto.randomBytes(n));
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** A fresh handshake with one domain, stored as its session. Used by "Check connection", which
   *  proves the car knows TeslaLink's key without changing anything on it. `deadline` is an
   *  absolute time on the client's clock. */
  async handshake(domain: 2 | 3, deadline: number): Promise<{ ok: true; session: SessionState } | { ok: false; result: CommandResult }> {
    const run = await this.runHandshake(domain, deadline, MAX_HANDSHAKE_TRIES);
    return run.ok ? { ok: true, session: run.session } : { ok: false, result: run.result };
  }

  /** Sends one command (from buildCommand, with its `toggles` flag) and reports what happened. A
   *  command that toggles is never sent a second time unless the car verifiably didn't act on the
   *  first. `deadline` is an absolute time on the client's clock covering handshakes, retries and
   *  replies. */
  async send(cmd: { domain: 2 | 3; payload: Uint8Array; toggles: boolean }, deadline: number): Promise<CommandResult> {
    const { domain } = cmd;
    let attempts = 0;
    let method: "hmac" | "detached" | undefined;
    let handshakesLeft = MAX_HANDSHAKES_PER_SEND;
    /** Why the last message was turned away, when it was. */
    let lastReason: string | null = null;
    /** Why an earlier message may have run although the car asked for a new one (its internal
     *  error); from then on, an ending that would say the command didn't run says "maybe". */
    let mayHaveRun: string | null = null;
    /** The session last spent from, kept when it's dropped for a new handshake, so the new
     *  session's counter doesn't fall back below a counter already used. */
    let floor: SessionState | null = null;
    const result = (outcome: CommandOutcome, detail: string): CommandResult => {
      if (mayHaveRun !== null && outcome !== "ok" && outcome !== "failed" && outcome !== "maybe") {
        return { outcome: "maybe", detail: `${capitalise(mayHaveRun)}, so the command may or may not have run.`, ...(method ? { method } : {}), attempts };
      }
      return { outcome, detail, ...(method ? { method } : {}), attempts };
    };

    while (attempts < MAX_ATTEMPTS) {
      if (lastReason !== null) {
        if (deadline - this.now() < RETRY_INTERVAL_MS + MIN_REQUEST_MS) break;
        await this.sleep(RETRY_INTERVAL_MS);
      }

      let session: SessionState | null;
      try {
        session = await this.store.get(domain);
      } catch {
        return result("error", "TeslaLink couldn't read the car's session.");
      }
      if (session && (!sessionLooksValid(session) || counterExhausted(session))) session = null;
      if (!session) {
        if (handshakesLeft <= 0) break;
        const run = await this.runHandshake(domain, deadline, handshakesLeft, floor);
        handshakesLeft -= run.requests;
        if (!run.ok) return result(run.result.outcome, run.result.detail);
        session = run.session;
        if (counterExhausted(session)) return result("error", "The car's message counter has run out; it needs to restart before it takes commands.");
      }

      const a = await this.attempt(session, cmd, deadline);
      if (a.kind === "no_time") break;
      if (a.kind === "not_sent") {
        if (a.result) return result(a.result.outcome, a.result.detail);
        // The session can't give a valid expiry (it's very old): hand-shake again, then try.
        floor = session;
        await this.store.drop(domain).catch(() => undefined);
        lastReason = lastReason ?? "the car's session was out of date";
        continue;
      }
      attempts++;
      method = a.method;
      if (a.kind === "done") return result(a.outcome, a.detail);
      if (!a.didNotRun) {
        // The car may have acted on it: a command that toggles is never sent again, since a second
        // honk or trunk MOVE could undo the first.
        if (cmd.toggles) return result("maybe", `${capitalise(a.reason)}, so the command may or may not have run.`);
        mayHaveRun ??= a.reason;
      }
      lastReason = a.reason;
      if (a.rehandshake) {
        try {
          floor = await this.store.get(domain);
          await this.store.drop(domain);
        } catch {
          return result("error", "TeslaLink couldn't reset the car's session.");
        }
      }
    }
    if (lastReason === null) return result("error", "Ran out of time before the command could be sent.");
    return result("error", `${capitalise(lastReason)}, so the command didn't run. Try again in a moment.`);
  }

  /** Handshake requests until one succeeds, fails for good, or `maxTries` is used up. A busy or
   *  slow car (BUSY, TIMEOUT, INTERNAL), a server that couldn't be reached and one that timed out
   *  waiting for the car are tried again: a handshake changes nothing on the car, though each
   *  request is billed. */
  private async runHandshake(domain: 2 | 3, deadline: number, maxTries: number, floor: SessionState | null = null): Promise<HandshakeRun> {
    let requests = 0;
    let lastReason: string | null = null;
    const fail = (outcome: CommandOutcome, detail: string): HandshakeRun => ({ ok: false, result: { outcome, detail, attempts: requests }, requests });

    while (requests < maxTries) {
      if (lastReason !== null) {
        if (deadline - this.now() < RETRY_INTERVAL_MS + MIN_REQUEST_MS) break;
        await this.sleep(RETRY_INTERVAL_MS);
      }
      if (deadline - this.now() < MIN_REQUEST_MS) break;

      const { bytes, sent } = handshakeRequest(domain, this.appKey.publicKey, this.randomBytes);
      const sentAtMs = this.now();
      requests++;
      const res = await this.transport.send(bytes, { signal: this.signalFor(deadline) });
      const timing = { sentAtMs, receivedAtMs: this.now() };
      if (res.kind === "retry" || res.kind === "relay_timeout") {
        lastReason = res.detail;
        continue;
      }
      if (res.kind !== "reply") {
        const failure = transportFailure(res, false);
        return fail(failure.outcome, failure.detail);
      }
      const reply = decodeReply(res.bytes);
      if (!reply) return fail("error", "The car's answer to the handshake couldn't be read.");
      const read = readHandshakeReply(reply, { app: this.appKey, vin: this.vin, sent, timing });
      switch (read.kind) {
        case "not_paired": return fail("not_paired", NOT_PAIRED);
        case "invalid": return fail("error", `TeslaLink couldn't verify the car's handshake: ${read.reason}.`);
        case "fault":
          if (HANDSHAKE_RETRY_FAULTS.has(read.fault)) {
            lastReason = faultWords(read.fault);
            continue;
          }
          return fail("error", `The car turned the handshake away: ${faultWords(read.fault)}.`);
        case "ok": {
          let session = read.session;
          try {
            // Never go back to a lower counter in the same session: a counter already spent may
            // still be on its way to the car, and any higher one is accepted. `floor` is the
            // session send() dropped to get here.
            const prior = (await this.store.get(domain)) ?? floor;
            if (prior && Buffer.from(prior.vehiclePublicKey).equals(session.vehiclePublicKey) && Buffer.from(prior.epoch).equals(session.epoch) && prior.counter > session.counter) {
              session = { ...session, counter: prior.counter };
            }
            await this.store.put(session);
          } catch {
            return fail("error", "TeslaLink couldn't save the car's session.");
          }
          return { ok: true, session, requests };
        }
      }
    }
    if (lastReason === null) return fail("error", "Ran out of time before TeslaLink could reach the car.");
    return fail("error", `${capitalise(lastReason)}, so TeslaLink couldn't start a session with the car. Try again in a moment.`);
  }

  /** One command message: spend a counter, sign, send, read the answer. */
  private async attempt(stored: SessionState, cmd: { domain: 2 | 3; payload: Uint8Array }, deadline: number): Promise<Attempt> {
    const { domain, payload } = cmd;
    const now = this.now();
    if (deadline - now < MIN_REQUEST_MS) return { kind: "no_time" };
    const expiresAt = expiresAtFor(stored, now, Math.min(deadline - now, MAX_LIFETIME_MS));
    if (expiresAt === null) return { kind: "not_sent" };

    // Detached keeps the command's type readable for Fleet API's scope checks; it needs the domain
    // to support it and the command to split (VCSEC's lock and unlock are a bare varint: HMAC).
    const split = stored.supportsDetached ? splitPayload(payload, domain === 3 ? 2 : 1) : null;
    const method = split ? "detached" : "hmac";

    // Spend the counter before anything leaves: a lost reply or a crash can't make it be used twice.
    let counter: number;
    try {
      counter = await this.store.reserve(domain, stored);
    } catch {
      return { kind: "not_sent", result: { outcome: "error", detail: "TeslaLink couldn't reserve a message counter for the car.", attempts: 0 } };
    }
    const session: SessionState = { ...stored, counter };

    // Random bytes are drawn in this order: routing address, uuid, then (detached) nonce.
    const routingAddress = this.randomBytes(ID_BYTES);
    const uuid = this.randomBytes(ID_BYTES);
    const sent: SentMessage = { domain, routingAddress, uuid };
    const K = sharedKey(this.appKey, session.vehiclePublicKey);
    const input = { K, vin: this.vin, domain, epoch: session.epoch, counter, expiresAt, flags: ENCRYPT_RESPONSE, payload };

    let field10: Uint8Array;
    let sigType: SigType;
    let requestId: Uint8Array;
    if (split) {
      const d = signDetached({ ...input, nonce: this.randomBytes(NONCE_BYTES) });
      if (!d) return { kind: "not_sent", result: { outcome: "error", detail: "TeslaLink couldn't sign the command.", attempts: 0 } };
      field10 = d.ciphertext;
      requestId = d.requestId;
      sigType = { case: "AESGCMDetachedData", value: { nonce: d.nonce, counter, expiresAt, tag: d.tag, prefix: d.prefix } };
    } else {
      const h = signHmac(input);
      field10 = payload;
      requestId = h.requestId;
      sigType = { case: "HMACPersonalizedData", value: { epoch: session.epoch, counter, expiresAt, tag: h.tag } };
    }
    const message = create(um.RoutableMessageSchema, {
      toDestination: { subDestination: { case: "domain", value: domain } },
      fromDestination: { subDestination: { case: "routingAddress", value: routingAddress } },
      payload: { case: "protobufMessageAsBytes", value: field10 },
      subSigData: { case: "signatureData", value: signatureData(sigType, this.appKey.publicKey) },
      uuid,
      flags: ENCRYPT_RESPONSE,
    });

    const sentAtMs = this.now();
    const res = await this.transport.send(toBinary(um.RoutableMessageSchema, message), { signal: this.signalFor(deadline) });
    const timing = { sentAtMs, receivedAtMs: this.now() };
    if (res.kind !== "reply") {
      // Only a connection that never opened is certain not to have delivered it; a 408 from Tesla's
      // server (relay_timeout) may have, so it ends as maybe in transportFailure.
      if (res.kind === "retry") return { kind: "retry", reason: res.detail, rehandshake: false, didNotRun: true, method };
      return { kind: "done", ...transportFailure(res, true), method };
    }
    const reply = decodeReply(res.bytes);
    if (!reply) return { kind: "done", outcome: "maybe", detail: "The car's answer couldn't be read, so the command may or may not have run.", method };

    const read = readCommandReply(reply, { app: this.appKey, vin: this.vin, session, sent, requestId, timing });
    if (read.session) {
      try {
        await this.store.put(read.session);
      } catch {
        // The verdict stands; only the correction is lost, and the next message resyncs again.
        if (read.verdict.kind === "retry") {
          return read.verdict.didNotRun
            ? { kind: "done", outcome: "error", detail: `${capitalise(read.verdict.reason)}, and TeslaLink couldn't save the car's session.`, method }
            : { kind: "done", outcome: "maybe", detail: `${capitalise(read.verdict.reason)}, so the command may or may not have run.`, method };
        }
      }
    }
    return read.verdict.kind === "done"
      ? { kind: "done", outcome: read.verdict.outcome, detail: read.verdict.detail, method }
      : { kind: "retry", reason: read.verdict.reason, rehandshake: read.verdict.rehandshake, didNotRun: read.verdict.didNotRun, method };
  }

  /** Aborts a request when the command's deadline passes (the transport adds its own 10 s). */
  private signalFor(deadline: number): AbortSignal {
    return AbortSignal.timeout(Math.max(1, deadline - this.now()));
  }
}

/** The one signature a command carries (Signatures.SignatureData.sig_type). */
type SigType =
  | { case: "HMACPersonalizedData"; value: { epoch: Uint8Array; counter: number; expiresAt: number; tag: Uint8Array } }
  | { case: "AESGCMDetachedData"; value: { nonce: Uint8Array; counter: number; expiresAt: number; tag: Uint8Array; prefix: Uint8Array } };

/** SignatureData: TeslaLink's public key as the signer, and one signature. */
function signatureData(sigType: SigType, publicKey: Uint8Array) {
  return { signerIdentity: { identityType: { case: "publicKey" as const, value: publicKey } }, sigType };
}

/** A transport result other than a reply, as a command's outcome. `commandSent`: the message was a
 *  command (a 5xx or a 408 from Tesla's server then means it may have run); a handshake changes
 *  nothing on the car. */
function transportFailure(res: Exclude<TransportResult, { kind: "reply" }>, commandSent: boolean): { outcome: CommandOutcome; detail: string } {
  switch (res.kind) {
    case "asleep": return { outcome: "asleep", detail: ASLEEP };
    case "not_supported": return { outcome: "error", detail: "This car doesn't support signed commands." };
    case "rate_limited": return { outcome: "refused", detail: "Tesla's limit on commands for this car was reached. Try again in a minute." };
    case "forbidden": return { outcome: "refused", detail: `Tesla refused it: this account hasn't granted TeslaLink control access. Use Settings › Tesla accounts › Grant control access. (${res.detail})` };
    case "maybe":
    case "relay_timeout": return commandSent
      ? { outcome: "maybe", detail: `${res.detail}, so the command may or may not have run.` }
      : { outcome: "error", detail: `${res.detail}. Nothing was changed on the car.` };
    case "retry": return { outcome: "error", detail: `${res.detail}. Try again in a moment.` };
    case "error": return { outcome: "error", detail: res.detail };
  }
}
