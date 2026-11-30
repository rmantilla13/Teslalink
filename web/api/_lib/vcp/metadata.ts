// Ported from teslamotors/vehicle-command internal/authentication/metadata.go @ f7be19ab (Apache-2.0);
// modified: translated to TypeScript for TeslaLink.
//
// The metadata that every signature and every encrypted reply binds to: a list of
// tag || length || value items, in ascending tag order, closed by 0xFF. The car rebuilds the same
// bytes from what it knows (VIN, epoch, counter, …), so a single byte out of place fails the
// signature. Signing code hashes it (AES-GCM uses SHA-256 of it as the AAD) or runs an HMAC over it
// followed by the command bytes.

import * as crypto from "node:crypto";

/** Signatures.Tag: the one-byte item types. CHALLENGE is only used for session info, REQUEST_HASH
 *  and FAULT only for replies, COMMAND_PREFIX only for detached encryption. */
export const TAG = {
  SIGNATURE_TYPE: 0,
  DOMAIN: 1,
  PERSONALIZATION: 2,
  EPOCH: 3,
  EXPIRES_AT: 4,
  COUNTER: 5,
  CHALLENGE: 6,
  FLAGS: 7,
  REQUEST_HASH: 8,
  FAULT: 9,
  COMMAND_PREFIX: 10,
} as const;

/** Closes the list (Signatures.Tag.END). */
const END = 0xff;
/** Each value's length is one byte. */
const MAX_VALUE_BYTES = 255;

/** Builds one metadata list. Items must be added in ascending tag order; Go only rejects a tag
 *  lower than the previous one, so a repeated tag is allowed here too. */
export class Metadata {
  private readonly parts: Buffer[] = [];
  private last = -1;

  /** Adds one item. `undefined` writes nothing (Go's nil); an empty array writes `tag 00`. Throws
   *  on a tag lower than the previous one or a value longer than 255 bytes. */
  add(tag: number, value: Uint8Array | undefined): this {
    if (!Number.isInteger(tag) || tag < 0 || tag >= END) throw new Error(`metadata: invalid tag ${tag}`);
    if (tag < this.last) throw new Error(`metadata: tag ${tag} added after tag ${this.last} (out of order)`);
    if (value === undefined) return this;
    if (value.length > MAX_VALUE_BYTES) throw new Error(`metadata: value for tag ${tag} is ${value.length} bytes, over ${MAX_VALUE_BYTES}`);
    this.last = tag;
    this.parts.push(Buffer.from([tag, value.length]), Buffer.from(value));
    return this;
  }

  /** Adds a 4-byte big-endian unsigned integer (counters, expiry, flags, faults). */
  addU32(tag: number, n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`metadata: ${n} for tag ${tag} is not a uint32`);
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return this.add(tag, b);
  }

  /** The serialized list: every item, then 0xFF. */
  bytes(): Buffer {
    return Buffer.concat([...this.parts, Buffer.from([END])]);
  }

  /** SHA-256 of bytes(): the AAD for AES-GCM requests and replies (Go `Checksum(nil)`). */
  checksum(): Buffer {
    return crypto.createHash("sha256").update(this.bytes()).digest();
  }
}
