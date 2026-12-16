import { createCipheriv, createECDH, randomBytes } from "node:crypto";
import type { RecordingFrame } from "../recording-download.js";
import { AAD, sealBody, wrapEnvelope } from "./ecies-fixtures.js";

/** A synthetic camera: its ECC private key as hex, and the public key the station wraps media keys for. */
export function camera(): { eccHex: string; publicKey: Buffer } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const priv = ecdh.getPrivateKey();
  const priv32 = priv.length === 32 ? priv : Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  return { eccHex: priv32.toString("hex"), publicKey: ecdh.getPublicKey() };
}

/** The 22-byte video frame header: length, key flag, frame number, timestamp. */
export function videoHeader(len: number, keyframe: boolean, frameNumber: number, stampMs: number): Buffer {
  const header = Buffer.alloc(0x16);
  header.writeUInt32LE(len, 0);
  header.writeUInt8(keyframe ? 1 : 2, 4);
  header.writeUInt16LE(frameNumber, 6);
  header.writeUIntLE(stampMs, 0x0e, 6);
  return header;
}

export function keyframe(mediaKey: Buffer, publicKey: Buffer, h264: Buffer, frameNumber: number, stampMs: number) {
  const { nonce, tag, ct } = sealBody(mediaKey, h264);
  return {
    commandId: 1300,
    signCode: 1,
    raw: Buffer.concat([
      videoHeader(h264.length, true, frameNumber, stampMs),
      wrapEnvelope(mediaKey, publicKey),
      tag,
      nonce,
      ct,
    ]),
  } satisfies RecordingFrame;
}

export function plainFrame(h264: Buffer, frameNumber: number, stampMs: number): RecordingFrame {
  const padding = Buffer.alloc((4 - ((0x16 + h264.length) % 4)) % 4);
  return {
    commandId: 1300,
    signCode: 0,
    raw: Buffer.concat([videoHeader(h264.length, false, frameNumber, stampMs), h264, padding]),
  };
}

export function audioFrame(mediaKey: Buffer, aac: Buffer, codec = 0): RecordingFrame {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", mediaKey, nonce);
  cipher.setAAD(AAD);
  const ct = Buffer.concat([cipher.update(aac), cipher.final()]);
  const header = Buffer.alloc(16);
  header.writeUInt32LE(aac.length, 0);
  header.writeUInt8(codec, 5);
  return {
    commandId: 1301,
    signCode: 0,
    raw: Buffer.concat([header, cipher.getAuthTag(), nonce, ct, Buffer.alloc(2)]),
  };
}

export const IDR = Buffer.from("0000000167640028aced0000000168ee3c800000000165b800", "hex");
export const slice = (n: number) => Buffer.concat([Buffer.from("0000000121", "hex"), Buffer.alloc(40, n)]);

/**
 * A video frame from a station that stores in the clear: the header, then `annexb`, `22 + length` bytes. The
 * header states `size` when given and no size otherwise.
 */
export function clearVideoFrame(
  annexb: Buffer,
  key: boolean,
  frameNumber: number,
  stampMs: number,
  size?: { width: number; height: number },
): RecordingFrame {
  const header = videoHeader(annexb.length, key, frameNumber, stampMs);
  if (size) {
    header.writeInt16LE(size.width, 0x0a);
    header.writeInt16LE(size.height, 0x0c);
  }
  return { commandId: 1300, signCode: 0, raw: Buffer.concat([header, annexb]) };
}

/**
 * A video frame from a station that encrypts its keyframes' heads: the header with frame number 0, then `bytes`
 * with its first 128 bytes AES-128-ECB under `key` when `isKeyframe`, `22 + length` bytes.
 */
export function headSealedVideoFrame(bytes: Buffer, isKeyframe: boolean, stampMs: number, key: Buffer): RecordingFrame {
  const payload = Buffer.from(bytes);
  if (isKeyframe) {
    const cipher = createCipheriv("aes-128-ecb", key, null);
    cipher.setAutoPadding(false);
    Buffer.concat([cipher.update(payload.subarray(0, 128)), cipher.final()]).copy(payload, 0);
  }
  return {
    commandId: 1300,
    signCode: 1,
    raw: Buffer.concat([videoHeader(bytes.length, isKeyframe, 0, stampMs), payload]),
  };
}

/** An audio frame from a station that stores in the clear: the 16-byte header, then `aac`. */
export function clearAudioFrame(aac: Buffer, codec = 0): RecordingFrame {
  const header = Buffer.alloc(16);
  header.writeUInt32LE(aac.length, 0);
  header.writeUInt8(codec, 5);
  return { commandId: 1301, signCode: 0, raw: Buffer.concat([header, aac]) };
}

/** The 7-byte ADTS header of one AAC-LC 16 kHz mono frame of `n` payload bytes, as the camera sends it. */
export const adtsHeader = (n: number) => {
  const l = n + 7;
  return Buffer.from([0xff, 0xf1, 0x60, 0x40 | (l >> 11), (l >> 3) & 0xff, ((l & 7) << 5) | 0x1f, 0xfc]);
};

/** One whole ADTS frame of `n` payload bytes of `fill`. */
export const adts = (n: number, fill: number) => Buffer.concat([adtsHeader(n), Buffer.alloc(n, fill)]);
