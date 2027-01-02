import { createCipheriv, createECDH, createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eciesWrap } from "../../p2p/codec.js";
import { createV8VaultDecoder } from "../decodeImageV8Vault.js";
import { MegaApiError } from "../mega-client.js";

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
    privateKey: Buffer.concat([c.update(ecdh.getPrivateKey()), c.final()]).toString("base64"),
  };
}

/** A v8 blob sealed to `pub` for vault `pin`, with the GCM `aad` given (the eufy security AAD by default). */
function v8(pub: Buffer, aad: Buffer | null = Buffer.from("eufy security"), pin = PIN): Buffer {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const gcm = createCipheriv("aes-256-gcm", key, nonce);
  if (aad) gcm.setAAD(aad);
  const ct = Buffer.concat([gcm.update(JPEG), gcm.final()]);
  return Buffer.concat([
    Buffer.from("v8_eufysecurity:T8010P000000000E:", "latin1"),
    Buffer.from([pin]),
    eciesWrap(key, pub),
    nonce,
    gcm.getAuthTag(),
    ct,
  ]);
}

/** A server's refusal: an envelope with a non-zero code. */
const refused = (code: number) =>
  new MegaApiError(`/v3/app/cloud/get_safebox_etoe_key failed (200/${code})`, code, 200);

/**
 * A fake security-app POST answering the vault list, the hint and the key, recording every call. `listErrors`,
 * `hintErrors` and `keyErrors` are thrown in turn by their calls, one per call, before they answer.
 */
function cloud(
  v: ReturnType<typeof vault>,
  opts: {
    hintErrors?: Error[];
    keyErrors?: Error[];
    listErrors?: Error[];
    userId?: string;
    vaults?: { user_id?: string; pincode_id?: number }[];
  } = {},
) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const hintErrors = [...(opts.hintErrors ?? [])];
  const keyErrors = [...(opts.keyErrors ?? [])];
  const listErrors = [...(opts.listErrors ?? [])];
  const post = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
    calls.push({ path, body });
    if (path.endsWith("get_safebox_etoe_pincode_list")) {
      const e = listErrors.shift();
      if (e) throw e;
      return { list: opts.vaults ?? [{ user_id: opts.userId ?? "eufy-user", pincode_id: PIN }] } as T;
    }
    if (path.endsWith("get_safebox_etoe_hint")) {
      const e = hintErrors.shift();
      if (e) throw e;
      return { user_id: "eufy-user", pincode_id: PIN, pincode_hint: "hint" } as T;
    }
    const e = keyErrors.shift();
    if (e) throw e;
    return { user_id: "eufy-user", pincode_id: PIN, private_key: v.privateKey } as T;
  };
  const keyCalls = () => calls.filter((c) => c.path.endsWith("get_safebox_etoe_key"));
  return { post, calls, keyCalls };
}

const pub = (v: ReturnType<typeof vault>) => v.ecdh.getPublicKey();

/** The station admin of every blob here, the user the fake vault list names by default. */
const admin = (serial: string) => (serial === "T8010P000000000E" ? "eufy-user" : undefined);

