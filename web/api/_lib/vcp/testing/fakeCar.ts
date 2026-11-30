// Ported from teslamotors/vehicle-command internal/authentication/verifier.go and window.go
// @ f7be19ab (Apache-2.0); modified: translated to TypeScript for TeslaLink, as a test double.
//
// A simulated car for tests, built from Tesla's reference verifier (spec §4.2), its faults (§6)
// and its replies (§5). It holds the §9.1 vehicle key, answers handshakes for both domains with
// correctly tagged session info (the challenge is the request's uuid), checks HMAC and detached
// commands (VIN, domain, epoch, expiry, flags, a 32-message sliding counter window), records what
// it ran, and answers with AES-GCM encrypted replies bound to the request's id. Knobs make it
// misbehave the ways a real car can. It is a Transport, so a CommandClient can talk to it directly;
// fleetFetchFor() puts Fleet API's HTTP layer in front of it for FleetTransport. Test-only: nothing
// in production imports this folder. Also here: an in-memory SessionStore.

import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import * as crypto from "node:crypto";
import * as cs from "../gen/car_server_pb.js";
import * as errs from "../gen/errors_pb.js";
import * as sig from "../gen/signatures_pb.js";
import * as um from "../gen/universal_message_pb.js";
import * as vcsec from "../gen/vcsec_pb.js";
import type { SessionStore } from "../client.js";
import { appKeyFromScalar, sharedKey, sessionInfoKey, type AppKey } from "../keys.js";
import type { SessionState } from "../session.js";
import { encryptResponse, openDetached, requestIdFor, SIG, sessionInfoTagFor, verifyHmac } from "../sign.js";
import type { Transport, TransportResult } from "../transport.js";

/** The spec's test VIN (§9.2). */
export const TEST_VIN = "5YJ30123456789ABC";
/** Tesla's protocol.md test scalars (§9.1): the vehicle's and the client's. */
export const VEHICLE_SCALAR = "344ee5b466a7cf1eeb12b6f50331db2e5ec5834ef5f4befcfd8cbe55c2528d70";
export const CLIENT_SCALAR = "2538cdc29a97c19c1e99a637d6cf4f8c970c118b56ede1e6323e6d162c4b30db";

/** Go `windowSize`. */
const WINDOW_SIZE = 32;
const MASK_64 = (1n << 64n) - 1n;
/** Go `maxSecondsWithoutCounter`. */
const MAX_SECONDS_WITHOUT_COUNTER = 30;

/** Go `updateSlidingWindow`: accepts a counter newer than the last one, or one of the 32 before it
 *  not seen yet. Returns the new (counter, window) and whether the counter was accepted. Shifts of
 *  64 or more give 0, as Go's uint64 shifts do. */
export function updateSlidingWindow(counter: number, window: bigint, newCounter: number): { counter: number; window: bigint; ok: boolean } {
  if (newCounter === counter) return { counter, window, ok: false };
  if (newCounter < counter) {
    const age = BigInt(counter - newCounter);
    if (age > BigInt(WINDOW_SIZE)) return { counter, window, ok: false };
    const bit = 1n << (age - 1n);
    if ((window & bit) !== 0n) return { counter, window, ok: false };
    return { counter, window: window | bit, ok: true };
  }
  const shift = BigInt(newCounter - counter);
  let next = shift >= 64n ? 0n : (window << shift) & MASK_64;
  if (shift - 1n < 64n) next |= (1n << (shift - 1n)) & MASK_64;
  return { counter: newCounter, window: next, ok: true };
}

