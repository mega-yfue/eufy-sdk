/**
 * V1 `eufysecurity:` push-thumbnail decoder.
 *
 * Wire format: `eufysecurity:<SERIAL(16)>:<CODE(10)>:<DATA>`. V1 encrypts the first 256 bytes of
 * `DATA` with AES-128-ECB and leaves the remaining JPEG bytes in plaintext. The key is derived from
 * the camera serial, station `p2p_did`, and per-image code.
 */
import { createDecipheriv, createHash } from "node:crypto";
import { decodeImageV2, isV2Image } from "./decodeImageV2.js";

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

/** Derive the AES-128-ECB key for a v1 thumbnail: SHA-256 over the base code + seed, rotated by a hash byte. */
export function getImageKey(serialNumber: string, p2pDid: string, code: string): string {
  const baseCode = getImageBaseCode(serialNumber, p2pDid);
  const seed = getImageSeed(p2pDid, code);
  const hashBytes = [...Buffer.from(sha256(`01${baseCode}${seed}`), "hex")];
  const startByte = hashBytes[10];
  for (let i = 0; i < 32; i++) {
    const byte = hashBytes[i];
    let fixed_byte = startByte;
    if (i < 31) fixed_byte = hashBytes[i + 1];
    if (i === 31 || (i & 1) !== 0) {
      hashBytes[10] = fixed_byte;
      if (126 < byte || 126 < hashBytes[10]) {
        if (byte < hashBytes[10] || byte - hashBytes[10] === 0) hashBytes[i] = hashBytes[10] - byte;
        else hashBytes[i] = byte - hashBytes[10];
      }
    } else if (byte < 125 || fixed_byte < 125) {
      hashBytes[i] = fixed_byte + byte;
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

/** Decode a recognized v1 (device-key) or v2 (keyless) wrapper; leave other media unchanged. */
export function normalizePushImage(data: Buffer, p2pDid?: string): Buffer {
  if (isV2Image(data)) return decodeImageV2(data) ?? data;
  if (!p2pDid || !isV1Image(data)) return data;
  return decodeImageV1(data, p2pDid) ?? data;
}
