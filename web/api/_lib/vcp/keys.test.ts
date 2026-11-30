// Ported from teslamotors/vehicle-command internal/authentication/ecdh_test.go, native_test.go,
// peer_test.go and pkg/protocol/protocol.md @ f7be19ab (Apache-2.0); modified: translated to
// TypeScript for TeslaLink.
//
// Key loading, public-key encoding, ECDH and the derived keys against Tesla's own vectors
// (docs/research/vehicle-commands-spec.md §9.1, §9.2, §9.5) and the research scripts' derived ones
// (§9.4). Test keys are built from Tesla's hex scalars; PEMs only ever exist in memory.

import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appKeyFromScalar, commandAuthKey, InvalidPublicKeyError, loadAppKey, publicKeyFromPem, sessionInfoKey, sharedKey, sharedSecret, type AppKey } from "./keys.js";

const H = (s: string) => Buffer.from(s, "hex");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const pemOf = (k: crypto.KeyObject, type: "sec1" | "pkcs8") => k.export({ type, format: "pem" }) as string;
/** The private scalar of a key, for comparing loaded keys in tests. */
const scalarOf = (k: AppKey) => hex(Buffer.from(k.privateKey.export({ format: "jwk" }).d!, "base64url"));
const sha256 = (b: Uint8Array) => hex(crypto.createHash("sha256").update(b).digest());

// §9.1 [doc: protocol.md]
const v = "344ee5b466a7cf1eeb12b6f50331db2e5ec5834ef5f4befcfd8cbe55c2528d70";
const V = "04c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d97";
const c = "2538cdc29a97c19c1e99a637d6cf4f8c970c118b56ede1e6323e6d162c4b30db";
const C = "04b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e";

describe("keys: Tesla's protocol.md keys (§9.1)", () => {
  const vehicle = appKeyFromScalar(v);
  const client = appKeyFromScalar(c);

  it("encodes each public key as 04 || X || Y", () => {
    expect(hex(vehicle.publicKey)).toBe(V);
    expect(hex(client.publicKey)).toBe(C);
  });

  it("the keys built from the scalars are byte for byte the doc's SEC1 PEMs (compared by hash)", () => {
    // SHA-256 of the DER inside protocol.md's two "EC PRIVATE KEY" PEMs; the PEMs themselves stay out of the repo.
    expect(sha256(vehicle.privateKey.export({ type: "sec1", format: "der" }))).toBe("3a6fa7df67b44161ab1918cda474c11da8ad6a75c41ffbbfee999359dbdebc40");
    expect(sha256(client.privateKey.export({ type: "sec1", format: "der" }))).toBe("fe5a9b82eb1dbc86b3cb22b7342397de07a978bb5b9948b9424496bc845e8404");
  });

  it("loadAppKey reads the same key from SEC1 and from PKCS#8", () => {
    for (const type of ["sec1", "pkcs8"] as const) {
      const loaded = loadAppKey(pemOf(client.privateKey, type));
      expect(hex(loaded.publicKey)).toBe(C);
      expect(scalarOf(loaded)).toBe(c);
    }
  });

  it("the shared secret is the same in both directions", () => {
    const Sx = "6b9a2844b300e6a85e4474f70b31b23de2d8f7d3e594784cdfe8318031442f8b"; // [derived] in the spec, from the doc's keys
    expect(hex(sharedSecret(client, H(V)))).toBe(Sx);
    expect(hex(sharedSecret(vehicle, H(C)))).toBe(Sx);
  });

  it("K = SHA-1(Sx)[0:16], both directions", () => {
    expect(hex(sharedKey(client, H(V)))).toBe("1b2fce19967b79db696f909cff89ea9a");
    expect(hex(sharedKey(vehicle, H(C)))).toBe("1b2fce19967b79db696f909cff89ea9a");
  });

  it("SESSION_INFO_KEY = HMAC-SHA256(K, 'session info') (§9.2)", () => {
    expect(hex(sessionInfoKey(H("1b2fce19967b79db696f909cff89ea9a")))).toBe("fceb679ee7bca756fcd441bf238bf2f338629b41d9eb9c67be1b32c9672ce300");
  });

  it("publicKeyFromPem reads the point from an SPKI PEM", () => {
    const spki = crypto.createPublicKey(client.privateKey).export({ type: "spki", format: "pem" }) as string;
    expect(hex(publicKeyFromPem(spki))).toBe(C);
  });
});