describe("createV8VaultDecoder", () => {
  it("asks for the key as the station's admin, with the sha256 hex of the password, and decodes", async () => {
    const v = vault();
    // A shared station: the list also names another owner's vault with the same pincode_id, first.
    const vaults = [
      { user_id: "other-owner", pincode_id: PIN },
      { user_id: "vault-owner", pincode_id: PIN },
    ];
    const { post, calls } = cloud(v, { vaults });
    const adminUserOf = (serial: string) => (serial === "T8010P000000000E" ? "vault-owner" : undefined);
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf });
    expect(await decode(v8(pub(v)))).toEqual({ jpeg: JPEG });
    const stamp = expect.stringMatching(/^\d+$/);
    const password = createHash("sha256").update(PASSWORD).digest("hex");
    expect(calls).toEqual([
      { path: "/v3/app/cloud/get_safebox_etoe_pincode_list", body: { transaction: stamp } },
      {
        path: "/v3/app/cloud/get_safebox_etoe_hint",
        body: { transaction: stamp, user_id: "vault-owner", pincode_id: PIN },
      },
      {
        path: "/v3/app/cloud/get_safebox_etoe_key",
        body: { transaction: "", user_id: "vault-owner", pincode_id: PIN, password },
      },
    ]);
  });

  it("asks no key when the hint is refused, and names the hint call", async () => {
    const v = vault();
    const hintErrors = [new MegaApiError("/v3/app/cloud/get_safebox_etoe_hint failed (200/100062)", 100062, 200)];
    const { post, keyCalls } = cloud(v, { hintErrors });
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(v8(pub(v)))).toEqual({
      phase: "fetch",
      detail: "/v3/app/cloud/get_safebox_etoe_hint failed (200/100062)",
    });
    expect(keyCalls()).toHaveLength(0);
  });

  it("asks nothing when no device names the station's admin", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: () => undefined });
    expect(await decode(v8(pub(v)))).toMatchObject({
      phase: "list",
      detail: "no admin user for station T8010P000000000E",
    });
    expect(calls).toEqual([]);
  });

  it("fetches each vault's key once for every image it decodes", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    await decode(v8(pub(v)));
    await decode(v8(pub(v)));
    expect(calls.filter((c) => c.path.endsWith("get_safebox_etoe_key"))).toHaveLength(1);
  });

  it("stops at the attempt limit (110001) and never asks again", async () => {
    const v = vault();
    const { post, keyCalls } = cloud(v, { keyErrors: [refused(110001)] });
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "locked" });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "locked" });
    expect(keyCalls()).toHaveLength(1);
  });

  it("keeps any other refusal from the server, so it is not asked again", async () => {
    const v = vault();
    const { post, keyCalls } = cloud(v, { keyErrors: [refused(100062)] });
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "fetch" });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "fetch" });
    expect(keyCalls()).toHaveLength(1);
  });

  it("asks for the key again after a coded failure that did not come with HTTP 200", async () => {
    const v = vault();
    const cooldown = new MegaApiError("/v3/app/cloud/get_safebox_etoe_key failed (401/26050)", 26050, 401);
    const { post, keyCalls } = cloud(v, { keyErrors: [cooldown] });
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "fetch" });
    expect(await decode(v8(pub(v)))).toEqual({ jpeg: JPEG });
    expect(keyCalls()).toHaveLength(2);
  });

  it("asks for the key again after a request that got no answer", async () => {
    const v = vault();
    const dropped = [new Error("socket hang up"), new MegaApiError("failed (502/undefined)", undefined, 502)];
    const { post, keyCalls } = cloud(v, { keyErrors: dropped });
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "fetch" });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "fetch" });
    expect(await decode(v8(pub(v)))).toEqual({ jpeg: JPEG });
    expect(keyCalls()).toHaveLength(3);
  });

  it("never asks for the key when the vault list fails or names no vault, and asks the list again", async () => {
    const v = vault();
    const failing = cloud(v, { listErrors: [new Error("timeout")] });
    const decode = createV8VaultDecoder({ post: failing.post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "list", detail: "timeout" });
    expect(failing.keyCalls()).toHaveLength(0);
    expect(await decode(v8(pub(v)))).toEqual({ jpeg: JPEG });

    const empty = cloud(v, { vaults: [{ user_id: "eufy-user", pincode_id: PIN + 1 }, { pincode_id: PIN }] });
    const decodeEmpty = createV8VaultDecoder({ post: empty.post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decodeEmpty(v8(pub(v)))).toMatchObject({ phase: "list" });
    await decodeEmpty(v8(pub(v)));
    expect(empty.keyCalls()).toHaveLength(0);
    expect(empty.calls).toHaveLength(2);
  });

  it("asks once for images decoded at the same time", async () => {
    const v = vault();
    const { post, keyCalls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    const out = await Promise.all([decode(v8(pub(v))), decode(v8(pub(v))), decode(v8(pub(v)))]);
    expect(out).toEqual([{ jpeg: JPEG }, { jpeg: JPEG }, { jpeg: JPEG }]);
    expect(keyCalls()).toHaveLength(1);
  });

  it("spends one attempt on a wrong password, then keeps the refusal", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: "Wrong-password", adminUserOf: admin });
    expect(await decode(v8(pub(v)))).toMatchObject({ phase: "unwrap" });
    await decode(v8(pub(v)));
    expect(calls.filter((c) => c.path.endsWith("get_safebox_etoe_key"))).toHaveLength(1);
  });

  it("answers decode for an image the key opens but the AAD does not", async () => {
    const v = vault();
    const decode = createV8VaultDecoder({ post: cloud(v).post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(v8(pub(v), null))).toEqual({ phase: "decode" });
  });

  it("never asks the cloud for a legacy pincode_id 1 vault", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(v8(pub(v), undefined, 1))).toMatchObject({ phase: "decode" });
    expect(calls).toEqual([]);
  });

  it("answers not-v8 for anything else, without asking the cloud", async () => {
    const v = vault();
    const { post, calls } = cloud(v);
    const decode = createV8VaultDecoder({ post, vaultPassword: PASSWORD, adminUserOf: admin });
    expect(await decode(JPEG)).toEqual({ phase: "not-v8" });
    expect(calls).toEqual([]);
  });
});
