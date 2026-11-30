// Ported from teslamotors/vehicle-command internal/authentication/peer_test.go, verifier_test.go,
// protocol_doc_test.go and pkg/protocol/protocol.md @ f7be19ab
// (Apache-2.0); modified: translated to TypeScript for TeslaLink.
//
// Command signing, detached split, session-info tags and reply decryption against Tesla's own
// vectors (docs/research/vehicle-commands-spec.md §9.2, §9.3, §9.5) and the research scripts'
// derived ones (§9.4: Go's construction applied to the doc's session; not in Tesla's repository).

import { fromBinary } from "@bufbuild/protobuf";
import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import * as sig from "./gen/signatures_pb.js";
import * as um from "./gen/universal_message_pb.js";
import { appKeyFromScalar, sessionInfoKey, sharedKey } from "./keys.js";
import {
  commandMetadata, decryptPersonalized, decryptResponse, encryptPersonalized, encryptResponse, nestedPrefix, openDetached,
  requestIdFor, ResponseDecryptError, responseMetadata, SIG, sessionInfoMetadata, sessionInfoTagFor, signDetached, signHmac,
  splitPayload, verifyHmac, verifySessionInfoTag, type SignInput,
} from "./sign.js";

const H = (s: string) => Buffer.from(s, "hex");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const flip = (b: Uint8Array, i = 0) => { const c = Buffer.from(b); c[i] ^= 1; return c; };

// The doc's session (§9.1–9.3).
const VIN = "5YJ30123456789ABC";
const K = H("1b2fce19967b79db696f909cff89ea9a");
const EPOCH = H("4c463f9cc0d3d26906e982ed224adde6");
const NONCE = H("dbf79447fa156674dae1caed");
const HVAC_ON = H("120452020801");
/** Infotainment, counter 7, expires 2655, flags 2 (encrypt the reply), "Turn HVAC on". */
const doc: SignInput = { K, vin: VIN, domain: 3, epoch: EPOCH, counter: 7, expiresAt: 2655, flags: 2, payload: HVAC_ON };

describe("sign: Tesla's handshake vector (§9.2, protocol.md)", () => {
  const SIK = sessionInfoKey(K);
  const challenge = H("1588d5a30eabc6f8fc9a951b11f6fd11");
  const sessionInfo = H("0806124104c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d971a104c463f9cc0d3d26906e982ed224adde6255a0a0000");
  const tag = H("996c1fe38331be138f8039c194b14db2198846ed7d8251e6749284d7b32ea002");

  it("builds M_si: type HMAC (6), VIN, challenge, end", () => {
    expect(hex(sessionInfoMetadata(VIN, challenge).bytes())).toBe("000106021135594a333031323334353637383941424306101588d5a30eabc6f8fc9a951b11f6fd11ff");
  });

  it("computes and verifies the session_info_tag", () => {
    expect(hex(sessionInfoTagFor(SIK, VIN, challenge, sessionInfo))).toBe(hex(tag));
    expect(verifySessionInfoTag(SIK, VIN, challenge, sessionInfo, tag)).toBe(true);
  });

  it("fails on a tampered byte anywhere: session info, tag, challenge, VIN", () => {
    expect(verifySessionInfoTag(SIK, VIN, challenge, flip(sessionInfo, 10), tag)).toBe(false);
    expect(verifySessionInfoTag(SIK, VIN, challenge, sessionInfo, flip(tag, 31))).toBe(false);
    expect(verifySessionInfoTag(SIK, VIN, flip(challenge), sessionInfo, tag)).toBe(false);
    expect(verifySessionInfoTag(SIK, "5YJ30123456789ABD", challenge, sessionInfo, tag)).toBe(false);
    expect(verifySessionInfoTag(SIK, VIN, challenge, sessionInfo, tag.subarray(0, 16))).toBe(false);
    expect(verifySessionInfoTag(SIK, VIN, challenge, sessionInfo, new Uint8Array(0))).toBe(false);
  });

  it("a missing challenge leaves the item out (changing the tag); empty counts as missing", () => {
    expect(hex(sessionInfoMetadata(VIN, undefined).bytes())).toBe("000106021135594a3330313233343536373839414243ff");
    const noChallenge = sessionInfoTagFor(SIK, VIN, undefined, sessionInfo);
    expect(hex(noChallenge)).not.toBe(hex(tag));
    expect(sessionInfoTagFor(SIK, VIN, new Uint8Array(0), sessionInfo)).toEqual(noChallenge);
    expect(verifySessionInfoTag(SIK, VIN, undefined, sessionInfo, tag)).toBe(false);
  });

  it("verifies the tag straight from the decoded reply envelope [derived envelope]", () => {
    const reply = fromBinary(um.RoutableMessageSchema, H("321212102c907bd76c640d360b3027dc7404efde3a0208036a2432220a20996c1fe38331be138f8039c194b14db2198846ed7d8251e6749284d7b32ea0027a5c0806124104c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d971a104c463f9cc0d3d26906e982ed224adde6255a0a00009203101588d5a30eabc6f8fc9a951b11f6fd11"));
    expect(reply.payload.case).toBe("sessionInfo");
    expect(reply.subSigData.value?.sigType.case).toBe("sessionInfoTag");
    const info = reply.payload.value as Uint8Array;
    const replyTag = (reply.subSigData.value?.sigType.value as sig.HMAC_Signature_Data).tag;
    expect(verifySessionInfoTag(SIK, VIN, reply.requestUuid, info, replyTag)).toBe(true);
    const decoded = fromBinary(sig.SessionInfoSchema, info);
    expect([decoded.counter, hex(decoded.epoch), decoded.clockTime, decoded.status, decoded.flags]).toEqual([6, hex(EPOCH), 2650, 0, 0]);
  });
});

