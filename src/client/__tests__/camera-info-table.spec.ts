import { afterEach, describe, expect, it, vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";
import { P2PDataType } from "../../transport/p2p/codec.js";
import { decodeFrame } from "../../transport/p2p/frame.js";

/**
 * A HomeBase's camera-info table reports every attached camera at once, keyed by channel. Each channel's
 * params belong to the camera on that channel, so a camera whose cloud record still holds a stale value
 * reads the station's live one as soon as the table arrives.
 */
const HUB = "T8030P0000000000";
const CAM_CH0 = "T8419P0000000000";
const CAM_CH5 = "T8425P0000000000";
const roster = [
  { sn: HUB, model: "T8030", raw: { device_type: 18 } },
  {
    sn: CAM_CH0,
    model: "T8419",
    stationSn: HUB,
    channel: 0,
    raw: { device_type: 33, parent_sn: HUB, device_channel: 0 },
  },
  {
    sn: CAM_CH5,
    model: "T8425",
    stationSn: HUB,
    channel: 5,
    raw: { device_type: 47, parent_sn: HUB, device_channel: 5 },
  },
];
afterEach(() => vi.restoreAllMocks());

function harness(devices: unknown[] = roster) {
  const client = new EufyMega({ email: "test@example.com", password: "x", autoRealtime: false });
  const internal = client as any;
  internal.registry.devices = structuredClone(devices);
  const landed = new Map<string, Record<number, string>>();
  vi.spyOn(internal.registry, "applyRealtimeParams").mockImplementation((sn: unknown, params: unknown) => {
    landed.set(sn as string, { ...(landed.get(sn as string) ?? {}), ...(params as Record<number, string>) });
  });
  return { internal, landed };
}

describe("a station's camera-info table", () => {
  it("lands each channel's params on the camera attached at that channel", () => {
    const { internal, landed } = harness();
    internal.onP2PFrame(HUB, {
      stationSn: HUB,
      channel: 255,
      commandId: 1103,
      json: {},
      channelParams: { 0: { 1400: "0", 1401: "0" }, 5: { 1400: "0", 1401: "100" }, 255: { 1176: "192.0.2.10" } },
    });
    expect(landed.get(CAM_CH0)).toEqual({ 1400: "0", 1401: "0" });
    expect(landed.get(CAM_CH5)).toEqual({ 1400: "0", 1401: "100" });
  });
});

describe("binary control parameter reports", () => {
  const sn = "T8420P0000000000";
  const floodlight = {
    sn,
    model: "T8420",
    category: "eufy_security",
    params: { 1400: "0" },
    raw: { device_type: 3 },
  };
  const report = (data: Buffer, commandId = 1400, dataType: number = P2PDataType.CONTROL, channel = 0) => {
    return decodeFrame(
      sn,
      {
        commandId,
        channel,
        bytesToRead: data.length,
        version: 1,
        signCode: 0,
        type: dataType === P2PDataType.DATA ? 1 : 0,
      },
      data,
      data,
      dataType,
    );
  };

  it.each(["T8420", "T8420X"])("applies both switch values when %s sends a matching report", (model) => {
    const { internal, landed } = harness([{ ...floodlight, model }]);
    for (const value of [1, 0]) {
      const payload = Buffer.alloc(8);
      payload.writeUInt32LE(value);
      internal.p2p.onStationFrame(sn, report(payload));
      expect(landed.get(sn)).toEqual({ 1400: String(value) });
    }
  });

  it("routes a matching report to the light on the reporting channel", () => {
    const { internal, landed } = harness([roster[0], { ...roster[2], params: { 1400: "0" } }]);
    const payload = Buffer.alloc(8);
    payload.writeUInt32LE(1);
    internal.p2p.onStationFrame(HUB, { ...report(payload, 1400, P2PDataType.CONTROL, 5), stationSn: HUB });
    expect(landed.get(CAM_CH5)).toEqual({ 1400: "1" });
    expect(landed.has(HUB)).toBe(false);
  });

  it("keeps the light on through the captured T8420 acknowledgement until the off report", () => {
    const { internal, landed } = harness([floodlight]);
    internal.p2p.onStationFrame(sn, report(Buffer.from("0100000000000000", "hex")));
    expect(landed.get(sn)).toEqual({ 1400: "1" });

    internal.p2p.onStationFrame(sn, report(Buffer.alloc(132), 1400, P2PDataType.DATA));
    expect(landed.get(sn)).toEqual({ 1400: "1" });

    internal.p2p.onStationFrame(sn, report(Buffer.alloc(8)));
    expect(landed.get(sn)).toEqual({ 1400: "0" });
  });

  it("ignores other commands and malformed reports", () => {
    const { internal, landed } = harness([floodlight]);
    internal.p2p.onStationFrame(sn, report(Buffer.alloc(8), 1401));
    for (const hex of ["01000000", "0200000000000000", "0100000001000000"]) {
      internal.p2p.onStationFrame(sn, report(Buffer.from(hex, "hex")));
    }
    expect(landed.size).toBe(0);
  });

  it("ignores matching bytes on a camera without the light capability", () => {
    const { internal, landed } = harness();
    internal.p2p.onStationFrame(HUB, { ...report(Buffer.alloc(8)), stationSn: HUB });
    expect(landed.size).toBe(0);
  });
});
