/**
 * The vault-password path for v8 images: {@link decodeImageV8} needs the account's vault private key, which an
 * account with Local Advanced Encryption holds escrowed under the owner's vault password. The key is fetched the
 * way `EncryptSetupFindPresenter` does in the 6.1.10 app:
 *
 * 1. `get_safebox_etoe_pincode_list` names each vault as `(user_id, pincode_id)`. The `user_id` is the eufy
 *    account's own id, not the Anker Passport id a session's `auth.userId` holds.
 * 2. `get_safebox_etoe_key` with `{ user_id, pincode_id, password: sha256hex(vaultPassword) }` answers the vault's
 *    `public_key` and its wrapped `private_key`. The app shows code 110001 as its attempt-limit hint
 *    (`encrypt_find_key_error_limit_hint`), so a decoder keeps every answer this call gets from the server and
 *    asks again only after a request that got none.
 * 3. For a vault other than `pincode_id` 1, `private_key` is AES-128-CBC under the password padded with `"0"` to 16
 *    characters, zero IV, PKCS7 (`AESUtils.h`, "decryptKeyByCBC"), giving the 32-byte P-256 scalar. The scalar is
 *    accepted only when it regenerates the vault's `public_key`.
 */
import { createDecipheriv, createECDH, createHash } from "node:crypto";
import { decodeImageV8, isV8Image } from "./decodeImageV8.js";
import { MegaApiError } from "./mega-client.js";

/** The signed security-app POST a vault decoder needs, so it stays decoupled from the client. */
export interface V8VaultDeps {
  /** A signed POST to the eufylife security-app host. */
  post: <T = unknown>(path: string, body: Record<string, unknown>) => Promise<T>;
  /** The owner's Local Advanced Encryption vault password. */
  vaultPassword: string;
}

/** A decoded v8 image, or the step a decode stopped at. */
export type V8VaultOutcome =
  | { jpeg: Buffer }
  | { phase: "no-password" | "not-v8" | "list" | "fetch" | "locked" | "unwrap" | "decode"; detail?: string };

const PIN_OFFSET = 33;
const ATTEMPT_LIMIT = 110001;

const sha256hex = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");
const asBytes = (s: string) =>
  /^[0-9a-f]+$/i.test(s) && s.length % 2 === 0 ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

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

/** The vault's private key (hex) unwrapped from `wrapped` under `password`, only when it regenerates `pub`. */
export function unwrapVaultKey(wrapped: Buffer, pub: Buffer, password: string): string | undefined {
  try {
    const key = Buffer.from(password.padEnd(16, "0").slice(0, 16), "utf8");
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16));
    return matchingScalar(Buffer.concat([d.update(wrapped), d.final()]), pub);
  } catch {
    return undefined;
  }
}

type Stopped = Exclude<V8VaultOutcome, { jpeg: Buffer }>;

/** A key lookup's result, and whether it is the server's own answer to the key call and so is kept. */
interface Lookup {
  key: string | Stopped;
  keep: boolean;
}

/** Whether `e` is an answer from the server (an envelope with a code) rather than a request that got none. */
const answered = (e: unknown) => e instanceof MegaApiError && e.code !== undefined;

/**
 * A v8 decoder for one account. Each vault's key is asked for at most once at a time, and every answer the key call
 * gets from the server is kept for the decoder's life: the key, the attempt limit, a refusal, an answer without a key
 * and a key that does not match the vault's public key. A wrong password therefore costs one attempt per vault, not
 * one per image. The vault list, which spends no attempt, is asked again on the next image, and so is the key after a
 * request that got no answer.
 */
export function createV8VaultDecoder(deps: V8VaultDeps): (blob: Buffer) => Promise<V8VaultOutcome> {
  const keys = new Map<number, Promise<Lookup>>();

  /** The `user_id` the vault list names for `pincodeId`, or the step it stopped at. */
  async function vaultUser(pincodeId: number): Promise<string | Stopped> {
    try {
      const list = await deps.post<{ list?: { user_id?: string; pincode_id?: number }[] }>(
        "/v3/app/cloud/get_safebox_etoe_pincode_list",
        {},
      );
      const entries = Array.isArray(list) ? list : (list?.list ?? []);
      const own = entries.find((v: { pincode_id?: number }) => v.pincode_id === pincodeId);
      return own?.user_id ?? { phase: "list", detail: `no vault with pincode_id ${pincodeId}` };
    } catch (e) {
      return { phase: "list", detail: message(e) };
    }
  }

  async function lookup(pincodeId: number): Promise<Lookup> {
    const userId = await vaultUser(pincodeId);
    if (typeof userId !== "string") return { key: userId, keep: false };
    let res: { private_key?: string; public_key?: string };
    try {
      res = await deps.post("/v3/app/cloud/get_safebox_etoe_key", {
        user_id: userId,
        pincode_id: pincodeId,
        password: sha256hex(deps.vaultPassword),
      });
    } catch (e) {
      const detail = message(e);
      const locked = e instanceof MegaApiError && e.code === ATTEMPT_LIMIT;
      return { key: { phase: locked ? "locked" : "fetch", detail }, keep: answered(e) };
    }
    if (!res?.private_key || !res?.public_key)
      return { key: { phase: "fetch", detail: "no key in the answer" }, keep: true };
    const privHex = unwrapVaultKey(asBytes(res.private_key), asBytes(res.public_key), deps.vaultPassword);
    return {
      key: privHex ?? { phase: "unwrap", detail: "the unwrapped key does not match the vault's public key" },
      keep: true,
    };
  }

  return async (blob) => {
    if (!isV8Image(blob)) return { phase: "not-v8" };
    const pincodeId = blob[PIN_OFFSET]!;
    let pending = keys.get(pincodeId);
    if (!pending) {
      pending = lookup(pincodeId);
      keys.set(pincodeId, pending);
      void pending.then(({ keep }) => {
        if (!keep && keys.get(pincodeId) === pending) keys.delete(pincodeId);
      });
    }
    const { key } = await pending;
    if (typeof key !== "string") return key;
    const jpeg = decodeImageV8(blob, key);
    return jpeg ? { jpeg } : { phase: "decode" };
  };
}
