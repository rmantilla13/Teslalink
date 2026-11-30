// Ported from teslamotors/vehicle-command internal/authentication/signer.go, peer.go, verifier.go
// and native.go @ f7be19ab (Apache-2.0); modified: translated to TypeScript for TeslaLink.
//
// Signing commands and opening the car's replies, given a session's K (keys.ts) and state. Three
// request methods: HMAC_PERSONALIZED (the command travels in plaintext with a 32-byte HMAC),
// AES_GCM_DETACHED (the command's type stays readable so Fleet API can check OAuth scopes, its
// parameters are encrypted) and AES_GCM_PERSONALIZED (fully encrypted; the BLE method, kept for
// Tesla's documented vector and the simulated car). Replies are AES-GCM encrypted against the
// request's id. Also here: the session-info tag check, and the car-side mirrors that tests use.
// Counters, expiry and session storage belong to the caller; nothing here logs.

import * as crypto from "node:crypto";
import { commandAuthKey } from "./keys.js";
import { Metadata, TAG } from "./metadata.js";

/** Signatures.SignatureType values used on the wire and in metadata. HMAC (6) only tags session info. */
export const SIG = {
  AES_GCM_PERSONALIZED: 5,
  HMAC: 6,
  HMAC_PERSONALIZED: 8,
  AES_GCM_RESPONSE: 9,
  AES_GCM_DETACHED: 10,
} as const;

/** Everything a command signature covers besides the envelope. `counter` is the value to send
 *  (already incremented); `expiresAt` is seconds on the car's session clock; `flags` is the
 *  RoutableMessage.flags the envelope will carry (2 = encrypt the reply). */
export interface SignInput {
  K: Uint8Array;
  vin: string;
  domain: 2 | 3;
  epoch: Uint8Array;
  counter: number;
  expiresAt: number;
  flags: number;
  payload: Uint8Array;
}

/** The same, for checks that work on received ciphertext rather than the plaintext payload. */
export type VerifyInput = Omit<SignInput, "payload">;

/** What the car's reply metadata binds: its own from-domain, counter and flags, our request id
 *  and the fault it reports. */
export interface ResponseInput {
  vin: string;
  domain: number;
  counter: number;
  flags: number;
  requestId: Uint8Array;
  fault: number;
}

/** The car's encrypted reply couldn't be opened: wrong nonce length, wrong tag length, or it
 *  failed authentication. The command's outcome is then unknown. */
export class ResponseDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResponseDecryptError";
  }
}

const DOMAIN_VCSEC = 2;
const DOMAIN_INFOTAINMENT = 3;
const KEY_BYTES = 16;
const EPOCH_BYTES = 16;
const NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
/** Go `epochLength`: a signer refuses an expiry more than 2^30 s into the session. */
const MAX_EXPIRES_AT = 2 ** 30;
/** Largest protobuf field number. */
const MAX_FIELD_NUMBER = 2 ** 29 - 1;
/** Protobuf wire type 2: length-delimited (bytes, strings, sub-messages). */
const WIRE_BYTES = 2;
const EMPTY = Buffer.alloc(0);

// ---- input checks -------------------------------------------------------------------------------

function checkKey(K: Uint8Array) {
  if (K.length !== KEY_BYTES) throw new Error(`session key must be ${KEY_BYTES} bytes`);
}

function checkDomain(domain: number): asserts domain is 2 | 3 {
  if (domain !== DOMAIN_VCSEC && domain !== DOMAIN_INFOTAINMENT) throw new Error(`commands can only be signed for domain 2 (VCSEC) or 3 (Infotainment), not ${domain}`);
}

/** The VIN as metadata bytes. Go uses []byte(vin); restricting to printable ASCII keeps that exact. */
function vinBytes(vin: string): Buffer {
  if (!/^[\x20-\x7e]+$/.test(vin)) throw new Error("VIN must be non-empty printable ASCII");
  return Buffer.from(vin, "latin1");
}