describe("keys: derived by the research scripts (§9.4)", () => {
  it("K' = HMAC-SHA256(K, 'authenticated command')", () => {
    expect(hex(commandAuthKey(H("1b2fce19967b79db696f909cff89ea9a")))).toBe("6d3a14d0b6d762e4f076739e2cf6edd291d2e56e3f25bc6a2af5cb26dc753b14");
  });
});

describe("keys: Tesla's ecdh_test.go (§9.5)", () => {
  const priv = appKeyFromScalar("5260f8d6113875d86f8ee8fea340df1ffb40c658b5455e8c33d797c53a41afd3");
  const peer = H("0407fb60b65b94e0de4a954c53be10003d9e69918dedfda5f4e9efb9ebd8c5bd672a53991c4068865d5fb44f97f6cecf8398f261dd1d7bc69be676afdc8ffacbcc");

  it("TestSharedKey: the shared secret, and K from it", () => {
    expect(hex(sharedSecret(priv, peer))).toBe("0072d5b815207a04f0c795fba0ba9e8add3f1f57148c51fface22ca15e6fd845");
    expect(hex(sharedKey(priv, peer))).toBe("0db468f9045e01c1798c54e52d7f408f"); // K is [derived]
  });

  it("TestSharedKey rejects: a point off the curve (pub[1] ^= 1) and 04 followed by zeros", () => {
    const flipped = Buffer.from(peer);
    flipped[1] ^= 1;
    expect(() => sharedKey(priv, flipped)).toThrow(InvalidPublicKeyError);
    expect(() => sharedKey(priv, Buffer.concat([H("04"), Buffer.alloc(64)]))).toThrow(InvalidPublicKeyError);
  });

  it("[TeslaLink] also rejects what Go's elliptic.Unmarshal would: compressed points, wrong lengths, wrong prefix", () => {
    const compressed = Buffer.concat([H(peer[64] % 2 ? "03" : "02"), peer.subarray(1, 33)]);
    expect(() => sharedSecret(priv, compressed)).toThrow(InvalidPublicKeyError); // Node alone would accept it
    expect(() => sharedSecret(priv, peer.subarray(0, 64))).toThrow(InvalidPublicKeyError);
    expect(() => sharedSecret(priv, Buffer.concat([peer, H("00")]))).toThrow(InvalidPublicKeyError);
    expect(() => sharedSecret(priv, Buffer.concat([H("02"), peer.subarray(1)]))).toThrow(InvalidPublicKeyError);
    expect(() => sharedSecret(priv, new Uint8Array(0))).toThrow(InvalidPublicKeyError);
  });

  it("TestZero: an all-zero scalar is not a valid private key", () => {
    expect(() => appKeyFromScalar("00".repeat(32))).toThrow(/not a valid P-256 private key/);
  });

  it("[TeslaLink] scalars at or above the curve order, and malformed hex, are refused", () => {
    expect(() => appKeyFromScalar("ff".repeat(32))).toThrow(/not a valid P-256 private key/);
    expect(() => appKeyFromScalar("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551")).toThrow(); // n itself
    expect(() => appKeyFromScalar("abc")).toThrow(/64 hex/);
    expect(() => appKeyFromScalar("zz".repeat(32))).toThrow(/64 hex/);
  });
});

