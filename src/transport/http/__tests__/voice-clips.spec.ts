import { afterEach, describe, expect, it, vi } from "vitest";

import { MegaHttpClient } from "../mega-client.js";

/** `GET v3/voice/response/lists/{device_sn}` on the security host. */
describe("MegaHttpClient.getVoiceClips", () => {
  afterEach(() => vi.unstubAllGlobals());

  const client = (reply: unknown, status = 200) => {
    const mega = new MegaHttpClient({
      email: "synthetic@example.invalid",
      password: "synthetic",
      countryCode: "US",
      region: "us-pr",
    });
    (mega as unknown as { ensureSessionKey: () => Promise<unknown> }).ensureSessionKey = async () => ({
      keyIdent: "ident-0",
      shareKey: Buffer.alloc(32, 1).toString("hex"),
    });
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(JSON.stringify(reply), { status }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return { mega, fetchMock };
  };

  it("reads the device's rows, `voice_type` 0 being one eufy ships", async () => {
    const { mega, fetchMock } = client({
      code: 0,
      data: [
        { voice_id: 1, desc: "Leave it", voice_link: "https://cloud.invalid/1", voice_type: 0 },
        { voice_id: 9, desc: "Mine", voice_link: "https://cloud.invalid/9", voice_type: 1 },
      ],
    });
    expect(await mega.getVoiceClips("T8213P0000000000")).toEqual([
      { voiceId: 1, name: "Leave it", path: "https://cloud.invalid/1", custom: false },
      { voiceId: 9, name: "Mine", path: "https://cloud.invalid/9", custom: true },
    ]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://security-app.eufylife.com/v3/voice/response/lists/T8213P0000000000");
    expect(init).toMatchObject({ method: "GET", headers: { "app-tab": "eufy_security", "x-key-ident": "ident-0" } });
  });

  it("answers an empty list for a device with none, and throws on a refusal", async () => {
    expect(await client({ code: 0, data: null }).mega.getVoiceClips("T8213P0000000000")).toEqual([]);
    await expect(client({ code: 26006, msg: "no" }).mega.getVoiceClips("T8213P0000000000")).rejects.toThrow(/26006/);
  });

  it.each([463, 403])("drops the session key it signed with on HTTP %i", async (status) => {
    const { mega } = client({ code: 4404 }, status);
    const internals = mega as unknown as {
      ensureSessionKey: () => Promise<unknown>;
      sessionKeys: Map<string, unknown>;
    };
    const host = "security-app.eufylife.com";
    const entry = await internals.ensureSessionKey();
    internals.ensureSessionKey = async () => entry;
    internals.sessionKeys.set(host, entry);
    await expect(mega.getVoiceClips("T8213P0000000000")).rejects.toThrow();
    expect(internals.sessionKeys.has(host)).toBe(false);
  });
});