function checkSession(i: VerifyInput) {
  checkKey(i.K);
  checkDomain(i.domain);
  if (i.epoch.length !== EPOCH_BYTES) throw new Error(`epoch must be ${EPOCH_BYTES} bytes`);
}

/** Signing-side bounds on top of checkSession. Counter rollover (0xFFFFFFFF) is the session
 *  layer's to catch, since it owns the stored counter. */
function checkSigning(i: VerifyInput) {
  checkSession(i);
  if (!Number.isInteger(i.expiresAt) || i.expiresAt < 0 || i.expiresAt > MAX_EXPIRES_AT) throw new Error(`expiresAt ${i.expiresAt} is outside 0..2^30`);
}

// ---- metadata -----------------------------------------------------------------------------------

/** Request metadata M (Go `extractMetadata`): type, domain, VIN, epoch, expiry, counter, then the
 *  flags only when non-zero ("for backwards compatibility"), then the prefix for detached. */
export function commandMetadata(i: Omit<VerifyInput, "K">, sigType: number, prefix?: Uint8Array): Metadata {
  checkDomain(i.domain);
  const m = new Metadata()
    .add(TAG.SIGNATURE_TYPE, Buffer.from([sigType]))
    .add(TAG.DOMAIN, Buffer.from([i.domain]))
    .add(TAG.PERSONALIZATION, vinBytes(i.vin))
    .add(TAG.EPOCH, i.epoch)
    .addU32(TAG.EXPIRES_AT, i.expiresAt)
    .addU32(TAG.COUNTER, i.counter);
  if (!Number.isInteger(i.flags) || i.flags < 0) throw new Error(`flags ${i.flags} is not a uint32`);
  if (i.flags > 0) m.addU32(TAG.FLAGS, i.flags);
  return m.add(TAG.COMMAND_PREFIX, prefix);
}

/** Session-info metadata M_si (Go `SessionInfoHMAC`): type HMAC (6, not 8), VIN, and the
 *  challenge (the reply's request_uuid) only when it is non-empty. There is no domain item. */
export function sessionInfoMetadata(vin: string, challenge: Uint8Array | undefined): Metadata {
  return new Metadata()
    .add(TAG.SIGNATURE_TYPE, Buffer.from([SIG.HMAC]))
    .add(TAG.PERSONALIZATION, vinBytes(vin))
    .add(TAG.CHALLENGE, challenge && challenge.length > 0 ? challenge : undefined);
}

/** Reply metadata Mr (Go `responseMetadata`). Every item is unconditional, flags and fault even
 *  when zero, in this order. `domain` is the reply's from-domain. */
export function responseMetadata(i: ResponseInput): Metadata {
  if (!Number.isInteger(i.domain) || i.domain < 0 || i.domain > 255) throw new Error(`domain ${i.domain} is not a byte`);
  return new Metadata()
    .add(TAG.SIGNATURE_TYPE, Buffer.from([SIG.AES_GCM_RESPONSE]))
    .add(TAG.DOMAIN, Buffer.from([i.domain]))
    .add(TAG.PERSONALIZATION, vinBytes(i.vin))
    .addU32(TAG.COUNTER, i.counter)
    .addU32(TAG.FLAGS, i.flags)
    .add(TAG.REQUEST_HASH, i.requestId)
    .addU32(TAG.FAULT, i.fault);
}

/** A request's id, which the reply's metadata binds: the signature type byte, then the tag. An
 *  HMAC tag for VCSEC is cut to 16 bytes; Infotainment keeps all of it (Go's TestRequestID). */
export function requestIdFor(sigType: number, domain: number, tag: Uint8Array): Buffer {
  const t = sigType === SIG.HMAC_PERSONALIZED && domain === DOMAIN_VCSEC ? tag.subarray(0, 16) : tag;
  return Buffer.concat([Buffer.from([sigType]), t]);
}

// ---- AES-GCM ------------------------------------------------------------------------------------

/** AES-128-GCM with a 16-byte tag. */
function gcmSeal(K: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array) {
  const c = crypto.createCipheriv("aes-128-gcm", K, nonce, { authTagLength: GCM_TAG_BYTES });
  c.setAAD(aad);
  const ciphertext = Buffer.concat([c.update(plaintext), c.final()]);
  return { ciphertext, tag: c.getAuthTag() };
}