describe("sign: Tesla's AES-GCM personalized 'Turn HVAC on' (§9.3, protocol_doc_test.go)", () => {
  it("builds docMetadata and its SHA-256", () => {
    const m = commandMetadata(doc, SIG.AES_GCM_PERSONALIZED);
    expect(hex(m.bytes())).toBe("000105010103021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f050400000007070400000002ff");
    expect(hex(m.checksum())).toBe("54785b6878a51a70acaf240199f92f482962a73a8c3170bfd2a94b1715d127b9"); // [derived]
  });

  it("encrypts to the doc's ciphertext and tag", () => {
    const out = encryptPersonalized({ ...doc, nonce: NONCE });
    expect(hex(out.ciphertext)).toBe("38038e8c0f2e");
    expect(hex(out.tag)).toBe("c228e0ff64991481db3a7bbc133696c5");
    expect(hex(out.requestId)).toBe("05c228e0ff64991481db3a7bbc133696c5");
  });

  it("the car side decrypts it back, and refuses a tampered one", () => {
    const enc = { ...doc, nonce: NONCE, ciphertext: H("38038e8c0f2e"), tag: H("c228e0ff64991481db3a7bbc133696c5") };
    expect(hex(decryptPersonalized(enc)!)).toBe(hex(HVAC_ON));
    expect(decryptPersonalized({ ...enc, ciphertext: flip(enc.ciphertext) })).toBeNull();
    expect(decryptPersonalized({ ...enc, counter: 8 })).toBeNull();
    expect(decryptPersonalized({ ...enc, tag: enc.tag.subarray(0, 4) })).toBeNull(); // a truncated tag never passes
  });
});

