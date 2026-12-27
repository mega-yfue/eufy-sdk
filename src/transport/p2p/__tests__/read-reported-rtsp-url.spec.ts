import { describe, expect, it, vi } from "vitest";
import type { P2PRouterDeps } from "../command-router.js";
import { buildDirectBinaryBody } from "../write-commands.js";
import { connectedSession, routerWithSession, ACCOUNT_ID, DEVICE_SN, type FakeP2PSession } from "./session-fixtures.js";

const CMD_NAS_SWITCH = 1145;
const CMD_NAS_TEST = 1146;

interface FakeSession extends FakeP2PSession {
  sendBytes: ReturnType<typeof vi.fn>;
}

/** A fake station session whose device answers each send with code 0. */
function session(hasLevel2Key: boolean): FakeSession {
  const s = connectedSession(hasLevel2Key) as FakeSession;
  s.sendBytes = vi.fn((_body: Buffer, channel: number, commandId: number) => {
    queueMicrotask(() => s.emit("commandResult", { code: 0, channel, commandId }));
    return true;
  });
  return s;
}

describe("P2PCommandRouter.readReportedRtspUrl", () => {
  it("repeats the publish switch and the livestream test, and returns the pushed URL while they still go out", async () => {
    vi.useFakeTimers();
    try {
      const s = connectedSession(false) as FakeSession;
      s.sendBytes = vi.fn(() => true); // the station never answers either
      const router = routerWithSession(s);
      const read = router.readReportedRtspUrl(DEVICE_SN);
      await vi.advanceTimersByTimeAsync(300);
      s.emit("rtspUrl", { channel: 1, url: "rtsp://u:p@host/live0" });
      await expect(read).resolves.toBe("rtsp://u:p@host/live0");

      await vi.advanceTimersByTimeAsync(60_000);
      const pair = [CMD_NAS_SWITCH, CMD_NAS_TEST].map((cmd) => [buildDirectBinaryBody(1, ACCOUNT_ID, 1), 1, cmd]);
      expect(s.sendBytes.mock.calls).toEqual(Array.from({ length: 5 }, () => pair).flat());
      expect(s.listenerCount("rtspUrl")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a publish asked for in the same turn finish its sends before the read's own", async () => {
    vi.useFakeTimers();
    try {
      const s = session(false);
      const router = routerWithSession(s);
      const published = router.dispatchCommand(DEVICE_SN, {
        kind: "set-param",
        param: CMD_NAS_SWITCH,
        value: 1,
        channel: 1,
      });
      void router.readReportedRtspUrl(DEVICE_SN);
      await vi.advanceTimersByTimeAsync(60_000);
      await published;
      const sent = s.sendBytes.mock.calls.map(([, , cmd]) => cmd as number);
      expect(sent.slice(0, 5)).toEqual(Array(5).fill(CMD_NAS_SWITCH));
      expect(sent.slice(5)).toEqual(Array.from({ length: 5 }, () => [CMD_NAS_SWITCH, CMD_NAS_TEST]).flat());
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a withdraw asked for during the read's sends after the last of them, so the stream ends up off", async () => {
    vi.useFakeTimers();
    try {
      const s = session(false);
      const router = routerWithSession(s);
      void router.readReportedRtspUrl(DEVICE_SN);
      await vi.advanceTimersByTimeAsync(300);
      const off = router.dispatchCommand(DEVICE_SN, { kind: "set-param", param: CMD_NAS_SWITCH, value: 0, channel: 1 });
      await vi.advanceTimersByTimeAsync(60_000);
      await off;
      const offBody = buildDirectBinaryBody(0, ACCOUNT_ID, 1);
      const isOff = s.sendBytes.mock.calls.map(([body]) => offBody.equals(body as Buffer));
      expect(isOff).toEqual([...Array(10).fill(false), ...Array(5).fill(true)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the switch under the station's member account where the command states it", async () => {
    vi.useFakeTimers();
    try {
      const s = session(false);
      const mega = { auth: { userId: "synthetic-member" } } as unknown as P2PRouterDeps["mega"];
      const router = routerWithSession(s, { deps: { mega } });
      const command = { kind: "set-param", param: CMD_NAS_SWITCH, value: 1, channel: 1 } as const;
      void router.dispatchCommand(DEVICE_SN, { ...command, stationAccount: true });
      void router.dispatchCommand(DEVICE_SN, command);
      await vi.advanceTimersByTimeAsync(60_000);
      const bodies = ["synthetic-member", ACCOUNT_ID].map((id) => buildDirectBinaryBody(1, id, 1));
      expect(s.sendBytes.mock.calls.map(([body]) => bodies.findIndex((b) => b.equals(body as Buffer)))).toEqual([
        ...Array(5).fill(0),
        ...Array(5).fill(1),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a push for another channel on the multiplexed station session", async () => {
    vi.useFakeTimers();
    try {
      const s = session(false);
      const router = routerWithSession(s);
      const read = router.readReportedRtspUrl(DEVICE_SN);
      await vi.advanceTimersByTimeAsync(300); // arm the single listener

      // One persistent listener, so a wrong-channel push and the right one can land in the same turn —
      // no re-arm gap between them to lose the second.
      s.emit("rtspUrl", { channel: 2, url: "rtsp://wrong-camera/live0" });
      s.emit("rtspUrl", { channel: 1, url: "rtsp://right-camera/live0" });
      await expect(read).resolves.toBe("rtsp://right-camera/live0");
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves undefined and leaves no listener when nothing answers before the deadline", async () => {
    vi.useFakeTimers();
    try {
      const s = session(false);
      const router = routerWithSession(s);
      const read = router.readReportedRtspUrl(DEVICE_SN);
      await vi.advanceTimersByTimeAsync(60_000); // past the read deadline

      await expect(read).resolves.toBeUndefined();
      expect(s.listenerCount("rtspUrl"), "a timed-out read must not leak a listener on the session").toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("provokes a device whose member states an empty admin id with that empty id, as the app does", async () => {
    vi.useFakeTimers();
    try {
      const s = session(false);
      const router = routerWithSession(s, { accountId: "" });
      void router.readReportedRtspUrl(DEVICE_SN);
      await vi.advanceTimersByTimeAsync(500);

      expect(s.sendBytes).toHaveBeenCalledWith(buildDirectBinaryBody(1, "", 1), 1, CMD_NAS_SWITCH);
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves undefined when the station session cannot be resolved", async () => {
    const s = session(false);
    const router = routerWithSession(s, { register: false }); // nothing registered → no session to open

    await expect(router.readReportedRtspUrl(DEVICE_SN)).resolves.toBeUndefined();
    expect(s.sendBytes).not.toHaveBeenCalled();
  });
});
