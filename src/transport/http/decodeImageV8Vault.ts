/**
 * EXPERIMENTAL — vault-password path for v8 images. NOT for merge as-is.
 *
 * {@link decodeImageV8} decodes a v8 blob given the account's vault private key. On an account with Local
 * Advanced Encryption the app gets that key the way `EncryptSetupFindPresenter` does in the 6.1.10 app:
 *
 * 1. `get_safebox_etoe_pincode_list` names each vault as `(user_id, pincode_id)`. The `user_id` is the eufy
 *    account's own id, not the Anker Passport id a session's `auth.userId` holds.
 * 2. `get_safebox_etoe_key` with `{ user_id, pincode_id, password: sha256hex(vaultPassword) }` answers the
 *    vault's `public_key` and its wrapped `private_key`. The app shows code 110001 as its attempt-limit hint
 *    (`encrypt_find_key_error_limit_hint`), so the probe asks once per process and never retries it.
 * 3. For a vault other than `pincode_id` 1, the app unwraps `private_key` with `AESUtils.h` ("decryptKeyByCBC").
 *    Confirmed offline against a vault created with a known password: AES-128-CBC, key = the password padded
 *    with "0" to 16 characters, zero IV, PKCS7, giving the 32-byte P-256 scalar. Every unwrap is still
 *    accepted only when the scalar regenerates the vault's public key (`priv·G == public_key`).
 *
 * What is still unconfirmed is the image layer: whether the GCM decrypt takes the `"eufy security"` AAD the
 * other GCM paths use, and which 32 bytes of the unwrapped envelope are the key. The GCM tag makes each
 * variant self-checking, so the probe tries them all and reports the one that verified.
 */
import { createDecipheriv, createECDH, createHash } from "node:crypto";
import { eciesUnwrap } from "../p2p/codec.js";
import { isV8Image } from "./decodeImageV8.js";

/** A minimal view of the signed security-app POST the probe needs, so it stays decoupled from the client. */
export interface V8VaultDeps {
  /** `MegaHttpClient.securityAppPost` — a signed POST to the eufylife security-app host. */
  post: <T = unknown>(path: string, body: Record<string, unknown>) => Promise<T>;
  /** A fallback user id, used only when the vault list names none for the blob's `pincode_id`. */
  userId?: string;
  /** The owner's Local-Advanced-Encryption vault password. */
  vaultPassword: string;
}

export interface V8VaultOutcome {
  jpeg?: Buffer;
  /** The unwrap scheme that verified against the public key, e.g. `aes-128-cbc/pad0-16/iv-zero/pkcs7`. */
  scheme?: string;
  /** The image-layer variant whose GCM tag verified, e.g. `aad-none/key-first32`. */
  imageVariant?: string;
  /** Where it stopped when it could not produce an image. */
  phase?: "not-v8" | "list" | "fetch" | "locked" | "no-scheme" | "decode";
  detail?: string;
}

const PIN_OFFSET = 33;
const ENVELOPE = [34, 163] as const;
const NONCE = [163, 175] as const;
const TAG = [175, 191] as const;
const CT_OFFSET = 191;
const ATTEMPT_LIMIT = "110001";

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();
const asBytes = (s: string) =>
  /^[0-9a-f]+$/i.test(s) && s.length % 2 === 0 ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Key fetches already made in this process, by pincode id: the attempt limit must never be spent twice. */
const fetched = new Map<number, Promise<V8VaultOutcome | { privHex: string; scheme: string }>>();

/** The confirmed unwrap first (AES-128-CBC, password padded with "0" to 16, zero IV), then the older candidates. */
function unwrapSchemes(pw: string): { name: string; mode: string; key: Buffer; iv: Buffer | null }[] {
  const pad = (n: number) => Buffer.from(pw.padEnd(n, "0").slice(0, n), "utf8");
  const zero = Buffer.alloc(16);
  return [
    { name: "aes-128-cbc/pad0-16/iv-zero", mode: "aes-128-cbc", key: pad(16), iv: zero },
    { name: "aes-256-ecb/pad0-32", mode: "aes-256-ecb", key: pad(32), iv: null },
    { name: "aes-256-cbc/pad0-32/iv-zero", mode: "aes-256-cbc", key: pad(32), iv: zero },
    { name: "aes-256-cbc/sha256/iv-zero", mode: "aes-256-cbc", key: sha256(Buffer.from(pw, "utf8")), iv: zero },
  ];
}

/** The 32-byte scalar in `out` whose public key is `pub` (raw X‖Y, or SEC1 compressed/uncompressed), else undefined. */
function matchingScalar(out: Buffer, pub: Buffer): string | undefined {
  const raw = pub.length === 65 && pub[0] === 4 ? pub.subarray(1) : pub;
  for (const p of [out.subarray(0, 32), out.subarray(-32)]) {
    if (p.length !== 32) continue;
    try {
      const e = createECDH("prime256v1");
      e.setPrivateKey(p);
      if (e.getPublicKey().subarray(1).equals(raw) || e.getPublicKey(null, "compressed").equals(pub)) {
        return p.toString("hex");
      }
    } catch {
      /* not a valid scalar */
    }
  }
  return undefined;
}

