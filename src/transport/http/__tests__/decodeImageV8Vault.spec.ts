import { createCipheriv, createECDH, createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eciesWrap } from "../../p2p/codec.js";
import { createV8VaultDecoder, unwrapVaultKey } from "../decodeImageV8Vault.js";

// Every vault, key and image here is synthetic.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64), Buffer.from([0xff, 0xd9])]);
const PASSWORD = "Synthetic1";
const PIN = 10;

/** A vault as the app uploads it: a P-256 keypair, the scalar AES-128-CBC sealed under the password padded to 16. */
function vault(password = PASSWORD) {
  const ecdh = createECDH("prime256v1");
  // Node hands back a scalar with a leading zero byte as 31 bytes; the app's 48-byte blob always seals 32.
  do ecdh.generateKeys();
  while (ecdh.getPrivateKey().length !== 32);
  const c = createCipheriv("aes-128-cbc", Buffer.from(password.padEnd(16, "0").slice(0, 16)), Buffer.alloc(16));
  return {
    ecdh,
    privHex: ecdh.getPrivateKey("hex"),
    publicKey: ecdh.getPublicKey().subarray(1).toString("base64url"),
    privateKey: Buffer.concat([c.update(ecdh.getPrivateKey()), c.final()]).toString("base64url"),
  };
}

/** A v8 blob sealed to `pub`, with the GCM `aad` given (the eufy security AAD by default). */
function v8(pub: Buffer, aad: Buffer | null = Buffer.from("eufy security")): Buffer {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const gcm = createCipheriv("aes-256-gcm", key, nonce);
  if (aad) gcm.setAAD(aad);
  const ct = Buffer.concat([gcm.update(JPEG), gcm.final()]);
  return Buffer.concat([
    Buffer.from("v8_eufysecurity:T8010P000000000E:", "latin1"),
    Buffer.from([PIN]),
    eciesWrap(key, pub),
    nonce,
    gcm.getAuthTag(),
    ct,
  ]);
}

/** A fake security-app POST answering the vault list and the key, recording every call. */
function cloud(v: ReturnType<typeof vault>, opts: { keyError?: string; userId?: string } = {}) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const post = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
    calls.push({ path, body });
    if (path.endsWith("get_safebox_etoe_pincode_list")) {
      return { list: [{ user_id: opts.userId ?? "eufy-user", pincode_id: PIN }] } as T;
    }
    if (opts.keyError) throw new Error(opts.keyError);
    return { user_id: "eufy-user", pincode_id: PIN, public_key: v.publicKey, private_key: v.privateKey } as T;
  };
  return { post, calls };
}

const pub = (v: ReturnType<typeof vault>) => v.ecdh.getPublicKey();

describe("unwrapVaultKey", () => {
  it("unwraps the scalar with AES-128-CBC under the password padded with 0 to 16, zero IV", () => {
    const v = vault();
    const wrapped = Buffer.from(v.privateKey, "base64url");
    expect(unwrapVaultKey(wrapped, Buffer.from(v.publicKey, "base64url"), PASSWORD)).toBe(v.privHex);
  });

  it("accepts nothing for a wrong password", () => {
    const v = vault();
    const wrapped = Buffer.from(v.privateKey, "base64url");
    expect(unwrapVaultKey(wrapped, Buffer.from(v.publicKey, "base64url"), "Wrong-password")).toBeUndefined();
  });
});

describe("createV8VaultDecoder", () => {
  it("asks for the key as the vault list's user, with the sha256 hex of the password, and decodes", async () => {
    const v = vault();
    const { post, calls } = cloud(v, { userId: "vault-owner" });
    const decode = createV8VaultDecoder({ post, userId: "passport-id", vaultPassword: PASSWORD });
    expect(await decode(v8(pub(v)))).toEqual({ jpeg: JPEG });
    const keyCall = calls.find((c) => c.path.endsWith("get_safebox_etoe_key"))!;
    expect(keyCall.body).toEqual({
      user_id: "vault-owner",
      pincode_id: PIN,
      password: createHash("sha256").update(PASSWORD).digest("hex"),
    });
  });

  it("fetches each vault's key once for every image it decodes", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD });
    await decode(v8(pub(v)));
    await decode(v8(pub(v)));
    expect(calls.filter((c) => c.path.endsWith("get_safebox_etoe_key"))).toHaveLength(1);
  });

  it("stops at the attempt limit (110001) and never asks again", async () => {
    const v = vault();
    const { post, calls } = cloud(v, { keyError: "security app 110001: too many attempts" });
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "locked" });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "locked" });
    expect(calls.filter((c) => c.path.endsWith("get_safebox_etoe_key"))).toHaveLength(1);
  });

  it("spends one attempt on a wrong password, then keeps the refusal", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: "Wrong-password" });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "unwrap" });
    await decode(v8(pub(v)));
    expect(calls.filter((c) => c.path.endsWith("get_safebox_etoe_key"))).toHaveLength(1);
  });

  it("answers decode for an image the key opens but the AAD does not", async () => {
    const v = vault();
    const decode = createV8VaultDecoder({ post: cloud(v).post, vaultPassword: PASSWORD });
    expect(await decode(v8(pub(v), null))).toEqual({ phase: "decode" });
  });

  it("answers not-v8 for anything else, without asking the cloud", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD });
    expect(await decode(JPEG)).toEqual({ phase: "not-v8" });
    expect(calls).toEqual([]);
  });
});