/** Opens AES-128-GCM; throws if it doesn't authenticate. authTagLength is set because Node would
 *  otherwise accept a truncated tag, which makes forgery far easier. */
function gcmOpen(K: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array, aad: Uint8Array): Buffer {
  if (nonce.length !== NONCE_BYTES) throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  if (tag.length !== GCM_TAG_BYTES) throw new Error(`tag must be ${GCM_TAG_BYTES} bytes`);
  const d = crypto.createDecipheriv("aes-128-gcm", K, nonce, { authTagLength: GCM_TAG_BYTES });
  d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ciphertext), d.final()]);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- HMAC_PERSONALIZED (§4.5) ---------------------------------------------------------------------

function hmacTag(i: SignInput): Buffer {
  const M = commandMetadata(i, SIG.HMAC_PERSONALIZED).bytes();
  return crypto.createHmac("sha256", commandAuthKey(i.K)).update(M).update(i.payload).digest();
}

/** tag = HMAC-SHA256(K', M || P), 32 bytes; P goes in field 10 as plaintext. requestId is 0x08 ||
 *  tag[0:16] for VCSEC and 0x08 || tag for Infotainment. */
export function signHmac(i: SignInput): { tag: Buffer; requestId: Buffer } {
  checkSigning(i);
  const tag = hmacTag(i);
  return { tag, requestId: requestIdFor(SIG.HMAC_PERSONALIZED, i.domain, tag) };
}

/** The car's check of an HMAC_PERSONALIZED command (constant time). For the simulated car and tests. */
export function verifyHmac(i: SignInput, tag: Uint8Array): boolean {
  checkSession(i);
  return sameBytes(hmacTag(i), tag);
}

// ---- AES_GCM_DETACHED (§4.6) ----------------------------------------------------------------------

interface Varint { value: number; next: number }

/** Reads a protobuf varint at `at`; null if it runs off the end, is over 10 bytes or too large. */
function readVarint(buf: Uint8Array, at: number): Varint | null {
  let value = 0;
  for (let i = 0; i < 10; i++) {
    if (at + i >= buf.length) return null;
    const b = buf[at + i];
    value += (b & 0x7f) * 2 ** (7 * i);
    if (!(b & 0x80)) return Number.isSafeInteger(value) ? { value, next: at + i + 1 } : null;
  }
  return null;
}

