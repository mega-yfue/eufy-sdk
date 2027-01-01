import { constants, createCipheriv, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { P2PSession } from "../p2p-session.js";

/**
 * A keyframe whose AES media key the camera wrapped for the session's RSA-1024 modulus: a 22-byte header (video length,
 * UInt32LE at 0), the key under PKCS#1 v1.5 (128 bytes), one byte, then the video with its first 128 bytes
 * AES-ECB-encrypted without padding and the rest in the clear. Node opens PKCS#1 v1.5 only where its OpenSSL does
 * implicit rejection, so this spec fails on a Node that refuses it.
 */
const VIDEO = randomBytes(300);

function session(): P2PSession {
  return new P2PSession({ stationSn: "T8000P0000000000", p2pDid: "XXXXXXX-000000-XXXXX", noBroadcast: true });
}

/** The modulus the session offers a start, as the camera reads it: RSA-1024, e = 65537. */
function publicKeyOf(s: P2PSession): ReturnType<typeof createPublicKey> {
  const n = Buffer.from((s as unknown as { rsaModulus(): string }).rsaModulus(), "hex").toString("base64url");
  return createPublicKey({ key: { kty: "RSA", n, e: "AQAB" }, format: "jwk" });
}

function keyframe(s: P2PSession, aesKey: Buffer): Buffer {
  const header = Buffer.alloc(22);
  header.writeUInt32LE(VIDEO.length, 0);
  const wrapped = publicEncrypt({ key: publicKeyOf(s), padding: constants.RSA_PKCS1_PADDING }, aesKey);
  const cipher = createCipheriv(`aes-${aesKey.length * 8}-ecb`, aesKey, null).setAutoPadding(false);
  const head = Buffer.concat([cipher.update(VIDEO.subarray(0, 128)), cipher.final()]);
  return Buffer.concat([header, wrapped, Buffer.from([0]), head, VIDEO.subarray(128)]);
}

describe("P2PSession.decodeVideoFrame on an RSA-wrapped keyframe", () => {
  it.each([16, 32])("opens the video under a %i-byte AES key", (len) => {
    const s = session();
    expect(s.decodeVideoFrame(keyframe(s, randomBytes(len)), 1)).toEqual(VIDEO);
  });

  it("never yields the video for a key wrapped for another session", () => {
    const s = session();
    const foreign = keyframe(session(), randomBytes(16));
    publicKeyOf(s);
    expect(s.decodeVideoFrame(foreign, 1)).not.toEqual(VIDEO);
  });

  it("answers undefined for a keyframe cut before its wrapped key ends", () => {
    const s = session();
    expect(s.decodeVideoFrame(keyframe(s, randomBytes(16)).subarray(0, 149), 1)).toBeUndefined();
  });

  it("answers undefined before the session generated a key", () => {
    const frame = keyframe(session(), randomBytes(16));
    expect(session().decodeVideoFrame(frame, 1)).toBeUndefined();
  });

  it("strips the header off a plaintext frame", () => {
    const header = Buffer.alloc(22);
    header.writeUInt32LE(VIDEO.length, 0);
    expect(session().decodeVideoFrame(Buffer.concat([header, VIDEO]), 0)).toEqual(VIDEO);
  });
});
