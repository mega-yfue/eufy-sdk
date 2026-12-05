import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SessionManager } from "../session-manager.js";
import type { P2PSession } from "../p2p-session.js";

/**
 * A minimal fake {@link P2PSession} — the manager only ever calls `close()`. `id` disambiguates
 * instances when a test asserts that a re-open produced a fresh session.
 */
function fakeSession(id = "s"): P2PSession {
  return { id, close: vi.fn().mockResolvedValue(undefined) } as unknown as P2PSession;
}

describe("SessionManager lifecycle", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("acquire opens once and coalesces concurrent cold opens", async () => {
    const mgr = new SessionManager();
    const factory = vi.fn(async () => fakeSession());
    const [a, b] = await Promise.all([mgr.acquire("ST", factory), mgr.acquire("ST", factory)]);
    expect(factory).toHaveBeenCalledOnce();
    expect(a).toBe(b);
    expect(mgr.get("ST")).toBe(a);
  });

  it("remove drops a station entry without closing it", async () => {
    const mgr = new SessionManager();
    const session = fakeSession();
    await mgr.acquire("ST", async () => session);
    mgr.remove("ST");
    await vi.advanceTimersByTimeAsync(1000);
    expect(session.close).not.toHaveBeenCalled();
    expect(mgr.get("ST") !== undefined).toBe(false);
  });

  it("close detaches a live session and permits a fresh acquisition", async () => {
    const mgr = new SessionManager();
    const first = fakeSession("first");
    const second = fakeSession("second");
    await mgr.acquire("ST", async () => first);

    await mgr.close("ST");
    await vi.advanceTimersByTimeAsync(1000);
    const reopened = await mgr.acquire("ST", async () => second);

    expect(first.close).toHaveBeenCalledOnce();
    expect(reopened).toBe(second);
  });

  it("close supersedes an in-flight acquisition and the next acquisition opens fresh", async () => {
    const mgr = new SessionManager();
    const stale = fakeSession("stale");
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const opening = mgr.acquire("ST", async (register) => {
      await gate;
      register(stale);
      return stale;
    });
    await vi.advanceTimersByTimeAsync(0);

    await mgr.close("ST");
    finish();

    await expect(opening).rejects.toThrow(/superseded/);
    expect(stale.close).toHaveBeenCalledOnce();
    const fresh = fakeSession("fresh");
    await expect(mgr.acquire("ST", async () => fresh)).resolves.toBe(fresh);
  });

  it("closeAll closes every live session", async () => {
    const mgr = new SessionManager();
    const a = fakeSession("a");
    const b = fakeSession("b");
    await mgr.acquire("A", async () => a);
    await mgr.acquire("B", async () => b);
    await mgr.closeAll();
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.close).toHaveBeenCalledOnce();
    expect(mgr.keys().length).toBe(0);
  });
});
