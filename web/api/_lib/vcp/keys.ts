// Ported from teslamotors/vehicle-command internal/authentication/native.go and crypto.go
// @ f7be19ab (Apache-2.0); modified: translated to TypeScript for TeslaLink.
//
// The app's command key and the keys derived from it. The app has one P-256 private key (its public
// half is published at /.well-known/appspecific/com.tesla.3p.public-key.pem and paired with the
// car). For each car domain, ECDH with the car's public key gives a shared secret; its SHA-1,
// truncated to 16 bytes, is K, the AES-128-GCM key, and two HMAC subkeys of K check session info
// and sign commands. Nothing here logs or puts key material in an error message.

import * as crypto from "node:crypto";

/** The app's command key: the private key stays inside a KeyObject, the public point is what the
 *  car sees (SignatureData.signer_identity and SessionInfoRequest.public_key). */
export interface AppKey {
  privateKey: crypto.KeyObject;
  /** 65-byte uncompressed point: 04 || X || Y. */
  publicKey: Buffer;
}

/** The car sent a public key that isn't an uncompressed P-256 point (Go ErrInvalidPublicKey). */
export class InvalidPublicKeyError extends Error {
  constructor(message = "vehicle public key is not a valid uncompressed P-256 point") {
    super(message);
    this.name = "InvalidPublicKeyError";
  }
}

/** SPKI DER of a P-256 key: a 26-byte header, then the 65-byte point. */
const SPKI_P256_BYTES = 91;
const POINT_BYTES = 65;
/** Go `SharedKeySizeBytes`: K is the first 16 bytes of SHA-1(shared x). */
const SHARED_KEY_BYTES = 16;
/** Subkey labels (crypto.go `labelSessionInfo`, `labelMessageAuth`). */
const LABEL_SESSION_INFO = "session info";
const LABEL_MESSAGE_AUTH = "authenticated command";

/** The 65-byte point of a P-256 key, read from its SPKI DER. */
function pointOf(key: crypto.KeyObject): Buffer {
  const pub = key.type === "public" ? key : crypto.createPublicKey(key);
  const der = pub.export({ type: "spki", format: "der" });
  if (der.length !== SPKI_P256_BYTES || der[der.length - POINT_BYTES] !== 0x04) throw new Error("unexpected P-256 public key encoding");
  return Buffer.from(der.subarray(der.length - POINT_BYTES));
}

function requireP256(key: crypto.KeyObject, what: string) {
  if (key.asymmetricKeyType !== "ec") throw new Error(`${what} must be an EC key, not ${key.asymmetricKeyType ?? "an unknown type"}`);
  if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error(`${what} must use curve P-256 (prime256v1), not ${key.asymmetricKeyDetails?.namedCurve ?? "an unknown curve"}`);
}

/** Loads the app's private key from a PEM: SEC1 ("EC PRIVATE KEY") or PKCS#8 ("PRIVATE KEY"),
 *  like Go `LoadExternalECDHKey`. Rejects anything that isn't EC P-256. */
export function loadAppKey(pem: string): AppKey {
  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey({ key: pem, format: "pem" });
  } catch {
    // OpenSSL's message isn't passed on: the input is a secret, so nothing derived from it goes in an error.
    throw new Error("command key is not a readable, unencrypted private key PEM (expected EC P-256, SEC1 or PKCS#8)");
  }
  requireP256(privateKey, "command key");
  return { privateKey, publicKey: pointOf(privateKey) };
}

/** Builds a key from a 32-byte private scalar in hex. For tests only (Tesla's vectors are scalars);
 *  the server loads its key with loadAppKey. Rejects zero and values at or above the curve order. */
export function appKeyFromScalar(dHex: string): AppKey {
  if (!/^[0-9a-f]{64}$/i.test(dHex)) throw new Error("private scalar must be 64 hex characters");
  const d = Buffer.from(dHex, "hex");
  const ecdh = crypto.createECDH("prime256v1");
  try {
    ecdh.setPrivateKey(d);
  } catch {
    throw new Error("private scalar is not a valid P-256 private key");
  }
  const point = ecdh.getPublicKey(null, "uncompressed");
  const privateKey = crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: d.toString("base64url"), x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
    format: "jwk",
  });
  return { privateKey, publicKey: Buffer.from(point) };
}

/** The 65-byte point of a public key PEM, for the startup check that the published key matches
 *  the one we sign with. A private key PEM is refused, so the check can't compare a key with itself. */
export function publicKeyFromPem(spkiPem: string): Buffer {
  if (/PRIVATE/.test(spkiPem)) throw new Error("expected a public key PEM, got a private key");
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey({ key: spkiPem, format: "pem" });
  } catch {
    throw new Error("not a readable public key PEM");
  }
  requireP256(key, "public key");
  return pointOf(key);
}

/** The ECDH shared secret: the x-coordinate of d·V, 32 bytes, left-padded with zeros (Go
 *  `sharedX.FillBytes`). Throws InvalidPublicKeyError unless V is a 65-byte uncompressed point on
 *  the curve; Node would otherwise accept a compressed point, which Go's elliptic.Unmarshal refuses. */
export function sharedSecret(app: AppKey, vehiclePublicKey: Uint8Array): Buffer {
  const v = vehiclePublicKey;
  if (v.length !== POINT_BYTES || v[0] !== 0x04) throw new InvalidPublicKeyError();
  try {
    const publicKey = crypto.createPublicKey({
      key: { kty: "EC", crv: "P-256", x: Buffer.from(v.subarray(1, 33)).toString("base64url"), y: Buffer.from(v.subarray(33)).toString("base64url") },
      format: "jwk",
    });
    return crypto.diffieHellman({ privateKey: app.privateKey, publicKey });
  } catch {
    // Node refuses points that aren't on the curve when it imports them.
    throw new InvalidPublicKeyError();
  }
}

/** K = SHA-1(shared secret)[0:16]: the AES-128-GCM key for one car domain (native.go). */
export function sharedKey(app: AppKey, vehiclePublicKey: Uint8Array): Buffer {
  return crypto.createHash("sha1").update(sharedSecret(app, vehiclePublicKey)).digest().subarray(0, SHARED_KEY_BYTES);
}

/** HMAC-SHA256(K, "session info"): checks the tag on the car's session info. */
export function sessionInfoKey(K: Uint8Array): Buffer {
  return crypto.createHmac("sha256", K).update(LABEL_SESSION_INFO).digest();
}

/** K' = HMAC-SHA256(K, "authenticated command"): signs HMAC_PERSONALIZED commands. */
export function commandAuthKey(K: Uint8Array): Buffer {
  return crypto.createHmac("sha256", K).update(LABEL_MESSAGE_AUTH).digest();
}
