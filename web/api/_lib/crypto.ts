// Tesla tokens are encrypted before they reach the database (AES-256-GCM with
// TOKEN_ENCRYPTION_KEY, 32 random bytes in base64). A leaked backup or a misconfigured policy
// then exposes ciphertext, not access to anyone's car.

const VERSION = "v1";

function keyBytes(): Uint8Array {
  const raw = process.env.TOKEN_ENCRYPTION_KEY;
  if (!raw) throw new Error("TOKEN_ENCRYPTION_KEY is not set");
  const bytes = Uint8Array.from(Buffer.from(raw, "base64"));
  if (bytes.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
  return bytes;
}

let cached: Promise<CryptoKey> | null = null;
const key = () => (cached ??= crypto.subtle.importKey("raw", keyBytes() as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]));

export async function seal(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(), new TextEncoder().encode(plain)));
  return `${VERSION}.${Buffer.from(iv).toString("base64url")}.${Buffer.from(ct).toString("base64url")}`;
}

export async function open(sealed: string): Promise<string> {
  const [version, iv, ct] = sealed.split(".");
  if (version !== VERSION || !iv || !ct) throw new Error("Unrecognized token format");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: Buffer.from(iv, "base64url") }, await key(), Buffer.from(ct, "base64url"),
  );
  return new TextDecoder().decode(plain);
}

/** Constant-time comparison for shared secrets (cron secret). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