/** Ways to make the car misbehave. "Once" knobs reset themselves after they fire. */
export interface FakeCarKnobs {
  /** TeslaLink's key isn't on the car: handshakes say KEY_NOT_ON_WHITELIST, commands UNKNOWN_KEY_ID. */
  notPaired: boolean;
  /** Fleet API says the car is offline (nothing reaches it). */
  asleep: boolean;
  /** Infotainment advertises AES_GCM_DETACHED in its session info (VCSEC never does). */
  supportsDetached: boolean;
  /** The next command gets MESSAGEFAULT_ERROR_BUSY. */
  busyOnce: boolean;
  /** Every command gets MESSAGEFAULT_ERROR_BUSY. */
  alwaysBusy: boolean;
  /** The next command gets MESSAGEFAULT_ERROR_INTERNAL, before it runs (checked before busy). */
  internalOnce: boolean;
  /** The car runs the next command, then answers MESSAGEFAULT_ERROR_TIMEOUT (a part of the car
   *  acted but didn't confirm in time). */
  timeoutAfterRunOnce: boolean;
  /** The next handshake is answered with this fault, e.g. MESSAGEFAULT_ERROR_TIMEOUT; 0 is off. */
  handshakeFaultOnce: number;
  /** How far invalidSignatureOnce moves the car's counter (default 40: past the 32-message window,
   *  so a client that kept its stale counter fails again). */
  desyncCounterJump: number;
  /** The next command gets INVALID_SIGNATURE after the car's counter jumps past the window. The
   *  reply carries session info tagged with the failing message's uuid ("tagged"), session info
   *  with a broken tag ("bad_tag"), or none ("none"). true means "tagged". */
  invalidSignatureOnce: boolean | "tagged" | "bad_tag" | "none";
  /** The car restarts before the next command: new epoch, counter 0, clock 0. */
  epochChange: boolean;
  /** The car runs the command, then Tesla's server answers 500 (the reply is lost). */
  serverError: boolean;
  /** The car runs the next command, then Tesla's server gives up waiting for the reply: the
   *  transport result is relay_timeout, which fleetFetchFor turns into 408 {"error":"timeout"}. */
  relayTimeoutAfterRunOnce: boolean;
  /** Older firmware: replies aren't encrypted, and flags aren't checked. */
  unencryptedResponses: boolean;
  /** The domain refuses commands: a VCSEC GenericError name (e.g. "VEHICLE_NOT_IN_PARK") or
   *  Infotainment's plain_text (e.g. "already_set"). */
  domainFailure: string | null;
  /** The next VCSEC command gets commandStatus WAIT. */
  vcsecWaitOnce: boolean;
  /** Replies are encrypted with a broken tag, so they can't be verified. */
  tamperResponse: boolean;
}

const DEFAULT_KNOBS: FakeCarKnobs = {
  notPaired: false, asleep: false, supportsDetached: false, busyOnce: false, alwaysBusy: false, internalOnce: false, timeoutAfterRunOnce: false,
  handshakeFaultOnce: 0, invalidSignatureOnce: false, desyncCounterJump: 40, epochChange: false, serverError: false, relayTimeoutAfterRunOnce: false,
  unencryptedResponses: false, domainFailure: null, vcsecWaitOnce: false, tamperResponse: false,
};

/** A command the car ran, with the full payload it rebuilt. */
export interface Executed {
  domain: 2 | 3;
  payload: Buffer;
  method: "hmac" | "detached";
  counter: number;
}

/** Every message that reached the car, as it arrived. */
export interface Received {
  kind: "handshake" | "command" | "other";
  domain: number;
  uuid: string;
  routingAddress: string;
  flags: number;
  /** The car's clock (s) when it arrived. */
  clock: number;
  counter?: number;
  expiresAt?: number;
  method?: "hmac" | "detached";
  tag?: string;
  nonce?: string;
}

interface DomainState {
  epoch: Buffer;
  counter: number;
  window: bigint;
  /** When the domain's clock read `clockAtBoot`, on the shared clock. */
  bootMs: number;
  clockAtBoot: number;
  responseCounter: number;
}

const F = um.MessageFault_E;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a).equals(b);

export class FakeCar implements Transport {
  /** The car's own key (§9.1 v); both domains use it here. */
  readonly key: AppKey = appKeyFromScalar(VEHICLE_SCALAR);
  readonly knobs: FakeCarKnobs;
  readonly executed: Executed[] = [];
  readonly received: Received[] = [];
  readonly vin: string;
  private readonly pairedKey: Uint8Array;
  private readonly now: () => number;
  private readonly domains = new Map<2 | 3, DomainState>();

