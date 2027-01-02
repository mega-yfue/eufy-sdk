/**
 * The vault-password path for v8 images: {@link decodeImageV8} needs the account's vault private key, which an
 * account with Local Advanced Encryption holds escrowed under the owner's vault password. The key is fetched the
 * way `EncryptSetupFindPresenter` does in the 6.1.10 app, for the vault `SecureDecoderHelper.decryptV8AesKey` opens
 * an image with:
 *
 * 1. The vault belongs to the station's admin: the `member.admin_user_id` of the first device whose serial or parent
 *    serial is the image's station serial (bytes 16..32), and it is that user's vault for the image's `pincode_id`.
 *    `get_safebox_etoe_pincode_list` names each vault as `(user_id, pincode_id)`, so an account that also sees
 *    another owner's shared station lists that owner's vaults too.
 * 2. `get_safebox_etoe_hint` with the same `user_id` and `pincode_id` and no password. The app asks it before the key,
 *    and asks no key when it fails.
 * 3. `get_safebox_etoe_key` with `{ transaction: "", user_id, pincode_id, password: sha256hex(vaultPassword) }` answers
 *    the vault's `private_key`, base64. The app shows code 110001 as its attempt-limit hint
 *    (`encrypt_find_key_error_limit_hint`).
 * 4. For a vault other than `pincode_id` 1, `private_key` is AES-128-CBC under the password padded with `"0"` to 16
 *    characters, zero IV, PKCS7 (`AESUtils.h`, "decryptKeyByCBC"), and the whole plaintext is the 32-byte P-256
 *    scalar. The app sealed it from a 32-byte scalar, so a 48-byte `private_key` opens to exactly 32 bytes only under
 *    the right password: any other password would need all 16 padding bytes to come out as `0x10`.
 *
 * A `pincode_id` 1 vault holds a legacy RSA key, which {@link decodeImageV8} does not open, so it is never asked for.
 */
import { createDecipheriv, createHash } from "node:crypto";
import { decodeImageV8, isV8Image } from "./decodeImageV8.js";
import { MegaApiError } from "./mega-client.js";
import { transactionStamp } from "./transaction.js";

/** The signed security-app POST a vault decoder needs, so it stays decoupled from the client. */
interface V8VaultDeps {
  /** A signed POST to the eufylife security-app host. */
  post: <T = unknown>(path: string, body: Record<string, unknown>) => Promise<T>;
  /** The owner's Local Advanced Encryption vault password. */
  vaultPassword: string;
  /** The `member.admin_user_id` of the station `serial` names, or undefined when no device states one. */
  adminUserOf: (serial: string) => string | undefined;
}

/** A decoded v8 image, or the step a decode stopped at. */
export type V8VaultOutcome =
  | { jpeg: Buffer }
  | { phase: "no-password" | "not-v8" | "list" | "fetch" | "locked" | "unwrap" | "decode"; detail?: string };

type Stopped = Exclude<V8VaultOutcome, { jpeg: Buffer }>;

const SERIAL_OFFSET = 16;
const PIN_OFFSET = 33;
const LEGACY_PIN = 1;
const ATTEMPT_LIMIT = 110001;
const SCALAR_LEN = 32;

const sha256hex = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The vault's private key (hex) unwrapped from `wrapped` under `password`, or undefined for any other password. */
function unwrapVaultKey(wrapped: Buffer, password: string): string | undefined {
  try {
    const key = Buffer.from(password.padEnd(16, "0").slice(0, 16), "utf8");
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16));
    const scalar = Buffer.concat([d.update(wrapped), d.final()]);
    return scalar.length === SCALAR_LEN ? scalar.toString("hex") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a failed hint or key call is the server's settled answer: the attempt limit, or a refusal that came back with
 * HTTP 200. A request with no answer, a non-200 status (a rate limit, a captcha cooldown, a server error) and a
 * thrown non-API error are asked again.
 */
const settled = (e: unknown) =>
  e instanceof MegaApiError && e.code !== undefined && (e.code === ATTEMPT_LIMIT || e.status === 200);

/**
 * A v8 decoder for one account. Each vault's key is asked for at most once at a time, and the server's settled
 * answer to the hint or key call is kept for the decoder's life: the key, the attempt limit, a refusal, an answer
 * without a key and a key the password does not open. A wrong password therefore costs one attempt per vault, not one
 * per image. The vault list, which spends no attempt, is asked again on the next image, and so is the key after any
 * other failure.
 */
export function createV8VaultDecoder(deps: V8VaultDeps): (blob: Buffer) => Promise<V8VaultOutcome> {
  /** Pending and settled results, by `user_id` and `pincode_id`. */
  const keys = new Map<string, Promise<string | Stopped>>();

  /** Whether the vault list names `userId`'s vault `pincodeId`, or the step it stopped at. */
  async function listed(userId: string, pincodeId: number): Promise<true | Stopped> {
    try {
      const list = await deps.post<{ list?: { user_id?: string; pincode_id?: number }[] }>(
        "/v3/app/cloud/get_safebox_etoe_pincode_list",
        { transaction: transactionStamp() },
      );
      const entries = Array.isArray(list) ? list : (list?.list ?? []);
      return entries.some((v) => v.pincode_id === pincodeId && v.user_id === userId)
        ? true
        : { phase: "list", detail: `no vault with pincode_id ${pincodeId} for the station's admin` };
    } catch (e) {
      return { phase: "list", detail: message(e) };
    }
  }

  /** The vault's key, or the step it stopped at. An unsettled result leaves `keys` so the next image asks again. */
  async function lookup(id: string, userId: string, pincodeId: number): Promise<string | Stopped> {
    const found = await listed(userId, pincodeId);
    if (found !== true) {
      keys.delete(id);
      return found;
    }
    let res: { private_key?: string };
    try {
      await deps.post("/v3/app/cloud/get_safebox_etoe_hint", {
        transaction: transactionStamp(),
        user_id: userId,
        pincode_id: pincodeId,
      });
      res = await deps.post("/v3/app/cloud/get_safebox_etoe_key", {
        transaction: "",
        user_id: userId,
        pincode_id: pincodeId,
        password: sha256hex(deps.vaultPassword),
      });
    } catch (e) {
      if (!settled(e)) keys.delete(id);
      const locked = e instanceof MegaApiError && e.code === ATTEMPT_LIMIT;
      return { phase: locked ? "locked" : "fetch", detail: message(e) };
    }
    if (!res?.private_key) return { phase: "fetch", detail: "no key in the answer" };
    return (
      unwrapVaultKey(Buffer.from(res.private_key, "base64"), deps.vaultPassword) ?? {
        phase: "unwrap",
        detail: "the vault password does not open the key",
      }
    );
  }

  return async (blob) => {
    if (!isV8Image(blob)) return { phase: "not-v8" };
    const pincodeId = blob[PIN_OFFSET]!;
    if (pincodeId === LEGACY_PIN) return { phase: "decode", detail: "pincode_id 1 is a legacy RSA vault" };
    const serial = blob.subarray(SERIAL_OFFSET, PIN_OFFSET - 1).toString("latin1");
    const userId = deps.adminUserOf(serial);
    if (!userId) return { phase: "list", detail: `no admin user for station ${serial}` };
    const id = `${userId}:${pincodeId}`;
    let pending = keys.get(id);
    if (!pending) {
      pending = lookup(id, userId, pincodeId);
      keys.set(id, pending);
    }
    const key = await pending;
    if (typeof key !== "string") return key;
    const jpeg = decodeImageV8(blob, key);
    return jpeg ? { jpeg } : { phase: "decode" };
  };
}