describe("sign: Tesla's verifier_test.go TestGCMKnown (§9.5)", () => {
  // VCSEC, VIN "testvin", counter 0xFFFFFFFF and no flags item.
  const encoded = H("320208023a0208005259296d587d130d34d74d6d5c628c73c1f8ef99cc4ae1c95b97671474980ccc7946a90a2f7971a5c837b96c9cc1e8075d1aab92bc8557b7fdf2dcf9ddbb90e236246db699788e585e8b0ea84752e0090cc80c4384d27ca6fcdd216a470a061204bb0ca3712a3d0a10eaabe301b4b4a1243118a40825220115120c45d29af664e2ff8fd49218b718ffffffff0f2550c300002a106d846705ba5c143f94257275a2ca701f");
  const verifier = appKeyFromScalar("9d9c5e86d5a83057965ca94b5faeff116c275d08ca91e839bd2dea59c2229b81");
  const signerPublic = H("0450444fabe062f6ffc59de654373e1aa84aa4f053f365f3746fbaaa8ad5d5875e8279ba379b4788e9148f5000bd1fe085d18925e8d047239cfa0d9cd23417b714");

  it("decodes, rebuilds the metadata and decrypts to the expected plaintext", () => {
    const Kv = sharedKey(verifier, signerPublic);
    expect(hex(Kv)).toBe("f0ac26da59d0e00a40014e4231e79040"); // [derived]
    const rm = fromBinary(um.RoutableMessageSchema, encoded);
    expect(rm.toDestination?.subDestination).toEqual({ case: "domain", value: um.Domain.VEHICLE_SECURITY });
    expect(rm.payload.case).toBe("protobufMessageAsBytes");
    const gcm = rm.subSigData.value?.sigType;
    expect(gcm?.case).toBe("AESGCMPersonalizedData");
    const d = gcm!.value as sig.AES_GCM_Personalized_Signature_Data;
    expect([hex(d.nonce), d.counter, d.expiresAt, hex(d.tag)]).toEqual(["45d29af664e2ff8fd49218b7", 0xffffffff, 50000, "6d846705ba5c143f94257275a2ca701f"]);

    const input = { K: Kv, vin: "testvin", domain: 2 as const, epoch: d.epoch, counter: d.counter, expiresAt: d.expiresAt, flags: rm.flags };
    expect(hex(commandMetadata(input, SIG.AES_GCM_PERSONALIZED).bytes())).toBe("00010501010202077465737476696e0310eaabe301b4b4a1243118a4082522011504040000c3500504ffffffffff"); // [derived]
    const plain = decryptPersonalized({ ...input, nonce: d.nonce, ciphertext: rm.payload.value as Uint8Array, tag: d.tag });
    expect(hex(plain!)).toBe("82014a2a480a430a41044b96809e66821b4553ff2b427a52d50843a2f718fd56f2ad93d46a8b1db74dd6190f20b6b82e85a8eac40e867b9a0cf74f364f03e9946e25ceee9934b19cb603120102ca01090a077465737476696e");
  });
});

describe("sign: Tesla's peer_test.go (§9.5)", () => {
  it("TestMarshalNestedMessages: fields 1, 2, 3000 around 'hello'", () => {
    expect(hex(nestedPrefix([1, 2, 3000], Buffer.from("hello")))).toBe("0a0b1209c2bb010568656c6c6f");
  });

  it("the doc's detached prefix: fields 2, 10 around nothing", () => {
    expect(hex(nestedPrefix([2, 10]))).toBe("12025200");
  });

  it("TestRequestID: VCSEC keeps 16 tag bytes, Infotainment all of them", () => {
    const tag = Buffer.from(Array.from({ length: 19 }, (_, i) => i));
    const vcsec = requestIdFor(SIG.HMAC_PERSONALIZED, 2, tag);
    expect(vcsec).toHaveLength(17);
    expect(vcsec[0]).toBe(8);
    expect(vcsec.subarray(1)).toEqual(tag.subarray(0, 16));
    const infotainment = requestIdFor(SIG.HMAC_PERSONALIZED, 3, tag);
    expect(infotainment[0]).toBe(8);
    expect(infotainment.subarray(1)).toEqual(tag);
  });
});

