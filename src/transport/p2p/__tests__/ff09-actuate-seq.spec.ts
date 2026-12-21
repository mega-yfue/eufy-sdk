import { describe, expect, it, vi } from "vitest";
import { P2PCommandRouter, type P2PRouterDeps } from "../command-router.js";
import { connectedSession, type FakeP2PSession } from "./session-fixtures.js";

const LOCK_SN = "T8506P0000000000";
const STATION_SN = "T8010P0000000000";
const BRIDGE_SN = "T8021P0000000000";
const ME = "2222222222222222222222222222222222222222";

describe("an ff09 actuation over the lock's own P2P session", () => {
  const makeRouter = (stationSn = LOCK_SN) => {
    const session = connectedSession(true) as FakeP2PSession & { sendSetPayload: ReturnType<typeof vi.fn> };
    session.sendSetPayload = vi.fn(() =>
      queueMicrotask(() => session.emit("commandResult", { commandId: 1350, code: 0, channel: 0 })),
    );
    const lock = {
      sn: LOCK_SN,
      model: "T8506",
      stationSn,
      channel: 0,
      p2pDid: "XXXXXXX-000000-XXXXX",
      raw: { member: { admin_user_id: ME, member_user_id: ME } },
    };
    const deps: P2PRouterDeps = {
      mega: { auth: { userId: ME } } as unknown as P2PRouterDeps["mega"],
      listDevices: () => [lock, { ...lock, sn: STATION_SN, stationSn: STATION_SN }] as never,
      ensureDevices: async () => {},
      onConnect: () => {},
      onClose: () => {},
      onError: () => {},
      onLevel2Ready: () => {},
      onFrame: () => {},
    };
    const router = new P2PCommandRouter(deps);
    (router as unknown as { manager: { register(sn: string, s: unknown): void } }).manager.register(stationSn, session);
    return { router, session };
  };

  const cmd = {
    kind: "ff09-actuate",
    engage: true,
    adminUserId: ME,
    username: "someone",
    shortUserId: "0004",
    deviceSn: LOCK_SN,
  } as const;

  const frame = (router: P2PCommandRouter, sn: string, payload: object) =>
    (router as unknown as { onStationFrame(sn: string, f: object): void }).onStationFrame(sn, {
      json: { cmd: 1916, payload },
    });
  const counters = (router: P2PCommandRouter) => (router as unknown as { eslSeq: Map<string, number> }).eslSeq;

  it("counts seq_num per lock from the clock, and resends under every P2P_SEQ notify's mark + 2", async () => {
    const { router, session } = makeRouter();
    const seq = (i: number) => (session.sendSetPayload.mock.calls[i]![1] as { seq_num: number }).seq_num;
    const before = Math.trunc(Date.now() / 1000);

    await router.dispatchCommand(LOCK_SN, cmd);
    await router.dispatchCommand(LOCK_SN, { ...cmd, engage: false });
    expect(seq(0)).toBeGreaterThan(before);
    expect(seq(0)).toBeLessThanOrEqual(Math.trunc(Date.now() / 1000) + 1);
    expect(seq(1)).toBe(seq(0) + 1);

    frame(router, LOCK_SN, { lock_cmd: 35, seq_num: 500, dev_sn: LOCK_SN });
    await vi.waitFor(() => expect(session.sendSetPayload).toHaveBeenCalledTimes(3));
    expect(session.sendSetPayload.mock.calls[2]![0]).toBe(1940);
    expect(seq(2)).toBe(502);
    frame(router, LOCK_SN, { lock_cmd: 35, seq_num: 600, dev_sn: LOCK_SN });
    await vi.waitFor(() => expect(session.sendSetPayload).toHaveBeenCalledTimes(4));
    expect(seq(3)).toBe(602);
  });

  it("does not resend a command past the app's 20 s overtime", async () => {
    const { router, session } = makeRouter();
    await router.dispatchCommand(LOCK_SN, cmd);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 20_000);
    frame(router, LOCK_SN, { lock_cmd: 35, seq_num: 500, dev_sn: LOCK_SN });
    vi.restoreAllMocks();
    await new Promise((r) => setTimeout(r, 20));
    expect(session.sendSetPayload).toHaveBeenCalledTimes(1);
  });

  it("counts a lock's seq_num under its own serial behind a station, and resends on the station's notify naming it", async () => {
    const { router, session } = makeRouter(STATION_SN);
    await router.dispatchCommand(LOCK_SN, cmd);
    expect(counters(router).has(LOCK_SN)).toBe(true);
    expect(counters(router).has(STATION_SN)).toBe(false);
    frame(router, STATION_SN, { lock_cmd: 35, seq_num: 500, dev_sn: LOCK_SN });
    await vi.waitFor(() => expect(session.sendSetPayload).toHaveBeenCalledTimes(2));
    expect((session.sendSetPayload.mock.calls[1]![1] as { seq_num: number }).seq_num).toBe(502);
  });

  it("takes mark + 1 by the session's family, not by the notify's lock_cmd", async () => {
    const { router } = makeRouter(STATION_SN);
    frame(router, BRIDGE_SN, { lock_cmd: 35, seq_num: 500 });
    frame(router, STATION_SN, { lock_cmd: 8, seq_num: 700 });
    expect(counters(router).get(BRIDGE_SN)).toBe(500);
    expect(counters(router).get(STATION_SN)).toBe(701);
  });
});