/** Unwrap the vault's private key; accepted only when it regenerates `pub`. */
export function unwrapVaultKey(
  wrapped: Buffer,
  pub: Buffer,
  pw: string,
): { privHex: string; scheme: string } | undefined {
  for (const s of unwrapSchemes(pw)) {
    for (const pkcs7 of [true, false]) {
      try {
        const d = createDecipheriv(s.mode, s.key, s.iv);
        d.setAutoPadding(pkcs7);
        const privHex = matchingScalar(Buffer.concat([d.update(wrapped), d.final()]), pub);
        if (privHex) return { privHex, scheme: `${s.name}/${pkcs7 ? "pkcs7" : "nopad"}` };
      } catch {
        /* wrong combination */
      }
    }
  }
  return undefined;
}

/** Decode the image layer, trying each unconfirmed variant; the GCM tag accepts only the right one. */
export function decodeV8Variants(blob: Buffer, privHex: string): { jpeg: Buffer; variant: string } | undefined {
  if (blob[PIN_OFFSET] === 1 || blob.length <= CT_OFFSET) return undefined;
  let unwrapped: Buffer | undefined;
  try {
    unwrapped = eciesUnwrap(blob.subarray(...ENVELOPE), privHex, { verifyHmac: true, pkcs7: true }) ?? undefined;
  } catch {
    return undefined;
  }
  if (!unwrapped || unwrapped.length < 32) return undefined;
  const keys: [string, Buffer][] = [["key-first32", unwrapped.subarray(0, 32)]];
  if (unwrapped.length > 32) keys.push(["key-last32", unwrapped.subarray(-32)]);
  for (const [aadName, aad] of [
    ["aad-none", undefined],
    ["aad-eufy-security", Buffer.from("eufy security")],
  ] as const) {
    for (const [keyName, key] of keys) {
      try {
        const d = createDecipheriv("aes-256-gcm", key, blob.subarray(...NONCE));
        if (aad) d.setAAD(aad);
        d.setAuthTag(blob.subarray(...TAG));
        const jpeg = Buffer.concat([d.update(blob.subarray(CT_OFFSET)), d.final()]);
        return { jpeg, variant: `${aadName}/${keyName}` };
      } catch {
        /* tag did not verify */
      }
    }
  }
  return undefined;
}

async function fetchVaultKey(
  pincodeId: number,
  deps: V8VaultDeps,
): Promise<V8VaultOutcome | { privHex: string; scheme: string }> {
  let userId = deps.userId;
  try {
    const list = await deps.post<{ list?: { user_id?: string; pincode_id?: number }[] }>(
      "/v3/app/cloud/get_safebox_etoe_pincode_list",
      {},
    );
    const entries = Array.isArray(list) ? list : (list?.list ?? []);
    const own = entries.find((v: { pincode_id?: number }) => v.pincode_id === pincodeId);
    if (own?.user_id) userId = own.user_id;
    else if (!userId) {
      const ids = entries.map((v: { pincode_id?: number }) => v.pincode_id).join(", ") || "none";
      return { phase: "list", detail: `no vault with pincode_id ${pincodeId} (vaults: ${ids})` };
    }
  } catch (e) {
    if (!userId) return { phase: "list", detail: message(e) };
  }
  let res: { private_key?: string; public_key?: string };
  try {
    res = await deps.post("/v3/app/cloud/get_safebox_etoe_key", {
      user_id: userId,
      pincode_id: pincodeId,
      password: sha256(Buffer.from(deps.vaultPassword, "utf8")).toString("hex"),
    });
  } catch (e) {
    const detail = message(e);
    if (detail.includes(ATTEMPT_LIMIT)) {
      return { phase: "locked", detail: `${detail}: the app's attempt limit. Stop, and do not retry for now.` };
    }
    return { phase: "fetch", detail };
  }
  if (!res?.private_key || !res?.public_key) {
    return { phase: "fetch", detail: `no key in response (fields: ${Object.keys(res ?? {}).join(", ") || "none"})` };
  }
  const got = unwrapVaultKey(asBytes(res.private_key), asBytes(res.public_key), deps.vaultPassword);
  return got ?? { phase: "no-scheme", detail: "no unwrap regenerated the vault's public key" };
}

/**
 * EXPERIMENTAL. Fetch the owner's vault key by password and decode a v8 blob. Returns the JPEG with the unwrap
 * scheme and image variant that verified, or the phase it stopped at. The key is fetched at most once per
 * `pincode_id` per process, so a wrong password costs one attempt, not one per image.
 */
export async function decodeImageV8WithVault(blob: Buffer, deps: V8VaultDeps): Promise<V8VaultOutcome> {
  if (!isV8Image(blob)) return { phase: "not-v8" };
  const pincodeId = blob[PIN_OFFSET]!;
  let pending = fetched.get(pincodeId);
  if (!pending) fetched.set(pincodeId, (pending = fetchVaultKey(pincodeId, deps)));
  const key = await pending;
  if (!("privHex" in key)) return key;
  const out = decodeV8Variants(blob, key.privHex);
  if (!out) return { phase: "decode", scheme: key.scheme, detail: "key verified but no image variant's tag verified" };
  return { jpeg: out.jpeg, scheme: key.scheme, imageVariant: out.variant };
}

/** Tests only: forget the once-per-process key fetches. */
export function resetVaultFetchesForTests(): void {
  fetched.clear();
}
