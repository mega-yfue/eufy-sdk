/**
 * V1 `eufysecurity:` and v2 `v2_eufysecurity:` push-thumbnail decoder.
 *
 * Wire formats: `eufysecurity:<SERIAL(16)>:<CODE(10)>:<DATA>`, and
 * `v2_eufysecurity:<SERIAL(16)>:<CODE(10)>:<NONCE(12)>:<TAG(16)>:<DATA>`. Both encrypt the first 256 bytes
 * of `DATA` and leave the remaining JPEG bytes in plaintext, under a key derived from the camera serial,
 * station `p2p_did`, and per-image code: v1 with AES-128-ECB and the first 16 characters of
 * {@link getImageKey}, v2 with AES-256-GCM, all 32 characters and the AAD `eufy security`.
 */
import { createDecipheriv, createHash } from "node:crypto";

export const V1_PREFIX = "eufysecurity";

const md5 = (s: string) => createHash("md5").update(s, "utf-8").digest("hex");
const sha256 = (s: string) => createHash("sha256").update(s, "utf-8").digest("hex");

/** The digits of a `p2p_did`'s number that make its id-suffix, by how many it has: 6 on a PPCS station, 9 on a WebRTC one. */
const ID_SUFFIX_DIGITS: Readonly<Record<number, readonly [number, number, number, number]>> = {
  6: [0, 1, 3, 5],
  9: [0, 5, 6, 8],
};

/** The id-suffix of a `p2p_did` whose number has any other length. */
const ID_SUFFIX_OTHER = 100;

/**
 * Derive the numeric id-suffix from the station `p2p_did` (`PREFIX-NUMBER-CHECK`): a digit-mixing seed used by the key
 * derivation, the sum of four digits of its number, picked by the number's length, the third counted twice below 5.
 */
export function getIdSuffix(p2pDid: string): number {
  const number = p2pDid.split("-")[1] ?? "";
  const at = ID_SUFFIX_DIGITS[number.length];
  if (!at || !/^\d+$/.test(number)) return ID_SUFFIX_OTHER;
  const [a, b, c, d] = at.map((i) => Number(number[i])) as [number, number, number, number];
  return a + b + c + (c < 5 ? c : 0) + d;
}

/** Derive the image "base code" from the camera serial + `p2p_did` — first input to {@link getImageKey}. */
export function getImageBaseCode(serialNumber: string, p2pDid: string): string {
  let nr = Number.parseInt(`0x${serialNumber[serialNumber.length - 1]}`);
  nr = (nr + 10) % 10;
  const base = serialNumber.substring(nr);
  return `${base}${getIdSuffix(p2pDid)}`;
}

/** Derive the per-image seed from the `p2p_did` + the image's own code — second input to {@link getImageKey}. */
export function getImageSeed(p2pDid: string, code: string): string {
  const nCode = Number.parseInt(code.substring(2));
  const prefix = 1000 - getIdSuffix(p2pDid);
  return md5(`${prefix}${nCode}`).toUpperCase();
}

/**
 * Derive the image key, 32 hex characters: SHA-256 over the base code + seed, rotated by a hash byte.
 * The last step pairs byte 31 with byte 10 as step 10 left it, truncated to a byte.
 */
export function getImageKey(serialNumber: string, p2pDid: string, code: string): string {
  const baseCode = getImageBaseCode(serialNumber, p2pDid);
  const seed = getImageSeed(p2pDid, code);
  const hashBytes = [...Buffer.from(sha256(`01${baseCode}${seed}`), "hex")];
  for (let i = 0; i < 32; i++) {
    const byte = hashBytes[i];
    const next = i < 31 ? hashBytes[i + 1] : hashBytes[10] & 0xff;
    if ((i & 1) !== 0) {
      if (126 < byte || 126 < next) hashBytes[i] = Math.abs(byte - next);
    } else if (byte < 125 || next < 125) {
      hashBytes[i] = next + byte;
    }
  }
  return Buffer.from(hashBytes.slice(16)).toString("hex").toUpperCase();
}

/** True if the blob is a legacy v1 `eufysecurity:` image (NOT the v2 variant). */
export function isV1Image(data: Buffer): boolean {
  return (
    data.length >= 41 &&
    data.subarray(0, 12).toString("latin1") === V1_PREFIX &&
    data.subarray(0, 3).toString("latin1") !== "v2_"
  );
}

/**
 * Decode a v1 `eufysecurity:` blob to a plain JPEG buffer using the station's
 * `p2p_did`. Returns null if the blob isn't v1. Mirrors the legacy decode: parse
 * SERIAL + CODE, derive the key, AES-128-ECB-decrypt the first 256 bytes, splice
 * the decrypted head back in front of the plaintext tail.
 */
export function decodeImageV1(data: Buffer, p2pDid: string): Buffer | null {
  if (!isV1Image(data)) return null;
  const serialNumber = data.subarray(13, 29).toString("latin1");
  const code = data.subarray(30, 40).toString("latin1");
  const otherData = Buffer.from(data.subarray(41));
  const encryptedData = otherData.subarray(0, 256);
  const imageKey = getImageKey(serialNumber, p2pDid, code);
  const cipher = createDecipheriv("aes-128-ecb", Buffer.from(imageKey, "utf-8").subarray(0, 16), null);
  cipher.setAutoPadding(false);
  const decrypted = Buffer.concat([cipher.update(encryptedData), cipher.final()]);
  decrypted.copy(otherData, 0);
  return otherData;
}

const V2_PREFIX = "v2_eufysecurity:";

/** True if the blob is a `v2_eufysecurity:` image. */
export function isV2Image(data: Buffer): boolean {
  return data.subarray(0, V2_PREFIX.length).toString("latin1") === V2_PREFIX;
}

/**
 * Decode a v2 `v2_eufysecurity:` blob to a plain JPEG buffer using the station's `p2p_did`, or null if the blob
 * isn't v2. Throws when the GCM tag does not verify, the image is then sealed under another key.
 */
export function decodeImageV2(data: Buffer, p2pDid: string): Buffer | null {
  if (!isV2Image(data)) return null;
  const serialNumber = data.subarray(16, 32).toString("latin1");
  const code = data.subarray(33, 43).toString("latin1");
  const otherData = Buffer.from(data.subarray(74));
  const key = Buffer.from(getImageKey(serialNumber, p2pDid, code), "utf-8");
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(44, 56), { authTagLength: 16 });
  cipher.setAAD(Buffer.from("eufy security"));
  cipher.setAuthTag(data.subarray(57, 73));
  const decrypted = Buffer.concat([cipher.update(otherData.subarray(0, 256)), cipher.final()]);
  decrypted.copy(otherData, 0);
  return otherData;
}

/** Decode a recognized v1 or v2 wrapper with the station's `p2p_did`; leave other media unchanged. */
export function normalizePushImage(data: Buffer, p2pDid?: string): Buffer {
  if (!p2pDid) return data;
  return (isV2Image(data) ? decodeImageV2(data, p2pDid) : decodeImageV1(data, p2pDid)) ?? data;
}
