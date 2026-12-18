import { describe, expect, it, vi } from "vitest";
import { P2PCommandRouter, type P2PRouterDeps } from "../command-router.js";
import { decryptFf09Frame } from "../../ff09.js";
import { connectedSession, type FakeP2PSession } from "./session-fixtures.js";

const LOCK_SN = "T8506P0000000000";
const ME = "2222222222222222222222222222222222222222";
const ADMIN = "0000000000000000000000000000000000000000";

describe("an ff09 actuation over the lock's own P2P session", () => {
  const makeRouter = (memberUserId: string) => {
    const session = connectedSession(true) as FakeP2PSession & { sendSetPayload: ReturnType<typeof vi.fn> };
    session.sendSetPayload = vi.fn(() =>
      queueMicrotask(() => session.emit("commandResult", { commandId: 1350, code: 0, channel: 0 })),
    );
    const lock = {
      sn: LOCK_SN,
      model: "T8506",
      stationSn: LOCK_SN,
      channel: 0,
      p2pDid: "XXXXXXX-000000-XXXXX",
      raw: { member: { admin_user_id: ADMIN, member_user_id: memberUserId } },
    };
    const deps: P2PRouterDeps = {
      mega: { auth: { userId: ME } } as unknown as P2PRouterDeps["mega"],
      listDevices: () => [lock] as never,
      ensureDevices: async () => {},
      onConnect: () => {},
      onClose: () => {},
      onError: () => {},
      onLevel2Ready: () => {},
      onFrame: () => {},
    };
    const router = new P2PCommandRouter(deps);
    (router as unknown as { manager: { register(sn: string, s: unknown): void } }).manager.register(LOCK_SN, session);
    return { router, session };
  };

  it.each([
    ["the stated admin for the lock's own member", ME, ADMIN],
    ["the user's own id for a lock shared through someone else's membership", "someone-else", ME],
  ])("keys and attributes the frame with %s, as AnkerAccountManager.e", async (_name, memberUserId, owner) => {
    const { router, session } = makeRouter(memberUserId);

    await router.dispatchCommand(LOCK_SN, {
      kind: "ff09-actuate",
      engage: true,
      adminUserId: ADMIN,
      username: "someone",
      shortUserId: "0004",
      deviceSn: LOCK_SN,
    });

    const sent = session.sendSetPayload.mock.calls[0]![1] as { lock_payload: string; time: number };
    const plain = decryptFf09Frame({
      lockPayload: sent.lock_payload,
      keyTime: sent.time,
      adminUserId: owner,
      deviceSn: LOCK_SN,
    });
    expect(plain.includes(Buffer.from(owner))).toBe(true);
  });
});
