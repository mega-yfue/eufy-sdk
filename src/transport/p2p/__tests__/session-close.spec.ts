import { describe, expect, it, vi } from "vitest";
import { P2PSession } from "../p2p-session.js";
import { connectedSession, routerWithSession, DEVICE_SN, STATION_SN as FIXTURE_STATION } from "./session-fixtures.js";

const STATION_SN = "T8000P0000000000";
const P2P_DID = "XXXXXXX-000000-XXXXX";

/**
 * A connected session on a socket that behaves as a dgram socket does: a send completes, and once `close`
 * is called a send throws `Not running` until the close completes, which `finishClose` releases.
 */
function session() {
  const real = new P2PSession({ stationSn: STATION_SN, p2pDid: P2P_DID });
  let closed = false;
  let finishClose = (): void => {};
  const socket = {
    send: vi.fn((_packet: Buffer, _port: number, _host: string, done?: () => void) => {
      if (closed) throw new Error("Not running");
      done?.();
    }),
    close: vi.fn((done: () => void) => {
      closed = true;
      finishClose = done;
    }),
  };
  const target = real as unknown as { connectAddress: unknown; socket: unknown };
  target.connectAddress = { host: "127.0.0.1", port: 1 };
  target.socket = socket;
  return { real, target, socket, finishClose: () => finishClose() };
}

describe("a closing session", () => {
  it("answers a send made during the close as not connected, not with the closing socket's error", async () => {
    const { real, socket, finishClose } = session();
    const closing = real.close();
    await vi.waitFor(() => expect(socket.close).toHaveBeenCalled());
    expect(() => real.sendIntStringCommand(1035, 1, 1, "", 1)).toThrow(/not connected/);
    finishClose();
    await closing;
  });

  it("keeps the socket a connect opened while the close ran", async () => {
    const { real, target, socket, finishClose } = session();
    const closing = real.close();
    await vi.waitFor(() => expect(socket.close).toHaveBeenCalled());
    const reopened = { send: vi.fn() };
    target.socket = reopened;
    finishClose();
    await closing;
    expect(target.socket).toBe(reopened);
  });

  it("still emits close when the END send fails", async () => {
    const { real, socket } = session();
    socket.send.mockImplementation(() => {
      throw new Error("Not running");
    });
    const closedEvents = vi.fn();
    real.on("close", closedEvents);
    await real.close().catch(() => {});
    expect(closedEvents).toHaveBeenCalledOnce();
  });
});

describe("a closed session still registered for its station", () => {
  it("is replaced by a fresh one, not waited on for a connect it never makes", async () => {
    const closed = Object.assign(connectedSession(), { isClosed: true, close: vi.fn(async () => {}) });
    closed.isConnected = false;
    const fresh = Object.assign(connectedSession(), {
      sendBytes: vi.fn((_body: Buffer, channel: number, commandId: number) => {
        queueMicrotask(() => fresh.emit("commandResult", { code: 0, channel, commandId }));
        return true;
      }),
    });
    const router = routerWithSession(closed);
    const target = router as unknown as {
      manager: { get(key: string): unknown; register(key: string, session: unknown): void };
      openSession(key: string): Promise<unknown>;
    };
    target.openSession = async (key) => {
      if (!target.manager.get(key)) target.manager.register(key, fresh);
      return target.manager.get(key);
    };
    await router.dispatchCommand(DEVICE_SN, {
      kind: "set-param",
      param: 1045,
      value: 1,
      channel: 1,
    });
    expect(target.manager.get(FIXTURE_STATION)).toBe(fresh);
    expect(fresh.sendBytes).toHaveBeenCalled();
  });
});