function writeVarint(n: number): Buffer {
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

/** Reads one length-delimited field that must fill `buf` exactly; null otherwise. */
function readWrapper(buf: Uint8Array): { field: number; body: Uint8Array } | null {
  const key = readVarint(buf, 0);
  if (!key || key.value % 8 !== WIRE_BYTES) return null; // a varint command (VCSEC lock) can't be split
  const field = Math.floor(key.value / 8);
  if (field < 1 || field > MAX_FIELD_NUMBER) return null;
  const len = readVarint(buf, key.next);
  if (!len || len.next + len.value !== buf.length) return null; // trailing data, or runs past the end
  return { field, body: buf.subarray(len.next) };
}

/** The empty nested messages around a payload: for the fields from last to first, wrap the buffer
 *  as key(field, bytes) || varint(length) || buffer (Go `marshalNestedMessage`). With no `inner`
 *  this is the detached prefix; with one, it rebuilds the full command. */
export function nestedPrefix(fieldNumbers: number[], inner: Uint8Array = EMPTY): Buffer {
  let buf = Buffer.from(inner);
  for (let i = fieldNumbers.length - 1; i >= 0; i--) {
    const f = fieldNumbers[i];
    if (!Number.isInteger(f) || f < 1 || f > MAX_FIELD_NUMBER) throw new Error(`invalid protobuf field number ${f}`);
    buf = Buffer.concat([writeVarint(f * 8 + WIRE_BYTES), writeVarint(buf.length), buf]);
  }
  return buf;
}

/** Splits a command for detached encryption: descends `depth` levels of single length-delimited
 *  fields, each covering its level exactly, and returns the empty-wrapper prefix and the innermost
 *  bytes (which may be empty). null when it can't: an empty level, a non-bytes field, trailing data
 *  or a malformed varint. The caller then signs with HMAC instead. */
export function splitPayload(payload: Uint8Array, depth: number): { prefix: Buffer; inner: Buffer } | null {
  if (!Number.isInteger(depth) || depth < 1) throw new Error(`split depth must be a positive integer, not ${depth}`);
  const fields: number[] = [];
  let cur = payload;
  for (let level = 0; level < depth; level++) {
    if (cur.length === 0) return null; // no payload, or "too shallow"
    const w = readWrapper(cur);
    if (!w) return null;
    fields.push(w.field);
    cur = w.body;
  }
  return { prefix: nestedPrefix(fields), inner: Buffer.from(cur) };
}

/** Field numbers of a detached prefix, or null if it isn't one (well-formed, minimal, ends empty). */
function prefixFields(prefix: Uint8Array): number[] | null {
  const fields: number[] = [];
  let cur = prefix;
  while (cur.length > 0) {
    const w = readWrapper(cur);
    if (!w) return null;
    fields.push(w.field);
    cur = w.body;
  }
  if (fields.length === 0 || !nestedPrefix(fields).equals(prefix)) return null;
  return fields;
}

/** Detached depth: Infotainment commands are Action{vehicleAction{<command>}}, VCSEC ones a single field. */
const detachedDepth = (domain: 2 | 3) => (domain === DOMAIN_INFOTAINMENT ? 2 : 1);

/** AES_GCM_DETACHED: M carries the prefix, AAD = SHA-256(M), and only the innermost bytes are
 *  encrypted; field 10 holds the ciphertext. requestId = 0x0a || tag. null when the payload can't
 *  be split (depth 2 for Infotainment, 1 for VCSEC). The nonce is random unless given (tests). */
export function signDetached(i: SignInput & { nonce?: Uint8Array }): { ciphertext: Buffer; tag: Buffer; nonce: Buffer; prefix: Buffer; requestId: Buffer } | null {
  checkSigning(i);
  if (i.nonce && i.nonce.length !== NONCE_BYTES) throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  const split = splitPayload(i.payload, detachedDepth(i.domain));
  if (!split) return null;
  const nonce = i.nonce ? Buffer.from(i.nonce) : crypto.randomBytes(NONCE_BYTES);
  const aad = commandMetadata(i, SIG.AES_GCM_DETACHED, split.prefix).checksum();
  const { ciphertext, tag } = gcmSeal(i.K, nonce, split.inner, aad);
  return { ciphertext, tag, nonce, prefix: split.prefix, requestId: requestIdFor(SIG.AES_GCM_DETACHED, i.domain, tag) };
}

/** The car's side of detached: decrypt the inner bytes and put them back inside the prefix's
 *  innermost field to rebuild P. null if the nonce, tag or prefix is malformed or it doesn't
 *  authenticate. `payload` is accepted and ignored, so a SignInput can be passed as is. For the
 *  simulated car and tests. */
export function openDetached(i: VerifyInput & { payload?: Uint8Array; nonce: Uint8Array; ciphertext: Uint8Array; tag: Uint8Array; prefix: Uint8Array }): Buffer | null {
  checkSession(i);
  const fields = prefixFields(i.prefix);
  if (!fields) return null;
  try {
    const aad = commandMetadata(i, SIG.AES_GCM_DETACHED, i.prefix).checksum();
    return nestedPrefix(fields, gcmOpen(i.K, i.nonce, i.ciphertext, i.tag, aad));
  } catch {
    return null;
  }
}

// ---- AES_GCM_PERSONALIZED (§4.7) ------------------------------------------------------------------

/** AES_GCM_PERSONALIZED: the whole payload is encrypted with AAD = SHA-256(M), type 5.
 *  requestId = 0x05 || tag. Fleet API doesn't need it; Tesla's documented vector does. */
export function encryptPersonalized(i: SignInput & { nonce: Uint8Array }): { ciphertext: Buffer; tag: Buffer; requestId: Buffer } {
  checkSigning(i);
  if (i.nonce.length !== NONCE_BYTES) throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  const aad = commandMetadata(i, SIG.AES_GCM_PERSONALIZED).checksum();
  const { ciphertext, tag } = gcmSeal(i.K, i.nonce, i.payload, aad);
  return { ciphertext, tag, requestId: requestIdFor(SIG.AES_GCM_PERSONALIZED, i.domain, tag) };
}

/** The car's side of AES_GCM_PERSONALIZED; null if it doesn't authenticate. `payload` is
 *  accepted and ignored. For the simulated car and Tesla's TestGCMKnown. */
export function decryptPersonalized(i: VerifyInput & { payload?: Uint8Array; nonce: Uint8Array; ciphertext: Uint8Array; tag: Uint8Array }): Buffer | null {
  checkSession(i);
  try {
    const aad = commandMetadata(i, SIG.AES_GCM_PERSONALIZED).checksum();
    return gcmOpen(i.K, i.nonce, i.ciphertext, i.tag, aad);
  } catch {
    return null;
  }
}

// ---- session info (§3.2 step 7) -------------------------------------------------------------------

/** HMAC-SHA256(SESSION_INFO_KEY, M_si || session info bytes exactly as received). The key is
 *  sessionInfoKey(K) from keys.ts. An undefined or empty challenge leaves its item out. */
export function sessionInfoTagFor(sessionInfoKeyBytes: Uint8Array, vin: string, challenge: Uint8Array | undefined, sessionInfoBytes: Uint8Array): Buffer {
  return crypto.createHmac("sha256", sessionInfoKeyBytes)
    .update(sessionInfoMetadata(vin, challenge).bytes())
    .update(sessionInfoBytes)
    .digest();
}

/** Checks the car's session-info tag in constant time (after a length check). */
export function verifySessionInfoTag(sessionInfoKeyBytes: Uint8Array, vin: string, challenge: Uint8Array | undefined, sessionInfoBytes: Uint8Array, tag: Uint8Array): boolean {
  return sameBytes(sessionInfoTagFor(sessionInfoKeyBytes, vin, challenge, sessionInfoBytes), tag);
}

// ---- replies (§5 step 4) ------------------------------------------------------------------------

/** Opens the car's encrypted reply (AES_GCM_Response_data). AAD is SHA-256 of the reply metadata,
 *  as Go's code does; the doc's prose (the raw metadata) would fail. Throws ResponseDecryptError
 *  on a bad nonce or tag length or a reply that doesn't authenticate. */
export function decryptResponse(i: ResponseInput & { K: Uint8Array; nonce: Uint8Array; ciphertext: Uint8Array; tag: Uint8Array }): Buffer {
  checkKey(i.K);
  if (i.nonce.length !== NONCE_BYTES) throw new ResponseDecryptError(`reply nonce is ${i.nonce.length} bytes, not ${NONCE_BYTES} (IV_INCORRECT_LENGTH)`);
  if (i.tag.length !== GCM_TAG_BYTES) throw new ResponseDecryptError(`reply tag is ${i.tag.length} bytes, not ${GCM_TAG_BYTES}`);
  const aad = responseMetadata(i).checksum();
  try {
    return gcmOpen(i.K, i.nonce, i.ciphertext, i.tag, aad);
  } catch {
    throw new ResponseDecryptError("reply failed authentication");
  }
}

/** The car's side of decryptResponse, with a given nonce. For the simulated car and tests. */
export function encryptResponse(i: ResponseInput & { K: Uint8Array; nonce: Uint8Array; plaintext: Uint8Array }): { ciphertext: Buffer; tag: Buffer } {
  checkKey(i.K);
  if (i.nonce.length !== NONCE_BYTES) throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  return gcmSeal(i.K, i.nonce, i.plaintext, responseMetadata(i).checksum());
}