  constructor(o: { pairedKey: Uint8Array; vin?: string; now?: () => number; knobs?: Partial<FakeCarKnobs>; counter?: number; clock?: number }) {
    this.pairedKey = Buffer.from(o.pairedKey);
    this.vin = o.vin ?? TEST_VIN;
    this.now = o.now ?? Date.now;
    this.knobs = { ...DEFAULT_KNOBS, ...o.knobs };
    for (const d of [2, 3] as const) {
      this.domains.set(d, { epoch: crypto.randomBytes(16), counter: o.counter ?? 6, window: 0n, bootMs: this.now(), clockAtBoot: o.clock ?? 2650, responseCounter: 0 });
    }
  }

  /** A domain's session state, for assertions. */
  state(domain: 2 | 3): Readonly<DomainState> {
    return this.domain(domain);
  }

  /** The domain's clock in seconds. */
  clock(domain: 2 | 3): number {
    const d = this.domain(domain);
    return d.clockAtBoot + Math.floor((this.now() - d.bootMs) / 1000);
  }

  /** Messages of one kind that reached the car. */
  messages(kind: Received["kind"]): Received[] {
    return this.received.filter((r) => r.kind === kind);
  }

  async send(routableMessage: Uint8Array, _opts: { signal: AbortSignal }): Promise<TransportResult> {
    let msg: um.RoutableMessage;
    try {
      msg = fromBinary(um.RoutableMessageSchema, routableMessage);
    } catch {
      return { kind: "maybe", detail: "the car couldn't decode the message" };
    }
    if (this.knobs.asleep) return { kind: "asleep" };
    const to = msg.toDestination?.subDestination;
    const from = msg.fromDestination?.subDestination;
    if (from?.case !== "routingAddress") return { kind: "maybe", detail: "no return address" };
    const routing = from.value;
    const domain = to?.case === "domain" && (to.value === 2 || to.value === 3) ? to.value : null;
    const entry: Received = {
      kind: msg.payload.case === "sessionInfoRequest" ? "handshake" : msg.payload.case === "protobufMessageAsBytes" ? "command" : "other",
      domain: to?.case === "domain" ? to.value : -1, uuid: hex(msg.uuid), routingAddress: hex(routing), flags: msg.flags, clock: domain ? this.clock(domain) : 0,
    };
    this.received.push(entry);
    if (!domain) return this.fault(msg, routing, um.Domain.BROADCAST, F.MESSAGEFAULT_ERROR_INVALID_DOMAINS);
    if (msg.payload.case === "sessionInfoRequest") return this.handshake(msg, routing, domain, msg.payload.value);
    if (msg.payload.case === "protobufMessageAsBytes") return this.command(msg, routing, domain, msg.payload.value, entry);
    return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_INVALID_COMMAND);
  }

  // ---- handshake ----

  private handshake(msg: um.RoutableMessage, routing: Uint8Array, domain: 2 | 3, req: um.SessionInfoRequest): TransportResult {
    if (this.knobs.handshakeFaultOnce) {
      const fault = this.knobs.handshakeFaultOnce;
      this.knobs.handshakeFaultOnce = 0;
      return this.fault(msg, routing, domain, fault);
    }
    let K: Buffer;
    try {
      K = sharedKey(this.key, req.publicKey);
    } catch {
      return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_BAD_PARAMETER);
    }
    const paired = !this.knobs.notPaired && same(req.publicKey, this.pairedKey);
    return this.withSessionInfo(msg, routing, domain, K, paired ? sig.Session_Info_Status.SESSION_INFO_STATUS_OK : sig.Session_Info_Status.SESSION_INFO_STATUS_KEY_NOT_ON_WHITELIST, {});
  }

  /** A reply carrying the domain's session info, tagged with the message's uuid as the challenge. */
  private withSessionInfo(msg: um.RoutableMessage, routing: Uint8Array, domain: 2 | 3, K: Uint8Array, status: sig.Session_Info_Status, extra: { fault?: number; badTag?: boolean }): TransportResult {
    const d = this.domain(domain);
    const info = toBinary(sig.SessionInfoSchema, create(sig.SessionInfoSchema, {
      counter: d.counter, publicKey: this.key.publicKey, epoch: d.epoch, clockTime: this.clock(domain), status,
      flags: domain === 3 && this.knobs.supportsDetached ? 1 << sig.SessionInfoFlags.SESSION_INFO_FLAG_SUPPORTS_DETACHED_ENCRYPTION : 0,
    }));
    const tag = sessionInfoTagFor(sessionInfoKey(K), this.vin, msg.uuid, info);
    if (extra.badTag) tag[0] ^= 1;
    return this.reply(msg, routing, domain, {
      payload: { case: "sessionInfo", value: info },
      subSigData: { case: "signatureData", value: { sigType: { case: "sessionInfoTag", value: { tag } } } },
      ...(extra.fault ? { signedMessageStatus: { operationStatus: um.OperationStatus_E.OPERATIONSTATUS_ERROR, signedMessageFault: extra.fault } } : {}),
    });
  }

  // ---- commands ----

  private command(msg: um.RoutableMessage, routing: Uint8Array, domain: 2 | 3, field10: Uint8Array, entry: Received): TransportResult {
    const knobs = this.knobs;
    const sd = msg.subSigData.case === "signatureData" ? msg.subSigData.value : undefined;
    const signer = sd?.signerIdentity?.identityType;
    if (!sd || signer?.case !== "publicKey") return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE);
    if (knobs.notPaired || !same(signer.value, this.pairedKey)) return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID);
    // Note what arrived before anything can turn it away.
    if (sd.sigType.case === "HMACPersonalizedData" || sd.sigType.case === "AESGCMDetachedData") {
      const v = sd.sigType.value;
      Object.assign(entry, { counter: v.counter, expiresAt: v.expiresAt, method: sd.sigType.case === "HMACPersonalizedData" ? "hmac" : "detached", tag: hex(v.tag) });
      if (sd.sigType.case === "AESGCMDetachedData") entry.nonce = hex(sd.sigType.value.nonce);
    }
    const K = sharedKey(this.key, this.pairedKey);
    const syncFault = (fault: number, extra: { badTag?: boolean } = {}) => this.withSessionInfo(msg, routing, domain, K, sig.Session_Info_Status.SESSION_INFO_STATUS_OK, { fault, ...extra });

    // Misbehaviour that comes before the checks.
    if (knobs.epochChange) {
      knobs.epochChange = false;
      this.domains.set(domain, { epoch: crypto.randomBytes(16), counter: 0, window: 0n, bootMs: this.now(), clockAtBoot: 0, responseCounter: 0 });
    }
    if (knobs.internalOnce) {
      knobs.internalOnce = false;
      return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_INTERNAL);
    }
    if (knobs.alwaysBusy || knobs.busyOnce) {
      knobs.busyOnce = false;
      return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_BUSY);
    }
    if (knobs.invalidSignatureOnce) {
      const mode = knobs.invalidSignatureOnce === true ? "tagged" : knobs.invalidSignatureOnce;
      knobs.invalidSignatureOnce = false;
      const d = this.domain(domain);
      d.counter += knobs.desyncCounterJump;
      d.window = 0n;
      if (mode === "none") return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE);
      return syncFault(F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE, { badTag: mode === "bad_tag" });
    }

    // The reference verifier: signature (with VIN, domain, epoch, expiry, counter, flags), then
    // expiry, lifetime and the counter window.
    const d = this.domain(domain);
    const flags = msg.flags;
    let payload: Buffer;
    let counter: number;
    let expiresAt: number;
    let requestId: Buffer;
    let method: "hmac" | "detached";
    const sigType = sd.sigType;
    if (sigType.case === "HMACPersonalizedData") {
      const h = sigType.value;
      if (!same(h.epoch, d.epoch)) return syncFault(F.MESSAGEFAULT_ERROR_INCORRECT_EPOCH);
      if (!verifyHmac({ K, vin: this.vin, domain, epoch: h.epoch, counter: h.counter, expiresAt: h.expiresAt, flags, payload: field10 }, h.tag)) return syncFault(F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE);
      ({ counter, expiresAt } = h);
      payload = Buffer.from(field10);
      requestId = requestIdFor(SIG.HMAC_PERSONALIZED, domain, h.tag);
      method = "hmac";
    } else if (sigType.case === "AESGCMDetachedData") {
      const g = sigType.value;
      const opened = openDetached({ K, vin: this.vin, domain, epoch: d.epoch, counter: g.counter, expiresAt: g.expiresAt, flags, nonce: g.nonce, ciphertext: field10, tag: g.tag, prefix: g.prefix });
      if (!opened) return syncFault(F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE);
      ({ counter, expiresAt } = g);
      payload = opened;
      requestId = requestIdFor(SIG.AES_GCM_DETACHED, domain, g.tag);
      method = "detached";
    } else {
      return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE);
    }
    const clock = this.clock(domain);
    if (expiresAt !== 0 && expiresAt < clock) return syncFault(F.MESSAGEFAULT_ERROR_TIME_EXPIRED);
    if ((counter === 0 || counter < d.counter) && expiresAt - clock > MAX_SECONDS_WITHOUT_COUNTER) return syncFault(F.MESSAGEFAULT_ERROR_TIME_TO_LIVE_TOO_LONG);
    if (!knobs.unencryptedResponses && !(flags & (1 << um.Flags.FLAG_ENCRYPT_RESPONSE))) return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_REQUIRES_RESPONSE_ENCRYPTION);
    const w = updateSlidingWindow(d.counter, d.window, counter);
    if (!w.ok) return syncFault(F.MESSAGEFAULT_ERROR_INVALID_TOKEN_OR_COUNTER);
    d.counter = w.counter;
    d.window = w.window;

    // The domain's answer.
    let answer: Uint8Array;
    if (domain === 2 && knobs.vcsecWaitOnce) {
      knobs.vcsecWaitOnce = false;
      answer = toBinary(vcsec.FromVCSECMessageSchema, create(vcsec.FromVCSECMessageSchema, {
        subMessage: { case: "commandStatus", value: { operationStatus: vcsec.OperationStatus_E.OPERATIONSTATUS_WAIT } },
      }));
    } else if (knobs.domainFailure) {
      answer = domain === 2
        ? toBinary(vcsec.FromVCSECMessageSchema, create(vcsec.FromVCSECMessageSchema, {
          subMessage: { case: "nominalError", value: { genericError: genericError(knobs.domainFailure) } },
        }))
        : toBinary(cs.ResponseSchema, create(cs.ResponseSchema, {
          actionStatus: { result: cs.OperationStatus_E.OPERATIONSTATUS_ERROR, resultReason: { reason: { case: "plainText", value: knobs.domainFailure } } },
        }));
    } else {
      this.executed.push({ domain, payload, method, counter });
      if (knobs.timeoutAfterRunOnce) {
        knobs.timeoutAfterRunOnce = false;
        return this.fault(msg, routing, domain, F.MESSAGEFAULT_ERROR_TIMEOUT);
      }
      // VCSEC: "an empty message indicates success". Infotainment: actionStatus OK.
      answer = domain === 2 ? new Uint8Array(0) : toBinary(cs.ResponseSchema, create(cs.ResponseSchema, { actionStatus: { result: cs.OperationStatus_E.OPERATIONSTATUS_OK } }));
    }
    if (knobs.serverError) return { kind: "maybe", detail: "Tesla's server answered 500" };
    if (knobs.relayTimeoutAfterRunOnce) {
      knobs.relayTimeoutAfterRunOnce = false;
      return { kind: "relay_timeout", detail: "Tesla's server timed out waiting for the car" };
    }
    if (knobs.unencryptedResponses) return this.reply(msg, routing, domain, { payload: { case: "protobufMessageAsBytes", value: answer } });

    d.responseCounter++;
    const nonce = crypto.randomBytes(12);
    const { ciphertext, tag } = encryptResponse({ K, vin: this.vin, domain, counter: d.responseCounter, flags: 0, requestId, fault: 0, nonce, plaintext: answer });
    if (knobs.tamperResponse) tag[0] ^= 1;
    return this.reply(msg, routing, domain, {
      payload: { case: "protobufMessageAsBytes", value: ciphertext },
      subSigData: { case: "signatureData", value: { sigType: { case: "AESGCMResponseData", value: { nonce, counter: d.responseCounter, tag } } } },
    });
  }

  // ---- replies ----

  /** A bare fault, with no session info (sync faults go through withSessionInfo instead). */
  private fault(msg: um.RoutableMessage, routing: Uint8Array, domain: number, fault: number): TransportResult {
    return this.reply(msg, routing, domain, {
      signedMessageStatus: { operationStatus: um.OperationStatus_E.OPERATIONSTATUS_ERROR, signedMessageFault: fault },
    });
  }

  /** The reply envelope: from the domain, to the sender's routing address, request_uuid = its uuid. */
  private reply(msg: um.RoutableMessage, routing: Uint8Array, domain: number, fields: MessageInitShape<typeof um.RoutableMessageSchema>): TransportResult {
    const message = create(um.RoutableMessageSchema, fields);
    message.toDestination = create(um.DestinationSchema, { subDestination: { case: "routingAddress", value: routing } });
    message.fromDestination = create(um.DestinationSchema, { subDestination: { case: "domain", value: domain } });
    message.requestUuid = msg.uuid;
    return { kind: "reply", bytes: toBinary(um.RoutableMessageSchema, message) };
  }

  private domain(domain: 2 | 3): DomainState {
    const d = this.domains.get(domain);
    if (!d) throw new Error(`no domain ${domain}`);
    return d;
  }
}