describe("sign: split() rejections (§9.5) and the HMAC fallback", () => {
  it("rejects every row of the table", () => {
    expect(splitPayload(new Uint8Array(0), 2)).toBeNull(); // empty, Infotainment: no payload
    expect(splitPayload(H("1200"), 2)).toBeNull(); // Infotainment: too shallow
    expect(splitPayload(H("1001"), 1)).toBeNull(); // VCSEC: varint command
    expect(splitPayload(H("0a001001"), 1)).toBeNull(); // VCSEC: trailing data
  });

  it("Broadcast (or any other domain) is never a signing target", () => {
    for (const domain of [0, 1, 4]) {
      const bad = { ...doc, domain } as unknown as SignInput;
      expect(() => signHmac(bad)).toThrow(/domain/);
      expect(() => signDetached(bad)).toThrow(/domain/);
      expect(() => encryptPersonalized({ ...bad, nonce: NONCE })).toThrow(/domain/);
    }
  });

  it("signDetached returns null where split fails, so the caller signs with HMAC", () => {
    expect(signDetached({ ...doc, domain: 2, payload: H("1001") })).toBeNull(); // VCSEC lock
    expect(signDetached({ ...doc, domain: 2, payload: H("1000") })).toBeNull(); // VCSEC unlock
    expect(signDetached({ ...doc, payload: H("1200") })).toBeNull();
    expect(signDetached({ ...doc, payload: new Uint8Array(0) })).toBeNull();
    expect(signHmac({ ...doc, domain: 2, payload: H("1001") }).tag).toHaveLength(32);
  });

  it("[TeslaLink] also rejects malformed varints, lengths past the end and field 0", () => {
    expect(splitPayload(H("12"), 1)).toBeNull(); // no length
    expect(splitPayload(H("92"), 1)).toBeNull(); // key varint runs off the end
    expect(splitPayload(H("1205520208"), 1)).toBeNull(); // length past the end
    expect(splitPayload(H("0200"), 1)).toBeNull(); // field number 0
    expect(splitPayload(H("12ffffffffffffffffffff01"), 1)).toBeNull(); // over-long varint
    expect(() => splitPayload(HVAC_ON, 0)).toThrow(/depth/);
  });

  it("splits the doc example, Climate off (empty inner) and a VCSEC trunk command", () => {
    expect(splitPayload(HVAC_ON, 2)).toEqual({ prefix: H("12025200"), inner: H("0801") });
    expect(splitPayload(H("12025200"), 2)).toEqual({ prefix: H("12025200"), inner: H("") });
    expect(splitPayload(H("22022801"), 1)).toEqual({ prefix: H("2200"), inner: H("2801") });
    expect(splitPayload(H("1203d20100"), 2)).toEqual({ prefix: H("1203d20100"), inner: H("") }); // Flash lights: field 26 (2-byte key)
  });
});

describe("sign: HMAC_PERSONALIZED, derived by the research scripts (§9.4)", () => {
  it("Infotainment: metadata, tag and a 33-byte request id", () => {
    expect(hex(commandMetadata(doc, SIG.HMAC_PERSONALIZED).bytes())).toBe("000108010103021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f050400000007070400000002ff");
    const { tag, requestId } = signHmac(doc);
    expect(hex(tag)).toBe("f3c24554a00e42160e6acef6dd4f1c8ef9c30ed6391ec818d75663bee00a47f0");
    expect(hex(requestId)).toBe("08" + hex(tag));
    expect(requestId).toHaveLength(33);
  });

  it("domain 2 with the same payload: request id cut to 16 tag bytes", () => {
    const { tag, requestId } = signHmac({ ...doc, domain: 2 });
    expect(hex(tag)).toBe("43b70f74ceca1cd1e8c0ee1ab134028f8498ec3db3169aaee2c3402f4f4e1d6d");
    expect(hex(requestId)).toBe("0843b70f74ceca1cd1e8c0ee1ab134028f");
  });

  it("VCSEC lock (P = 1001)", () => {
    const lock: SignInput = { ...doc, domain: 2, payload: H("1001") };
    expect(hex(commandMetadata(lock, SIG.HMAC_PERSONALIZED).bytes())).toBe("000108010102021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f050400000007070400000002ff");
    const { tag, requestId } = signHmac(lock);
    expect(hex(tag)).toBe("973e5c92ebf2aef03be284a58d991df9ffdefd62b4fd3695084b4568d027ba29");
    expect(hex(requestId)).toBe("08973e5c92ebf2aef03be284a58d991df9");
  });

  it("the car side verifies it, and refuses any change", () => {
    const { tag } = signHmac(doc);
    expect(verifyHmac(doc, tag)).toBe(true);
    expect(verifyHmac(doc, flip(tag, 5))).toBe(false);
    expect(verifyHmac(doc, tag.subarray(0, 16))).toBe(false);
    expect(verifyHmac({ ...doc, payload: H("120452020800") }, tag)).toBe(false);
    expect(verifyHmac({ ...doc, counter: 8 }, tag)).toBe(false);
    expect(verifyHmac({ ...doc, flags: 0 }, tag)).toBe(false); // flags are signed (Tesla's TestGCMFlags idea)
  });

  it("with flags 0 there is no flags item", () => {
    expect(hex(commandMetadata({ ...doc, flags: 0 }, SIG.HMAC_PERSONALIZED).bytes())).toBe("000108010103021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f050400000007ff");
  });
});

