import { createCipheriv, createECDH, createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { eciesWrap } from "../../p2p/codec.js";
import {
  decodeImageV8WithVault,
  decodeV8Variants,
  resetVaultFetchesForTests,
  unwrapVaultKey,
} from "../decodeImageV8Vault.js";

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

/** A v8 blob sealed to `pub`, with the GCM `aad` given (none by default). */
function v8(pub: Buffer, aad?: Buffer): Buffer {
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

beforeEach(() => resetVaultFetchesForTests());

describe("unwrapVaultKey", () => {
  it("unwraps the scalar with AES-128-CBC under the password padded with 0 to 16, zero IV", () => {
    const v = vault();
    const got = unwrapVaultKey(Buffer.from(v.privateKey, "base64url"), Buffer.from(v.publicKey, "base64url"), PASSWORD);
    expect(got).toEqual({ privHex: v.privHex, scheme: "aes-128-cbc/pad0-16/iv-zero/pkcs7" });
  });

  it("accepts nothing for a wrong password", () => {
    const v = vault();
    const pub = Buffer.from(v.publicKey, "base64url");
    expect(unwrapVaultKey(Buffer.from(v.privateKey, "base64url"), pub, "Synthetic2")).toBeUndefined();
  });
});

describe("decodeV8Variants", () => {
  it("names the variant whose GCM tag verified: no AAD", () => {
    const v = vault();
    expect(decodeV8Variants(v8(v.ecdh.getPublicKey()), v.privHex)).toEqual({
      jpeg: JPEG,
      variant: "aad-none/key-first32",
    });
  });

  it("names the variant whose GCM tag verified: the eufy security AAD", () => {
    const v = vault();
    const blob = v8(v.ecdh.getPublicKey(), Buffer.from("eufy security"));
    expect(decodeV8Variants(blob, v.privHex)?.variant).toBe("aad-eufy-security/key-first32");
  });

  it("answers nothing for another vault's key", () => {
    expect(decodeV8Variants(v8(vault().ecdh.getPublicKey()), vault().privHex)).toBeUndefined();
  });
});

describe("decodeImageV8WithVault", () => {
  it("asks for the key as the vault list's user, with the sha256 hex of the password, and decodes", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const out = await decodeImageV8WithVault(v8(v.ecdh.getPublicKey()), {
      post,
      userId: "anker-id",
      vaultPassword: PASSWORD,
    });
    expect(out.jpeg).toEqual(JPEG);
    expect(out.imageVariant).toBe("aad-none/key-first32");
    expect(calls[1]).toEqual({
      path: "/v3/app/cloud/get_safebox_etoe_key",
      body: {
        user_id: "eufy-user",
        pincode_id: PIN,
        password: createHash("sha256").update(PASSWORD).digest("hex"),
      },
    });
  });

  it("stops at the attempt limit (110001) and never asks again in the same process", async () => {
    const v = vault();
    const { post, calls } = cloud(v, { keyError: "get_safebox_etoe_key failed (200/110001)" });
    const deps = { post, vaultPassword: PASSWORD };
    expect((await decodeImageV8WithVault(v8(v.ecdh.getPublicKey()), deps)).phase).toBe("locked");
    expect((await decodeImageV8WithVault(v8(v.ecdh.getPublicKey()), deps)).phase).toBe("locked");
    expect(calls.filter((c) => c.path.endsWith("get_safebox_etoe_key"))).toHaveLength(1);
  });
});
