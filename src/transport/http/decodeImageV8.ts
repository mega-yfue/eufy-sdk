/**
 * V8 `v8_eufysecurity:` push-thumbnail / stored-cover decoder.
 *
 * Unlike v1 (header-only AES-ECB) and v2 (header-only AES-GCM), a v8 blob is encrypted **in full**
 * to the account's **advanced-encryption ("vault") key**: the station wraps a random AES-256 key to
 * the account's P-256 vault public key and GCM-encrypts the whole JPEG under it. Only a holder of the
 * matching vault **private key** can read it, not a key derived from the device ids as for v1/v2. The key
 * comes from the owner's vault password through `createV8VaultDecoder` (decodeImageV8Vault.ts), the one
 * caller of this decoder.
 *
 * Wire format (offsets are byte indexes into the blob):
 * ```
 *  0..16   "v8_eufysecurity:"            (16-byte ASCII prefix)
 * 16..32   <SERIAL>                      (16-byte station serial)
 *     32   ':'                           (separator)
 *     33   pinCodeId                     (1 byte; which vault key wrapped the AES key)
 * 34..163  key envelope                  (129 bytes when pinCodeId != 1; the ECIES-wrapped AES-256 key)
 *163..175  GCM nonce                     (12 bytes)
 *175..191  GCM tag                       (16 bytes)
 *191..end  GCM ciphertext               (the encrypted JPEG)
 * ```
 * The 129-byte envelope is the same ECIES shape the P2P video path already uses
 * (`ephemeralPub(33) ‖ iv(16) ‖ ct(48) ‖ HMAC(32)`), so {@link eciesUnwrap} recovers the AES-256
 * key from it; its first 32 plaintext bytes are the key. The JPEG is AES-256-GCM under that key with
 * the `"eufy security"` AAD the other GCM paths use.
 */
import { createDecipheriv } from "node:crypto";
import { eciesUnwrap } from "../p2p/codec.js";
import { ENVELOPE_LEN, VIDEO_GCM_AAD } from "../p2p/video.js";

/** The `v8_eufysecurity:` wrapper prefix (including the trailing colon) that tags a v8 blob. */
const V8_PREFIX = "v8_eufysecurity:";

const PREFIX_LEN = V8_PREFIX.length; // 16
const PIN_OFFSET = 33;
const ENVELOPE_OFFSET = 34;
const NONCE_OFFSET = 163;
const TAG_OFFSET = 175;
const CT_OFFSET = 191;
const AES_KEY_LEN = 32;

/** True if the blob is a v8 `v8_eufysecurity:` encrypted image. */
export function isV8Image(data: Buffer): boolean {
  return data.length >= CT_OFFSET && data.subarray(0, PREFIX_LEN).toString("latin1") === V8_PREFIX;
}

/**
 * Decode a v8 `v8_eufysecurity:` image using the vault **private key** (hex, 32-byte P-256 scalar) of the
 * `pinCodeId` at byte 33. Returns the decrypted JPEG, or `null` if the blob is not v8, is truncated, uses
 * the pinCodeId-1 envelope (a legacy cloud RSA key, not this ECIES shape), the key does not unwrap it, or
 * the result is not a JPEG. Fails closed — never throws.
 */
export function decodeImageV8(data: Buffer, eccPrivateKeyHex: string): Buffer | null {
  if (!isV8Image(data)) return null;
  if (data[PIN_OFFSET] === 1) return null;
  try {
    const envelope = data.subarray(ENVELOPE_OFFSET, ENVELOPE_OFFSET + ENVELOPE_LEN);
    const nonce = data.subarray(NONCE_OFFSET, TAG_OFFSET);
    const tag = data.subarray(TAG_OFFSET, CT_OFFSET);
    const ct = data.subarray(CT_OFFSET);
    if (envelope.length < ENVELOPE_LEN || tag.length < 16 || ct.length === 0) return null;

    const unwrapped = eciesUnwrap(envelope, eccPrivateKeyHex, { verifyHmac: true, pkcs7: true });
    if (!unwrapped || unwrapped.length < AES_KEY_LEN) return null;
    const aesKey = unwrapped.subarray(0, AES_KEY_LEN);

    const dec = createDecipheriv("aes-256-gcm", aesKey, nonce);
    dec.setAAD(VIDEO_GCM_AAD);
    dec.setAuthTag(tag);
    const out = Buffer.concat([dec.update(ct), dec.final()]);
    return out.length >= 2 && out[0] === 0xff && out[1] === 0xd8 ? out : null;
  } catch {
    return null;
  }
}
