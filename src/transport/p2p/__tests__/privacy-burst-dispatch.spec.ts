import { vi } from "vitest";
import { connectedSession, onFakeTime, routerWithSession, DEVICE_SN } from "./session-fixtures.js";

/** The device channel the shared fixture records for `DEVICE_SN`. */
const CHANNEL = 1;
const SET_PAYLOAD = 1350;

/**
 * The privacy burst writes the camera it names and no other: on a HomeBase, channel 0 is whichever camera
 * holds it, so a privacy SET there switches that camera too.
 */
describe("p2p-privacy-burst dispatch", () => {
  it("sends every privacy SET on the camera's own channel, none on channel 0", async () => {
    const session = Object.assign(connectedSession(), {
      sendRawLevel2Bytes: vi.fn((_body: Buffer, _channel: number, _commandId: number) => true),
    });

    await onFakeTime(() =>
      routerWithSession(session).dispatchCommand(DEVICE_SN, {
        kind: "p2p-privacy-burst",
        enabled: true,
        channel: CHANNEL,
      }),
    );

    const sets = session.sendRawLevel2Bytes.mock.calls.filter(([, , commandId]) => commandId === SET_PAYLOAD);
    expect(sets.length).toBeGreaterThan(0);
    for (const [body, channel] of sets) {
      expect(channel).toBe(CHANNEL);
      expect(JSON.parse(body.toString("utf-8"))).toMatchObject({
        cmd: 6250,
        mChannel: CHANNEL,
        payload: { switch: 1 },
      });
    }
  });
});
