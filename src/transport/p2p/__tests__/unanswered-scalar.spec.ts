import { afterEach, describe, expect, it, vi } from "vitest";
import { connectedSession, routerWithSession, DEVICE_SN } from "./session-fixtures.js";

/** The device channel the shared fixture records for `DEVICE_SN`. */
const CHANNEL = 1;
/** Camera power, `CMD_DEVS_SWITCH`. */
const POWER = 1035;
/** A direct-binary setting the device does answer (status LED). */
const LED = 1045;

/**
 * Camera power is acknowledged at the transport and then answered by nothing, on a standalone S350 (T8416), a
 * eufyCam 2C (T8113) on a HomeBase 2 and an S340 (T8170) on a HomeBase 3, each applying the write. This keyed
 * station answers every command except camera power, as those did.
 */
function station() {
  const session = Object.assign(connectedSession(), {
    sendBytes: vi.fn((_body: Buffer, channel: number, commandId: number) => {
      if (commandId !== POWER) queueMicrotask(() => session.emit("commandResult", { code: 0, channel, commandId }));
      return true;
    }),
  });
  return { session, router: routerWithSession(session) };
}

const power = (value: number) => ({ kind: "set-param", param: POWER, value, channel: CHANNEL }) as const;

afterEach(() => {
  vi.useRealTimers();
});

describe("camera power, which the device never answers", () => {
  it("resolves as sent, sent once, with the device silent", async () => {
    vi.useFakeTimers();
    const { router, session } = station();
    await expect(router.dispatchCommand(DEVICE_SN, power(0))).resolves.toBe(true);
    expect(session.sendBytes).toHaveBeenCalledTimes(1);
    expect(session.sendBytes.mock.calls[0]?.slice(1)).toEqual([CHANNEL, POWER]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.sendBytes).toHaveBeenCalledTimes(1);
  });

  it("carries the value in the group-A body on the camera's channel", async () => {
    const { router, session } = station();
    await router.dispatchCommand(DEVICE_SN, power(1));
    const body = session.sendBytes.mock.calls[0]![0] as Buffer;
    expect(body.readUInt32LE(0)).toBe(CHANNEL);
    expect(body.readUInt32LE(4)).toBe(1);
  });

  it("holds no place in the station's queue, so the next write goes at once", async () => {
    vi.useFakeTimers();
    const { router, session } = station();
    await router.dispatchCommand(DEVICE_SN, power(0));
    await expect(
      router.dispatchCommand(DEVICE_SN, { kind: "set-param", param: LED, value: 1, channel: CHANNEL }),
    ).resolves.toBe(true);
    expect(session.sendBytes.mock.calls.map((c) => c[2])).toEqual([POWER, LED]);
  });

  it("rejects a write that could not be sent", async () => {
    const { router, session } = station();
    session.sendBytes.mockReturnValueOnce(false);
    await expect(router.dispatchCommand(DEVICE_SN, power(0))).rejects.toThrow(/never sent/);
  });
});
