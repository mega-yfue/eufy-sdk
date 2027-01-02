import { afterEach, describe, expect, it, vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";
import { MegaApiError } from "../../transport/http/mega-client.js";

afterEach(() => vi.restoreAllMocks());

const V8 = Buffer.concat([Buffer.from("v8_eufysecurity:T8010P000000000E:", "latin1"), Buffer.alloc(200, 10)]);

describe("decodeV8Image", () => {
  it("answers no-password without asking the cloud when no vault password is set", async () => {
    const eufy = new EufyMega({ email: "t@example.com", password: "x", autoRealtime: false });
    const post = vi.spyOn((eufy as any).mega, "securityAppPost");
    expect(await eufy.decodeV8Image(V8)).toEqual({ phase: "no-password" });
    expect(post).not.toHaveBeenCalled();
  });

  it("asks the vault key once for the client's life after the server refuses it", async () => {
    const eufy = new EufyMega({ email: "t@example.com", password: "x", autoRealtime: false, vaultPassword: "pw" });
    // An attached camera whose parent is the image's station, administered by "u".
    vi.spyOn((eufy as any).registry, "list").mockReturnValue([
      { sn: "T8113P0000000001", raw: { parent_sn: "T8010P000000000E", member: { admin_user_id: "u" } } },
    ]);
    const post = vi.spyOn((eufy as any).mega, "securityAppPost").mockImplementation(async (path: unknown) => {
      if (String(path).endsWith("get_safebox_etoe_pincode_list")) return { list: [{ user_id: "u", pincode_id: 10 }] };
      if (String(path).endsWith("get_safebox_etoe_hint")) return {};
      throw new MegaApiError("get_safebox_etoe_key failed (200/110001)", 110001, 200);
    });
    expect(await eufy.decodeV8Image(V8)).toMatchObject({ phase: "locked" });
    expect(await eufy.decodeV8Image(V8)).toMatchObject({ phase: "locked" });
    expect(post.mock.calls.filter(([p]) => String(p).endsWith("get_safebox_etoe_key"))).toHaveLength(1);
  });
});
