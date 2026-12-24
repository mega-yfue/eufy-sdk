import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectedSession, routerWithSession, STATION_SN } from "./session-fixtures.js";

/**
 * The app never closes an idle P2P session to one device: its only close is app-wide, after the app goes to the
 * background. When the ping window ends it stops pinging and the device ends the session itself.
 */
describe("an idle battery station's session", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("stays open past any idle window", async () => {
    const session = Object.assign(connectedSession(), { close: vi.fn().mockResolvedValue(undefined) });
    const router = routerWithSession(session, { deps: { poweredFor: () => "battery" } as never });

    await router.prewarm(STATION_SN);
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(session.close).not.toHaveBeenCalled();
    expect(router.getSessions().get(STATION_SN)).toBe(session);
  });
});
