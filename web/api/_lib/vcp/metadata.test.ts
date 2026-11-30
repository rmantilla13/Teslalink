// Ported from teslamotors/vehicle-command internal/authentication/metadata_test.go and
// pkg/protocol/protocol.md @ f7be19ab (Apache-2.0); modified: translated to TypeScript for TeslaLink.
//
// The metadata serializer against Tesla's own vectors (docs/research/vehicle-commands-spec.md
// §4.3, §9.3 and §9.5).

import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { Metadata, TAG } from "./metadata.js";

const H = (s: string) => Buffer.from(s, "hex");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const ascii = (s: string) => Buffer.from(s, "latin1");

describe("metadata: Tesla's metadata_test.go (§9.5)", () => {
  /** The items of TestCheckSum and TestHash512CheckSum. */
  const checksumItems = () => new Metadata()
    .add(TAG.SIGNATURE_TYPE, H("05"))
    .add(TAG.DOMAIN, H("02"))
    .add(TAG.PERSONALIZATION, ascii("testVIN"))
    .add(TAG.EPOCH, H("aada928a4f215f55f9e6e45e66b6521e"))
    .add(TAG.EXPIRES_AT, H("00000e74"))
    .add(TAG.COUNTER, H("0000053a"));

  it("TestCheckSum: SHA-256 of the items and the end byte", () => {
    expect(hex(checksumItems().checksum())).toBe("abab04d804499813382efd74a06791ce2de777439603246dfbaa8392ca05868e");
  });

  it("TestHash512CheckSum: the same bytes under SHA-512", () => {
    const digest = crypto.createHash("sha512").update(checksumItems().bytes()).digest();
    expect(hex(digest)).toBe("df4a60e03fd4f71a83e6b56ccf27ccf390269ba3fccfafd9cb3a0925fc36843866b4326655f1c9d539c7ffc6f331ba693e1c62d237cb6cb5d9e60439f98f2283");
  });

  it("addU32 writes the same bytes as the 4-byte values above", () => {
    const viaU32 = new Metadata()
      .add(TAG.SIGNATURE_TYPE, H("05")).add(TAG.DOMAIN, H("02")).add(TAG.PERSONALIZATION, ascii("testVIN"))
      .add(TAG.EPOCH, H("aada928a4f215f55f9e6e45e66b6521e")).addU32(TAG.EXPIRES_AT, 0x0e74).addU32(TAG.COUNTER, 0x053a);
    expect(viaU32.bytes()).toEqual(checksumItems().bytes());
  });

  it("TestOutOfOrder: DOMAIN, PERSONALIZATION, then DOMAIN again throws", () => {
    const m = new Metadata().add(TAG.DOMAIN, H("02")).add(TAG.PERSONALIZATION, ascii("testVIN"));
    expect(() => m.add(TAG.DOMAIN, H("02"))).toThrow(/out of order/);
  });

  it("TestValueTooLong: a 256-byte value throws, 255 bytes is fine", () => {
    expect(() => new Metadata().add(TAG.PERSONALIZATION, Buffer.alloc(256))).toThrow(/over 255/);
    expect(new Metadata().add(TAG.PERSONALIZATION, Buffer.alloc(255)).bytes()).toHaveLength(2 + 255 + 1);
  });
});

describe("metadata: Tesla's protocol.md examples", () => {
  it("TLV(VIN:'abc'), TLV(COUNTER:100), and the two together", () => {
    expect(hex(new Metadata().add(TAG.PERSONALIZATION, ascii("abc")).bytes())).toBe("0203616263ff");
    expect(hex(new Metadata().addU32(TAG.COUNTER, 100).bytes())).toBe("050400000064ff");
    expect(hex(new Metadata().add(TAG.PERSONALIZATION, ascii("abc")).addU32(TAG.COUNTER, 100).bytes())).toBe("0203616263050400000064ff");
  });

  it("§9.3 docMetadata for 'Turn HVAC on' (AES_GCM_PERSONALIZED, Infotainment)", () => {
    const m = new Metadata()
      .add(TAG.SIGNATURE_TYPE, H("05"))
      .add(TAG.DOMAIN, H("03"))
      .add(TAG.PERSONALIZATION, ascii("5YJ30123456789ABC"))
      .add(TAG.EPOCH, H("4c463f9cc0d3d26906e982ed224adde6"))
      .addU32(TAG.EXPIRES_AT, 2655)
      .addU32(TAG.COUNTER, 7)
      .addU32(TAG.FLAGS, 2);
    expect(hex(m.bytes())).toBe("000105010103021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f050400000007070400000002ff");
    expect(hex(m.checksum())).toBe("54785b6878a51a70acaf240199f92f482962a73a8c3170bfd2a94b1715d127b9"); // [derived] SHA-256(M)
  });
});

describe("metadata: TeslaLink rules", () => {
  it("undefined writes nothing and doesn't move the order check; an empty value writes tag 00", () => {
    expect(hex(new Metadata().add(TAG.CHALLENGE, undefined).add(TAG.DOMAIN, H("03")).bytes())).toBe("010103ff");
    expect(hex(new Metadata().add(TAG.CHALLENGE, new Uint8Array(0)).bytes())).toBe("0600ff");
  });

  it("allows a repeated tag, as Go does (only a lower tag is out of order)", () => {
    expect(hex(new Metadata().add(TAG.DOMAIN, H("02")).add(TAG.DOMAIN, H("03")).bytes())).toBe("010102010103ff");
  });

  it("an empty list is just the end byte", () => {
    expect(hex(new Metadata().bytes())).toBe("ff");
  });

  it("addU32 refuses values that aren't uint32 instead of wrapping", () => {
    for (const n of [-1, 2 ** 32, 1.5, Number.NaN]) expect(() => new Metadata().addU32(TAG.COUNTER, n)).toThrow(/uint32/);
    expect(hex(new Metadata().addU32(TAG.COUNTER, 0xffffffff).bytes())).toBe("0504ffffffffff");
  });

  it("refuses the end tag and out-of-range tags", () => {
    for (const t of [255, 256, -1, 1.5]) expect(() => new Metadata().add(t, H("00"))).toThrow(/invalid tag/);
  });

  it("bytes() and checksum() don't change the list", () => {
    const m = new Metadata().add(TAG.DOMAIN, H("03"));
    expect(m.bytes()).toEqual(m.bytes());
    expect(m.checksum()).toEqual(crypto.createHash("sha256").update(H("010103ff")).digest());
  });
});
