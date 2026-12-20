import { describe, expect, it, vi } from "vitest";
import { P2PCommandRouter, type P2PRouterDeps } from "../command-router.js";
import { connectedSession, type FakeP2PSession } from "./session-fixtures.js";

const LOCK_SN = "T8506P0000000000";
const STATION_SN = "T8010P0000000000";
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

  const notify = (router: P2PCommandRouter, sn: string) =>
    (router as unknown as { onStationFrame(sn: string, f: object): void }).onStationFrame(sn, {
      json: { cmd: 1916, payload: { lock_cmd: 35, seq_num: 500 } },
    });

  it("counts seq_num per lock from the clock, and resends once under a P2P_SEQ notify's mark + 2", async () => {
    const { router, session } = makeRouter();
    const seq = (i: number) => (session.sendSetPayload.mock.calls[i]![1] as { seq_num: number }).seq_num;
    const before = Math.trunc(Date.now() / 1000);

    await router.dispatchCommand(LOCK_SN, cmd);
    await router.dispatchCommand(LOCK_SN, { ...cmd, engage: false });
    expect(seq(0)).toBeGreaterThan(before);
    expect(seq(0)).toBeLessThanOrEqual(Math.trunc(Date.now() / 1000) + 1);
    expect(seq(1)).toBe(seq(0) + 1);

    notify(router, LOCK_SN);
    await vi.waitFor(() => expect(session.sendSetPayload).toHaveBeenCalledTimes(3));
    expect(session.sendSetPayload.mock.calls[2]![0]).toBe(1940);
    expect(seq(2)).toBe(502);
    notify(router, LOCK_SN);
    await new Promise((r) => setTimeout(r, 20));
    expect(session.sendSetPayload).toHaveBeenCalledTimes(3);
  });

  it("does not resend a command past the app's 20 s overtime", async () => {
    const { router, session } = makeRouter();
    await router.dispatchCommand(LOCK_SN, cmd);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 20_000);
    notify(router, LOCK_SN);
    vi.restoreAllMocks();
    await new Promise((r) => setTimeout(r, 20));
    expect(session.sendSetPayload).toHaveBeenCalledTimes(1);
  });

  it("resends a lock's command on a P2P_SEQ from the station whose session it rides", async () => {
    const { router, session } = makeRouter(STATION_SN);
    await router.dispatchCommand(LOCK_SN, cmd);
    notify(router, STATION_SN);
    await vi.waitFor(() => expect(session.sendSetPayload).toHaveBeenCalledTimes(2));
  });

  it("takes mark + 1 only for a notify naming the ff09 opcode, not a pass-through's on the same station", async () => {
    const { router, session } = makeRouter(STATION_SN);
    await router.dispatchCommand(LOCK_SN, cmd);
    (router as unknown as { onStationFrame(sn: string, f: object): void }).onStationFrame(STATION_SN, {
      json: { cmd: 1916, payload: { lock_cmd: 8, seq_num: 500 } },
    });
    expect((router as unknown as { eslSeq: Map<string, number> }).eslSeq.get(STATION_SN)).toBe(500);
    expect(session.sendSetPayload).toHaveBeenCalledTimes(1);
  });
});
