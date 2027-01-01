import { createCipheriv } from "node:crypto";
import {
  decodeImageV1,
  decodeImageV2,
  isV1Image,
  getIdSuffix,
  getImageKey,
  normalizePushImage,
  V1_PREFIX,
} from "../decodeImageV1.js";

/** A synthetic v1 wrapper with the production-verified framing and key derivation. */
const SERIAL = "T8010P1234567890";
const CODE = "AB12345678";
const P2P_DID = "ABCDEF-123456-ABCDE";

/** Build a v1 blob whose first 256 DATA bytes are AES-128-ECB encrypted (no padding). */
function makeV1Blob(plaintextData: Buffer): Buffer {
  const key = Buffer.from(getImageKey(SERIAL, P2P_DID, CODE), "utf-8").subarray(0, 16);
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(false);
  const head = Buffer.concat([cipher.update(plaintextData.subarray(0, 256)), cipher.final()]);
  const tail = plaintextData.subarray(256);
  const header = Buffer.from(`${V1_PREFIX}:${SERIAL}:${CODE}:`, "latin1");
  return Buffer.concat([header, head, tail]);
}

describe("decodeImageV1 (legacy eufysecurity)", () => {
  const original = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(252, 0x7a),
    Buffer.from("PLAINTEXT-TAIL-SCAN-DATA"),
    Buffer.from([0xff, 0xd9]),
  ]);

  it("detects a v1 blob and rejects v2 / plain", () => {
    const blob = makeV1Blob(original);
    expect(isV1Image(blob)).toBe(true);
    expect(isV1Image(Buffer.from("v2_eufysecurity:T8:1:x"))).toBe(false);
    expect(isV1Image(Buffer.from([0xff, 0xd8, 0xff]))).toBe(false);
  });

  it("round-trips: decrypt recovers the original DATA bytes", () => {
    const blob = makeV1Blob(original);
    const out = decodeImageV1(blob, P2P_DID);
    expect(out).not.toBeNull();
    expect(out!.equals(original)).toBe(true);
    expect(out!.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(out!.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
  });

  it("returns null for a non-v1 buffer", () => {
    expect(decodeImageV1(Buffer.from("v2_eufysecurity:x"), P2P_DID)).toBeNull();
  });

  it("normalizes v1 and leaves unsupported media unchanged", () => {
    const blob = makeV1Blob(original);
    const unsupported = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

    expect(normalizePushImage(blob, P2P_DID)).toEqual(original);
    expect(normalizePushImage(blob)).toBe(blob);
    expect(normalizePushImage(unsupported, P2P_DID)).toBe(unsupported);
  });

  it("derives all 32 key characters, the last step pairing with byte 10 as step 10 left it", () => {
    expect(getImageKey(SERIAL, P2P_DID, CODE)).toBe("3F27BEB02C420A1C9299A749F350C1C1");
  });

  it("opens a v2 blob with AES-256-GCM over the first 256 data bytes, and refuses a wrong key", () => {
    const key = Buffer.from(getImageKey(SERIAL, P2P_DID, CODE), "utf-8");
    const nonce = Buffer.alloc(12, 7);
    const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from("eufy security"));
    const head = Buffer.concat([cipher.update(original.subarray(0, 256)), cipher.final()]);
    const frame = `v2_eufysecurity:${SERIAL}:${CODE}:`;
    const blob = Buffer.concat([
      Buffer.from(frame),
      nonce,
      Buffer.from(":"),
      cipher.getAuthTag(),
      Buffer.from(":"),
      head,
      original.subarray(256),
    ]);
    expect(normalizePushImage(blob, P2P_DID)).toEqual(original);
    expect(() => decodeImageV2(blob, "ABCDEF-654321-ABCDE")).toThrow();
  });

  it.each([
    ["a 6-digit number: digits 1, 2, 4 and 6", "ABCDEF-123456-ABCDE", 1 + 2 + 4 + 4 + 6],
    ["a 6-digit number whose 4th digit is 5 or more", "ABCDEF-123956-ABCDE", 1 + 2 + 9 + 6],
    ["a 9-digit number: digits 1, 6, 7 and 9", "ABCDEF-900001208-ABCDE", 9 + 1 + 2 + 2 + 8],
    ["a 9-digit number whose 7th digit is 5 or more", "ABCDEF-900001708-ABCDE", 9 + 1 + 7 + 8],
    ["a number of another length", "ABCDEF-12345678-ABCDE", 100],
  ])("derives the id-suffix from %s", (_, did, suffix) => {
    expect(getIdSuffix(did)).toBe(suffix);
  });

  it("opens an image sealed under a 9-digit station id", () => {
    // The key the id-suffix 22 gives, which the 6-digit id below shares (9 + 4 + 1 + 1 + 7).
    const key = Buffer.from(getImageKey(SERIAL, "ABCDEF-940107-ABCDE", CODE), "utf-8").subarray(0, 16);
    const cipher = createCipheriv("aes-128-ecb", key, null);
    cipher.setAutoPadding(false);
    const head = Buffer.concat([cipher.update(original.subarray(0, 256)), cipher.final()]);
    const blob = Buffer.concat([Buffer.from(`${V1_PREFIX}:${SERIAL}:${CODE}:`), head, original.subarray(256)]);
    expect(normalizePushImage(blob, "ABCDEF-900001208-ABCDE")).toEqual(original);
  });
});