describe("keys: Tesla's native_test.go (§9.5)", () => {
  const local = appKeyFromScalar("3e20d8f0b0caddd0970ab36342c5dc3f0a3d5677883cb260ed6ceb3aed9320c4");

  it("public key encoding of the test scalar", () => {
    expect(hex(local.publicKey)).toBe("04c4ff45b968e87469af648ed34c34a934d74a1d76f272d153fc81114ddfecc178f688e62bec19c9b144e9415361fa4fecab5ded4336336b9751c9a78ffa270fae");
  });

  it("TestSharedSecretPadding: a secret with a leading zero byte stays 32 bytes", () => {
    const small = appKeyFromScalar("00".repeat(30) + "013f");
    const secret = sharedSecret(small, local.publicKey);
    expect(secret).toHaveLength(32);
    expect(secret[0]).toBe(0);
    expect(hex(secret)).toBe("00b3771a89898317d4fdc951a5e20d075f57bd314cc1c9e611225b8796938dd8"); // value is [derived]
  });
});

describe("keys: Tesla's peer_test.go scalars (§9.5)", () => {
  it("verifier and signer agree on K", () => {
    const verifier = appKeyFromScalar("72e9a493ba41e792b104274331105fa6c908c27f15913eecc2f4ec115b281ae0");
    const signer = appKeyFromScalar("4807e29d46425d07df48193249a6241d411ac4007375c75d5d4a22ecf189cdde");
    expect(hex(sharedKey(signer, verifier.publicKey))).toBe("628f43c025859c7a5e9789698239ff2c"); // [derived]
    expect(hex(sharedKey(verifier, signer.publicKey))).toBe("628f43c025859c7a5e9789698239ff2c");
  });
});

describe("keys: loading and refusing PEMs [TeslaLink]", () => {
  const client = appKeyFromScalar(c);
  const body = (pem: string) => pem.split("\n").filter((l) => l && !l.startsWith("-----")).join("");

  it("refuses a non-EC key without echoing it", () => {
    const ed = pemOf(crypto.generateKeyPairSync("ed25519").privateKey, "pkcs8");
    const e = (() => { try { loadAppKey(ed); } catch (x) { return x as Error; } })();
    expect(e?.message).toMatch(/must be an EC key/);
    expect(e?.message).not.toContain(body(ed).slice(0, 20));
  });

  it("refuses an EC key on another curve", () => {
    const p384 = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey;
    expect(() => loadAppKey(pemOf(p384, "sec1"))).toThrow(/P-256/);
    expect(() => loadAppKey(pemOf(p384, "pkcs8"))).toThrow(/P-256/);
  });

  it("refuses unreadable input, a public key, and a truncated PEM, without echoing them", () => {
    const sec1 = pemOf(client.privateKey, "sec1");
    const truncated = sec1.slice(0, 60) + sec1.slice(-30);
    for (const bad of ["", "not a pem", crypto.createPublicKey(client.privateKey).export({ type: "spki", format: "pem" }) as string, truncated]) {
      const e = (() => { try { loadAppKey(bad); } catch (x) { return x as Error; } })();
      expect(e?.message).toMatch(/not a readable/);
      expect(e?.message).not.toContain(body(sec1).slice(0, 20));
    }
  });

  it("publicKeyFromPem refuses a private key PEM, so the self-check can't compare a key with itself", () => {
    expect(() => publicKeyFromPem(pemOf(client.privateKey, "sec1"))).toThrow(/private key/);
    expect(() => publicKeyFromPem(pemOf(client.privateKey, "pkcs8"))).toThrow(/private key/);
  });

  it("publicKeyFromPem refuses other curves and garbage", () => {
    const p384 = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey;
    expect(() => publicKeyFromPem(p384.export({ type: "spki", format: "pem" }) as string)).toThrow(/P-256/);
    expect(() => publicKeyFromPem("nope")).toThrow(/not a readable/);
  });

  it("reads the published key in public/.well-known as a 65-byte uncompressed point", () => {
    const pem = readFileSync(new URL("../../../public/.well-known/appspecific/com.tesla.3p.public-key.pem", import.meta.url), "utf8");
    const point = publicKeyFromPem(pem);
    expect(point).toHaveLength(65);
    expect(point[0]).toBe(4);
  });
});
