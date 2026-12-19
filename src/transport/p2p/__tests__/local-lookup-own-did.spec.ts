import { describe, expect, it, vi } from "vitest";
import { P2PSession } from "../p2p-session.js";
import { RequestMessageType, ResponseMessageType, frameMessage, hasHeader, p2pDidToBuffer } from "../codec.js";

/**
 * Every device on the LAN answers the broadcast local lookup with a LOCAL_LOOKUP_RESP carrying its own device id.
 * Only the answer naming this session's device is hole-punched.
 */
describe("P2P local lookup answers", () => {
  const P2P_DID = "XXXXXXX-000001-XXXXX";
  const OTHER_DID = "XXXXXXX-000002-XXXXX";

  function session() {
    const sent: { host: string; msg: Buffer }[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const s = new P2PSession({ stationSn: "T8000P0000000001", p2pDid: P2P_DID, logger });
    const internals = s as unknown as { socket: unknown; onMessage(msg: Buffer, rinfo: object): void };
    internals.socket = {
      send: vi.fn((msg: Buffer, _port: number, host: string) => sent.push({ host, msg: Buffer.from(msg) })),
    };
    const checks = () => sent.filter((m) => hasHeader(m.msg, RequestMessageType.CHECK_CAM)).map((m) => m.host);
    return { internals, checks };
  }

  it("does not hole-punch a device answering with another device id", () => {
    const { internals, checks } = session();
    const answer = frameMessage(ResponseMessageType.LOCAL_LOOKUP_RESP, p2pDidToBuffer(OTHER_DID));
    internals.onMessage(answer, { address: "192.0.2.39", port: 12795 });
    expect(checks()).toEqual([]);
  });

  it("hole-punches the device answering with this session's device id", () => {
    const { internals, checks } = session();
    const answer = frameMessage(ResponseMessageType.LOCAL_LOOKUP_RESP, p2pDidToBuffer(P2P_DID));
    internals.onMessage(answer, { address: "192.0.2.134", port: 12795 });
    expect(new Set(checks())).toEqual(new Set(["192.0.2.134"]));
  });
});