describe("sign: AES_GCM_DETACHED, derived by the research scripts (§9.4)", () => {
  it("prefix, inner, metadata, ciphertext and tag with the doc nonce", () => {
    expect(splitPayload(HVAC_ON, 2)).toEqual({ prefix: H("12025200"), inner: H("0801") });
    expect(hex(commandMetadata(doc, SIG.AES_GCM_DETACHED, H("12025200")).bytes())).toBe("00010a010103021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f0504000000070704000000020a0412025200ff");
    const out = signDetached({ ...doc, nonce: NONCE })!;
    expect(hex(out.prefix)).toBe("12025200");
    expect(hex(out.ciphertext)).toBe("2206");
    expect(hex(out.tag)).toBe("31eadeb53dcae49f1b46daff5eec1aa5");
    expect(hex(out.nonce)).toBe(hex(NONCE));
    expect(hex(out.requestId)).toBe("0a31eadeb53dcae49f1b46daff5eec1aa5");
  });

  it("the car side rebuilds P from prefix and plaintext, and refuses any change", () => {
    const out = signDetached({ ...doc, nonce: NONCE })!;
    const sent = { ...doc, nonce: out.nonce, ciphertext: out.ciphertext, tag: out.tag, prefix: out.prefix };
    expect(hex(openDetached(sent)!)).toBe(hex(HVAC_ON));
    expect(openDetached({ ...sent, ciphertext: flip(sent.ciphertext) })).toBeNull();
    expect(openDetached({ ...sent, prefix: H("12025a00") })).toBeNull(); // a different command type
    expect(openDetached({ ...sent, prefix: H("1202520001") })).toBeNull(); // not a prefix
    expect(openDetached({ ...sent, tag: sent.tag.subarray(0, 4) })).toBeNull();
    expect(openDetached({ ...sent, nonce: sent.nonce.subarray(0, 8) })).toBeNull();
  });

  it("a random nonce when none is given; round trips for a 2-byte field key", () => {
    const flash: SignInput = { ...doc, payload: H("1203d20100") };
    const a = signDetached(flash)!, b = signDetached(flash)!;
    expect(a.nonce).toHaveLength(12);
    expect(hex(a.nonce)).not.toBe(hex(b.nonce));
    expect(a.ciphertext).toHaveLength(0);
    expect(hex(openDetached({ ...flash, ...a })!)).toBe("1203d20100");
    // The contract's literal shape, with payload spelled out, type-checks too.
    expect(hex(openDetached({ K, vin: VIN, domain: 3, epoch: EPOCH, counter: 7, expiresAt: 2655, flags: 2, payload: H("1203d20100"), nonce: a.nonce, ciphertext: a.ciphertext, tag: a.tag, prefix: a.prefix })!)).toBe("1203d20100");
  });
});

