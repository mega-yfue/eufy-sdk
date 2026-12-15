import { describe, expect, it, vi } from "vitest";
import { LIVE_FRAMES } from "./live-source-fixtures.js";
import { P2PCommandRouter } from "../command-router.js";
import type { P2PSession } from "../p2p-session.js";
import { answeredSendFrame, connectedSession } from "./session-fixtures.js";
import { LiveStreamStartError } from "../../../core/contracts.js";

const STATION = "T8000P0000000000";
const CAMERA = "T8000P0000000001";

/** A connected session that can reveal which connection received a media start. */
function session() {
  const fake = connectedSession(true);
  return Object.assign(fake, {
    isClosed: false,
    sendFrame: answeredSendFrame(fake),
    close: vi.fn(async () => {
      fake.emit("close");
    }),
  });
}

/** How many media starts a connection received. */
const starts = (s: ReturnType<typeof session>) =>
  s.sendFrame.mock.calls.filter(([f]) => f === LIVE_FRAMES.start).length;

/** How many media stops a connection received. */
const stops = (s: ReturnType<typeof session>) => s.sendFrame.mock.calls.filter(([f]) => f === LIVE_FRAMES.stop).length;

/** Two connections to one station, with the second available after the first is closed. */
function setup() {
  const first = session();
  const replacement = session();
  const camera = { sn: CAMERA, stationSn: STATION, channel: 1, raw: { parent_sn: STATION, device_channel: 1 } };
  const station = { sn: STATION, stationSn: STATION, raw: {} };
  const router = new P2PCommandRouter({
    liveFramesFor: () => LIVE_FRAMES,
    mega: {} as never,
    listDevices: () => [camera, station] as never,
    ensureDevices: async () => {},
    onConnect: () => {},
    onClose: () => {},
    onError: () => {},
    onLevel2Ready: () => {},
    onFrame: () => {},
  });
  const manager = (
    router as unknown as {
      manager: { get: (key: string) => P2PSession | undefined; register: (key: string, value: P2PSession) => void };
    }
  ).manager;
  manager.register(STATION, first as unknown as P2PSession);
  (router as unknown as { deviceFor: (sn: string) => Promise<unknown> }).deviceFor = async () => {
    if (!manager.get(STATION)) manager.register(STATION, replacement as unknown as P2PSession);
    return camera;
  };
  return { router, first, replacement };
}

describe("a cached pull when its P2P path is replaced", () => {
  it("does not hand a lingered source bound to the closed session back to a caller", async () => {
    const { router, first, replacement } = setup();
    const oldSource = await router.sharedLiveSourceFor(CAMERA);
    const oldConsumer = oldSource.attach();
    oldConsumer.detach();
    await vi.waitFor(() => expect(starts(first)).toBe(1));
    const siblingKey = `${STATION}:2`;
    const sibling = { dispose: vi.fn(), state: "live", consumerCount: 1 };
    const internals = router as unknown as {
      liveSources: Map<string, typeof sibling>;
    };
    internals.liveSources.set(siblingKey, sibling);

    first.isClosed = true;
    const newSource = await router.sharedLiveSourceFor(CAMERA);

    expect(first.close).toHaveBeenCalledOnce();
    expect(newSource).not.toBe(oldSource);
    expect(() => oldSource.attach()).toThrow(/disposed/);
    expect(sibling.dispose, "a sibling rides the same closed session").toHaveBeenCalledOnce();
    expect(internals.liveSources.has(siblingKey)).toBe(false);
    const newConsumer = newSource.attach();
    await vi.waitFor(() => expect(starts(replacement)).toBe(1));
    newConsumer.detach();
    newSource.dispose();
  });

  /** The app's player reports a view with no first keyframe as failed (frame-arrival timeout), never as a plain stop. */
  it("fails a consumer still awaiting its first keyframe when the session drops, then stops it", async () => {
    const { router, first } = setup();
    const signals: string[] = [];
    const consumer = (await router.sharedLiveSourceFor(CAMERA)).attach();
    consumer.on("error", (e) => signals.push(`error:${(e as LiveStreamStartError).reason}`));
    consumer.on("stop", () => signals.push("stop"));
    await vi.waitFor(() => expect(starts(first)).toBe(1));

    first.isClosed = true;
    (router as unknown as { tearDownStation: (sn: string, reason: string) => void }).tearDownStation(
      STATION,
      "timed-out",
    );

    expect(signals).toEqual(["error:source-ended", "stop"]);
  });

  /** The app's close connects inside the request and goes out on the new connection. */
  it("sends the stop of a view whose session dropped on the replacement session", async () => {
    const { router, first, replacement } = setup();
    (await router.sharedLiveSourceFor(CAMERA)).attach().on("error", () => {});
    await vi.waitFor(() => expect(starts(first)).toBe(1));

    first.isClosed = true;
    (router as unknown as { tearDownStation: (sn: string, reason: string) => void }).tearDownStation(
      STATION,
      "timed-out",
    );

    await vi.waitFor(() => expect(stops(replacement)).toBe(1));
    expect(stops(first)).toBe(0);
  });
});
