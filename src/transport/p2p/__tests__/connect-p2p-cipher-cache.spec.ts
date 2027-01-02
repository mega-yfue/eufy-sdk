import { describe, it, expect, vi } from "vitest";
import type { EufyDevice } from "../../../core/types.js";
import type { P2PRouterDeps } from "../command-router.js";
import type { P2PSessionConfig } from "../p2p-session.js";
import { noopLogger } from "../../../core/logger.js";
import { traceCollector } from "./session-fixtures.js";

/**
 * `P2PCommandRouter.ensureStation`'s `resolveCipherKey` closure (the level-2 key negotiator handed to
 * `P2PSession`) — verifies a failed `get_ciphers()` call does NOT get cached, so a later invocation
 * (a later signCode-2/8 frame on the same long-lived session) retries instead of permanently returning
 * the poisoned `undefined`. Mirrors `detect_local_ip.spec.ts`'s "does NOT poison the cache" pattern for
 * a different cache with the same failure-mode bug.
 *
 * `P2PSession` is mocked to a bare `EventEmitter` (no real socket/connect) purely to capture the
 * config passed to its constructor — the callback under test is the router's own code, not anything
 * session-internal.
 */
let capturedConfig: P2PSessionConfig | undefined;
const resolveCipherKey = (cipherId: number, version = 8) => capturedConfig!.resolveCipherKey!(cipherId, version);

vi.mock("../p2p-session.js", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  class FakeP2PSession extends EventEmitter {
    isConnected = true;
    hasLevel2Key = false;
    constructor(opts: P2PSessionConfig) {
      super();
      capturedConfig = opts;
    }
    connect = vi.fn(async () => {});
  }
  return { ...(await importOriginal<typeof import("../p2p-session.js")>()), P2PSession: FakeP2PSession };
});

const { P2PCommandRouter } = await import("../command-router.js");

const DEVICE: EufyDevice = {
  sn: "T8531K0000000000",
  model: "T8531",
  category: "eufy_security",
  deviceClass: "camera",
  api: "mega",
  realtime: "p2p",
  p2pDid: "XXXXXXX-000000-XXXXX",
  // A member the owner shared the device with: the signed-in user `u1` is the member, the owner the admin.
  raw: { member: { admin_user_id: "0".repeat(40), member_user_id: "u1", member_type: 1 } },
};

function makeDeps(
  getCiphers: ReturnType<typeof vi.fn>,
  logger?: P2PRouterDeps["logger"],
  onError: P2PRouterDeps["onError"] = () => {},
  device = DEVICE,
): P2PRouterDeps {
  return {
    ...(logger ? { logger } : {}),
    mega: {
      // A session whose login reply carried both ids: member records state the account's `user_id`, `u1`.
      auth: { userId: "ap1", authToken: "t", accountUserId: "u1" },
      getDskKeys: vi.fn().mockResolvedValue({}),
      getCiphers,
    } as unknown as P2PRouterDeps["mega"],
    listDevices: () => [device],
    ensureDevices: async () => {},
    onConnect: () => {},
    onClose: () => {},
    onError,
    onLevel2Ready: () => {},
    onFrame: () => {},
  };
}

describe("P2PCommandRouter.ensureStation — the account a station is connected under", () => {
  /** `IUser.getUid` is `AnkerAccountManager.e`: the admin only for a member record of the signed-in user. */
  it.each([
    ["a shared member's record, the owner", { member_user_id: "u1", member_type: 1 }, "0".repeat(40)],
    ["a member_type 2 record, the user's own id", { member_user_id: "u1", member_type: 2 }, "u1"],
    ["another user's member record, the user's own id", { member_user_id: "u2", member_type: 1 }, "u1"],
    ["a record stating no admin, the user's own id", { admin_user_id: "", member_user_id: "u1" }, "u1"],
  ])("quotes for %s", async (_, member, expected) => {
    const getCiphers = vi.fn().mockResolvedValue([{ cipher_id: 97, ecc_private_key: "cafebabe" }]);
    const device = { ...DEVICE, raw: { member: { admin_user_id: "0".repeat(40), ...member } } };
    await new P2PCommandRouter(makeDeps(getCiphers, undefined, undefined, device)).ensureStation(DEVICE.sn);

    await resolveCipherKey(97);
    expect([capturedConfig!.userId, getCiphers.mock.calls[0]![1]]).toEqual([expected, expected]);
  });
});

