import { describe, expect, it, vi } from "vitest";
import { IceAgent } from "../../rtc/ice.js";
import { ResponseMessageType, frameMessage, p2pDidToBuffer } from "../codec.js";
import { P2PSession } from "../p2p-session.js";
import { disconnectedSession, routerWithSession, traceCollector, DEVICE_SN } from "./session-fixtures.js";

vi.mock("node:os", async (orig) => ({
  ...(await orig<typeof import("node:os")>()),
  networkInterfaces: () => ({ eth0: [{ family: "IPv4", internal: false, cidr: "192.0.2.10/24" }] }),
}));

const LOCAL = "192.0.2.20";
const FAR = "198.51.100.20";

/** `session-connected` states the path: by which route, and whether the peer is on one of the host's subnets. */
describe("the path a session connected by", () => {
  it.each([
    ["lan", LOCAL, true, true],
    ["remote", LOCAL, false, true],
    ["remote", FAR, false, false],
  ])("P2P: %s for a peer at %s", (route, host, answersLocalLookup, peerLocal) => {
    vi.useFakeTimers();
    try {
      const did = "XXXXXXX-000001-XXXXX";
      const s = new P2PSession({ stationSn: "T8000P0000000001", p2pDid: did });
      const wire = s as unknown as { socket: unknown; onMessage(msg: Buffer, rinfo: object): void };
      wire.socket = { send: vi.fn() };
      const from = { address: host, port: 12795 };
      if (answersLocalLookup)
        wire.onMessage(frameMessage(ResponseMessageType.LOCAL_LOOKUP_RESP, p2pDidToBuffer(did)), from);
      wire.onMessage(frameMessage(ResponseMessageType.CAM_ID, p2pDidToBuffer(did)), from);
      expect(s.peerPath).toEqual({ route, peerLocal });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["host", "host", LOCAL, false, true],
    ["srflx", "srflx", FAR, false, false],
    ["srflx", undefined, FAR, false, false],
    ["relay", "relay", FAR, false, false],
    ["relay", "host", LOCAL, true, true],
  ])("RTC: %s for a %s candidate at %s", (route, type, address, relay, peerLocal) => {
    const agent = new IceAgent("abcd", "0123456789012345678901");
    if (type) agent.addRemoteCandidate(`candidate:1 1 udp 1 ${address} 5000 typ ${type}`);
    (agent as unknown as { selected: object }).selected = { remote: { address, port: 5000 }, relay };
    expect(agent.peerPath).toEqual({ route, peerLocal });
    agent.close();
  });

  it("is carried on the session-connected trace", async () => {
    vi.useFakeTimers();
    try {
      const session = Object.assign(disconnectedSession(), { peerPath: { route: "lan", peerLocal: true } });
      const { logger, traces } = traceCollector();
      const call = routerWithSession(session, { deps: { logger } })
        .mediaProviderFor(DEVICE_SN)
        .live()
        .catch(() => undefined);
      await vi.advanceTimersByTimeAsync(500);
      session.isConnected = true;
      await vi.runAllTimersAsync();
      await call;
      expect(traces.find((t) => t.phase === "session-connected")).toMatchObject({ route: "lan", peerLocal: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