describe("sign: reply decryption, derived by the research scripts (§9.4)", () => {
  const reply = { K, vin: VIN, domain: 3, counter: 1, flags: 0, requestId: H("05c228e0ff64991481db3a7bbc133696c5"), fault: 0 };
  const ciphertext = H("1007"), tag = H("0aa00d4b6c1c57d3b67c32db43550cc7");

  it("Mr has every item, flags and fault included at zero; AAD is its SHA-256", () => {
    const m = responseMetadata(reply);
    expect(hex(m.bytes())).toBe("000109010103021135594a3330313233343536373839414243050400000001070400000000081105c228e0ff64991481db3a7bbc133696c5090400000000ff");
    expect(hex(m.checksum())).toBe("6230ce3d195860a8ee8539c5b33fb89cbde8fe14f4c73dc256ab0e6625138a8b");
  });

  it("encrypts 3a00 to the derived ciphertext and tag, and decrypts it back", () => {
    const out = encryptResponse({ ...reply, nonce: NONCE, plaintext: H("3a00") });
    expect([hex(out.ciphertext), hex(out.tag)]).toEqual([hex(ciphertext), hex(tag)]);
    expect(hex(decryptResponse({ ...reply, nonce: NONCE, ciphertext, tag }))).toBe("3a00");
  });

  it("decrypts straight from the decoded reply envelope", () => {
    const rm = fromBinary(um.RoutableMessageSchema, H("321212102c907bd76c640d360b3027dc7404efde3a020803520210076a244a220a0cdbf79447fa156674dae1caed10011a100aa00d4b6c1c57d3b67c32db43550cc792031058406580528b6a5301391800b4fe9b99"));
    expect(rm.subSigData.value?.sigType.case).toBe("AESGCMResponseData");
    const r = rm.subSigData.value!.sigType.value as sig.AES_GCM_Response_Signature_Data;
    const from = rm.fromDestination?.subDestination;
    const plain = decryptResponse({
      K, vin: VIN, domain: from?.case === "domain" ? from.value : -1, counter: r.counter, flags: rm.flags,
      requestId: reply.requestId, fault: rm.signedMessageStatus?.signedMessageFault ?? 0,
      nonce: r.nonce, ciphertext: rm.payload.value as Uint8Array, tag: r.tag,
    });
    expect(hex(plain)).toBe("3a00");
  });

  it("throws ResponseDecryptError on a bad nonce length, a short tag, or any change to what Mr binds", () => {
    const ok = { ...reply, nonce: NONCE, ciphertext, tag };
    expect(() => decryptResponse({ ...ok, nonce: NONCE.subarray(0, 11) })).toThrow(/IV_INCORRECT_LENGTH/);
    expect(() => decryptResponse({ ...ok, tag: tag.subarray(0, 4) })).toThrow(ResponseDecryptError);
    for (const change of [{ ciphertext: flip(ciphertext) }, { tag: flip(tag) }, { flags: 2 }, { fault: 1 }, { counter: 2 }, { domain: 2 }, { requestId: flip(reply.requestId, 3) }]) {
      expect(() => decryptResponse({ ...ok, ...change })).toThrow(ResponseDecryptError);
    }
  });

  it("the unhashed metadata as AAD (the doc's prose) does not decrypt", () => {
    // Guards against "fixing" the AAD to match protocol.md's wording: Go's code hashes it.
    const d = crypto.createDecipheriv("aes-128-gcm", K, NONCE, { authTagLength: 16 });
    d.setAAD(responseMetadata(reply).bytes());
    d.setAuthTag(tag);
    d.update(ciphertext);
    expect(() => d.final()).toThrow();
  });
});

describe("sign: input checks [TeslaLink]", () => {
  it("refuses a key, epoch or nonce of the wrong size, a non-ASCII VIN, and an expiry past 2^30", () => {
    expect(() => signHmac({ ...doc, K: K.subarray(0, 15) })).toThrow(/16 bytes/);
    expect(() => signHmac({ ...doc, epoch: EPOCH.subarray(0, 15) })).toThrow(/epoch/);
    expect(() => signHmac({ ...doc, vin: "" })).toThrow(/VIN/);
    expect(() => signHmac({ ...doc, vin: "5YJ3É" })).toThrow(/VIN/);
    expect(() => signHmac({ ...doc, expiresAt: 2 ** 30 + 1 })).toThrow(/expiresAt/);
    expect(() => signHmac({ ...doc, counter: 2 ** 32 })).toThrow(/uint32/);
    expect(() => signHmac({ ...doc, flags: -1 })).toThrow(/uint32/);
    expect(() => signDetached({ ...doc, nonce: NONCE.subarray(0, 11) })).toThrow(/nonce/);
    expect(() => encryptPersonalized({ ...doc, nonce: NONCE.subarray(0, 11) })).toThrow(/nonce/);
    expect(() => decryptResponse({ K: K.subarray(1), vin: VIN, domain: 3, counter: 1, flags: 0, requestId: H("05"), fault: 0, nonce: NONCE, ciphertext: H(""), tag: Buffer.alloc(16) })).toThrow(/16 bytes/);
  });

  it("counter 0xFFFFFFFF is signable (rollover is the session layer's job)", () => {
    expect(signHmac({ ...doc, counter: 0xffffffff }).tag).toHaveLength(32);
  });
});