describe("P2PCommandRouter.ensureStation — resolveCipherKey cache", () => {
  /**
   * `ConnectKeyFactory.a` asks again once when its first pass leaves no key, ends the lookup on a call that fails,
   * and caches only a key.
   */
  it("asks a lookup that yields no key once more, ends one that fails, and does NOT cache the miss", async () => {
    const getCiphers = vi
      .fn()
      .mockResolvedValueOnce([{ cipher_id: 97 }])
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce([{ cipher_id: 97, ecc_private_key: "deadbeef" }]);
    const onError = vi.fn();
    const router = new P2PCommandRouter(makeDeps(getCiphers, undefined, onError));

    await router.ensureStation(DEVICE.sn);
    expect(await resolveCipherKey(97)).toBeUndefined();
    expect(getCiphers).toHaveBeenCalledTimes(2);
    expect(await resolveCipherKey(97)).toBeUndefined();
    expect(getCiphers).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(await resolveCipherKey(97)).toBe("deadbeef");
    expect(getCiphers).toHaveBeenCalledTimes(4);
  });

  it("DOES cache a successful get_ciphers() call — a later resolve does not re-fetch", async () => {
    const getCiphers = vi.fn().mockResolvedValue([{ cipher_id: 97, ecc_private_key: "cafebabe" }]);
    const router = new P2PCommandRouter(makeDeps(getCiphers));

    await router.ensureStation(DEVICE.sn);
    expect(await resolveCipherKey(97)).toBe("cafebabe");
    expect(await resolveCipherKey(97)).toBe("cafebabe");
    expect(getCiphers).toHaveBeenCalledTimes(1); // second resolve served from cache
  });

  /**
   * The app's two lookups: a version-8 gateway info asks with `station_sn` and keeps `ecc_private_key`, any other
   * version asks with `sn` and keeps `private_key`, each from the first entry whatever cipher it names.
   */
  it("asks by the gateway info's version and keeps that version's key from the first entry", async () => {
    const getCiphers = vi.fn().mockResolvedValue([
      { cipher_id: 12, ecc_private_key: "ecc-a", private_key: "rsa-a" },
      { cipher_id: 97, ecc_private_key: "cafebabe" },
    ]);
    const router = new P2PCommandRouter(makeDeps(getCiphers));
    await router.ensureStation(DEVICE.sn);

    expect(await resolveCipherKey(97, 1)).toBe("rsa-a");
    expect(getCiphers).toHaveBeenLastCalledWith([97], "0".repeat(40), DEVICE.sn, "sn");
    expect(await resolveCipherKey(98, 8)).toBe("ecc-a");
    expect(getCiphers).toHaveBeenLastCalledWith([98], "0".repeat(40), DEVICE.sn, "station_sn");
  });

  /** Material for the cipher that was asked for is the ordinary answer and states nothing. */
  it("says nothing where the answer names the cipher that was asked for", async () => {
    const { logger, traces } = traceCollector();
    const getCiphers = vi.fn().mockResolvedValue([{ cipher_id: 97, ecc_private_key: "cafebabe" }]);
    const router = new P2PCommandRouter(makeDeps(getCiphers, logger));

    await router.ensureStation(DEVICE.sn);
    expect(await resolveCipherKey(97)).toBe("cafebabe");

    expect(traces).toEqual([]);
  });

  /** Each answer is logged with its cipher ids and key lengths, never a key. */
  it("logs each get_ciphers answer at debug without key material", async () => {
    const lines: string[] = [];
    const logger = { ...noopLogger, debug: (m: string) => void lines.push(m) };
    const getCiphers = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ cipher_id: 206, private_key: "abcd" }]);
    const router = new P2PCommandRouter(makeDeps(getCiphers, logger));
    await router.ensureStation(DEVICE.sn);

    expect(await resolveCipherKey(206)).toBeUndefined();
    const logged = lines.filter((l) => l.includes("get_ciphers"));
    expect(logged).toEqual([
      `[p2p] ${DEVICE.sn} get_ciphers 206 by station_sn for another account, pass 1: 0 entries`,
      `[p2p] ${DEVICE.sn} get_ciphers 206 by station_sn for another account, pass 2: 1 entry [cipher_id 206: ecc_private_key absent, private_key 4 chars]`,
    ]);
    expect(logged.join("\n")).not.toContain("abcd");
  });

  it("says the user id asked for is the signed-in account's where it is", async () => {
    const lines: string[] = [];
    const logger = { ...noopLogger, debug: (m: string) => void lines.push(m) };
    const getCiphers = vi.fn().mockResolvedValue([{ cipher_id: 97, ecc_private_key: "cafebabe" }]);
    const device = { ...DEVICE, raw: { member: { admin_user_id: "", member_user_id: "u1" } } };
    await new P2PCommandRouter(makeDeps(getCiphers, logger, undefined, device)).ensureStation(DEVICE.sn);

    expect(await resolveCipherKey(97)).toBe("cafebabe");
    expect(lines.filter((l) => l.includes("get_ciphers"))).toEqual([
      `[p2p] ${DEVICE.sn} get_ciphers 97 by station_sn for the signed-in account, pass 1: 1 entry [cipher_id 97: ecc_private_key 8 chars, private_key absent]`,
    ]);
  });
});