function genericError(name: string): errs.GenericError_E {
  const code = (errs.GenericError_E as unknown as Record<string, number>)[`GENERICERROR_${name}`];
  if (code === undefined) throw new Error(`unknown GenericError ${name}`);
  return code;
}

/** Fleet API in front of a fake car, for FleetTransport: signed_command posts reach the car, and its
 *  results come back as Fleet API's statuses (asleep → 408 "vehicle is offline", lost reply → 500,
 *  timed out waiting for the car → 408 "timeout"). */
export function fleetFetchFor(car: FakeCar): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { routable_message: string };
    const result = await car.send(Buffer.from(body.routable_message, "base64"), { signal: init?.signal ?? new AbortController().signal });
    switch (result.kind) {
      case "reply": return Response.json({ response: Buffer.from(result.bytes).toString("base64") });
      case "asleep": return Response.json({ response: null, error: "vehicle is offline or asleep", error_description: "" }, { status: 408 });
      case "maybe": return new Response("Internal Server Error", { status: 500 });
      case "relay_timeout": return Response.json({ response: null, error: "timeout", error_description: "" }, { status: 408 });
      default: return new Response("Bad Request", { status: 400 });
    }
  }) as typeof fetch;
}

/** Sessions in memory, with the same contract as PgSessionStore. `events` lists what happened, in
 *  order, so tests can check the counter was spent before a message went out. */
export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<2 | 3, SessionState>();
  readonly events: string[] = [];

  /** The stored session as it stands (a copy). */
  peek(domain: 2 | 3): SessionState | null {
    const s = this.sessions.get(domain);
    return s ? copy(s) : null;
  }

  async get(domain: 2 | 3): Promise<SessionState | null> {
    return this.peek(domain);
  }

  async put(s: SessionState): Promise<void> {
    this.events.push(`put ${s.domain} ${s.counter}`);
    this.sessions.set(s.domain, copy(s));
  }

  async drop(domain: 2 | 3): Promise<void> {
    this.events.push(`drop ${domain}`);
    this.sessions.delete(domain);
  }

  async reserve(domain: 2 | 3, s: SessionState): Promise<number> {
    const cur = this.sessions.get(domain);
    if (!cur || !same(cur.epoch, s.epoch)) throw new Error("the command session changed");
    cur.counter = Math.max(cur.counter, s.counter) + 1;
    this.events.push(`reserve ${domain} ${cur.counter}`);
    return cur.counter;
  }
}

const copy = (s: SessionState): SessionState => ({ ...s, vehiclePublicKey: Buffer.from(s.vehiclePublicKey), epoch: Buffer.from(s.epoch) });
