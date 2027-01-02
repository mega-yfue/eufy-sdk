import { EventEmitter } from "node:events";
import { createDecipheriv, createECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import { LiveStreamStartError, StationUnreachableError } from "../../../core/contracts.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RtcCallSdp } from "../call.js";
import { buildDirectBinaryBody, buildStringBody } from "../../p2p/write-commands.js";
import { mediaKeyOf } from "../../p2p/command-router.js";
import { RtcCommandRouter, type RtcCommandRouterDeps, type RtcLiveRoute } from "../command-router.js";
import type { RtcCommandCounter, RtcDataChannel } from "../data-channel.js";
import type { IceAgent } from "../ice.js";
import type { RtcSignalClient, RtcSignalOptions } from "../signal-client.js";

/** The shapes of the bundle's `rtcLive` frames: a T9000 camera's 1350 start and stop, a standalone T8170's. */
const NVR_LIVE: RtcLiveRoute["live"] = {
  start: {
    cmd: 1350,
    body: "json",
    payload: {
      cmd: 1003,
      mChannel: "$channel",
      account_id: "$userId",
      mValue3: 1003,
      payload: {
        accountId: "$userId",
        streamtype: 2,
        camera_type: "$cameraType",
        entrytype: "$entryType",
        chn_list: "$chnList",
        audio_chn: "$channel",
        msg_id: "$msgId",
      },
      msg_id: "$msgId",
      transaction: "$now",
    },
    counter: "bump",
  },
  stop: {
    cmd: 1350,
    body: "json1350",
    payload: { channel: "$channel", transaction: "$now" },
    subCmd: 1004,
    mValue3: 0,
    rtcSendRoute: 1,
  },
};
const SOLO_LIVE: RtcLiveRoute["live"] = {
  start: {
    cmd: 1700,
    body: "json1700",
    payload: { cmd: 1000, mChannel: "$channel", account_id: "$userId", streamtype: 2, extValue: 1000 },
    subCmd: 1000,
    counter: "bump",
    rtcSendRoute: 1,
  },
  stop: { cmd: 1004, body: "native", payload: {}, layout: "u32-ch", rtcSendRoute: 1 },
};

/** Synthetic throughout: no serial, did or license off a device, no network. */
const ROUTE: RtcLiveRoute = {
  stationSn: "T9000P0000000000",
  attached: true,
  adminUserId: "synthetic-admin",
  stationAccountId: "synthetic-station",
  did: "SYNTH-000000-AAAAA",
  lic: "SYNLIC",
  host: "192.0.2.1",
  version: 4100,
  sdkVersion: "1.7.2",
  cameraSn: "T8425P0000000001",
  channel: 3,
  live: NVR_LIVE,
};
const CALL: RtcCallSdp = {
  ufrag: "abcd",
  pwd: "p".repeat(22),
  key: "k".repeat(16),
  iv: "i".repeat(12),
  audio: 1,
  video: 2,
};

/** Fake native layers: a signal client that logs in at once, a connected data channel, a connected PM ICE. */
function layers(onFrame?: RtcCommandRouterDeps["onFrame"], sessionPerCamera?: boolean) {
  const signal = Object.assign(new EventEmitter(), {
    start: vi.fn(async () => void queueMicrotask(() => signal.emit("login", "contact"))),
    call: vi.fn(() => ({ uuid: "pm-call", ...CALL })),
    hangup: vi.fn(),
    close: vi.fn(),
    loggedIn: true,
  });
  const data = Object.assign(new EventEmitter(), {
    connected: true,
    command: vi.fn(async (_cmd: number, _body?: unknown, _channel?: number, _flag?: number) => Buffer.alloc(0)),
    close: vi.fn(),
  });
  const agent = Object.assign(new EventEmitter(), { connected: true, write: vi.fn(), close: vi.fn() });
  const priv1 = vi.fn(
    (_s: RtcSignalClient, _o: { counter?: RtcCommandCounter; answered?: () => void }) =>
      data as unknown as RtcDataChannel,
  );
  const pmIce = vi.fn(() => agent as unknown as IceAgent);
  const router = new RtcCommandRouter({
    userId: () => "synthetic-user",
    appId: "0123456789abcdef",
    onFrame,
    sessionPerCamera,
    layers: { signal: () => signal as unknown as RtcSignalClient, priv1, pmIce },
  });
  return { router, signal, data, agent, priv1, pmIce };
}

const u32 = (...v: number[]) => Buffer.from(new Uint32Array(v).buffer);

/** A channel-3 view's first frames: a key frame, then an audio frame (ADTS unless `audio` says otherwise). */
function showView(agent: { emit(e: "data", p: Buffer): unknown }, audio = Buffer.from("fff15080", "hex")) {
  const idr = Buffer.alloc(22);
  idr.writeUInt32BE(0x80e30001);
  idr.writeUInt32BE(9000, 4);
  idr[12] = 0x65;
  idr.writeBigUInt64LE(BigInt(Date.now()), 13);
  idr[21] = 3;
  agent.emit("data", idr);
  agent.emit("data", Buffer.concat([Buffer.from("806f0002000023280000000a", "hex"), audio, Buffer.from([3])]));
}
/** A notify's 16-byte `XZYH` header for `cmd` on `channel`. */
const head = (cmd: number, channel: number) => {
  const h = Buffer.alloc(16);
  h.write("XZYH");
  h.writeUInt16LE(cmd, 4);
  h[12] = channel;
  return h;
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RtcCommandRouter on the native layers", () => {
  it("dispatches a set-payload as a 1350 on the PRIV1 data channel, on the device's channel", async () => {
    const { router, data, priv1 } = layers();
    await router.dispatchCommand(ROUTE, { kind: "set-payload", cmd: 1214, mValue3: 0, payload: { x: 1 }, channel: 3 });
    expect(data.command).toHaveBeenCalledExactlyOnceWith(
      1350,
      JSON.stringify({ account_id: "synthetic-admin", cmd: 1214, mChannel: 3, mValue3: 0, payload: { x: 1 } }),
      3,
    );
    expect(priv1.mock.calls[0]![1]).toMatchObject({ sn: ROUTE.stationSn, version: 4100, flag: 1 });
    router.close();
  });

  /** The app's RTC bridge waits for the station's reply under the command id; its first int32 is the code. */
  it("answers a write on the station's reply and rejects a non-zero code", async () => {
    const { router, data } = layers();
    const cmd = { kind: "set-param", param: 1145, value: 1, channel: 3 } as const;
    data.command.mockResolvedValueOnce(u32(0)).mockResolvedValueOnce(Buffer.from(new Int32Array([-1]).buffer));
    await expect(router.dispatchCommand(ROUTE, cmd)).resolves.toBe(true);
    await expect(router.dispatchCommand(ROUTE, cmd)).rejects.toMatchObject({ commandId: 1145, code: -1 });
    router.close();
  });

  it("reads the RTSP URL from the 1145 notify on the camera's channel, after an answered 1145 value 1", async () => {
    const { router, data } = layers();
    data.command.mockImplementation(async () => {
      queueMicrotask(() => {
        data.emit("notify", 1145, Buffer.from("rtsp://u:p@192.0.2.9/live1\0"), head(1145, 4));
        data.emit("notify", 1146, Buffer.from("rtsp://u:p@192.0.2.9/live0\0"), head(1146, 3));
      });
      return u32(0);
    });
    await expect(router.readRtspUrl(ROUTE, 3)).resolves.toBe("rtsp://u:p@192.0.2.9/live0");
    expect(data.command).toHaveBeenCalledExactlyOnceWith(1145, buildDirectBinaryBody(1, "synthetic-admin", 3), 3);
    data.command.mockResolvedValue(Buffer.from(new Int32Array([-1]).buffer));
    await expect(router.readRtspUrl(ROUTE, 3)).rejects.toMatchObject({ code: -1 });
    router.close();
  });

  it("reads a table from a 1306 notify whose JSON ends in a NUL", async () => {
    const { router, data } = layers();
    data.command.mockImplementation(async (_cmd, body) => {
      const { transaction } = JSON.parse(body as string).payload;
      const reply = Buffer.from(JSON.stringify({ transaction, data: [{ id: 1 }] }) + "\0");
      queueMicrotask(() => data.emit("notify", 1306, reply, head(1306, 255)));
      return u32(0);
    });
    await expect(router.readTable(ROUTE, "synthetic_table", { timeoutMs: 100 })).resolves.toEqual([{ id: 1 }]);
    router.close();
  });

  it("returns no rows when a table reply carries an empty string", async () => {
    const { router, data } = layers();
    data.command.mockImplementation(async (_cmd, body) => {
      const { transaction } = JSON.parse(body as string).payload;
      const reply = Buffer.from(JSON.stringify({ transaction, data: "" }));
      queueMicrotask(() => data.emit("notify", 1306, reply, head(1306, 255)));
      return u32(0);
    });
    await expect(router.readTable(ROUTE, "synthetic_table", { timeoutMs: 100 })).resolves.toEqual([]);
    router.close();
  });

  describe("readStorageInfo", () => {
    const route = { ...ROUTE, stationSn: "T8N00P0000000000", attached: false };
    const report = { cmd: 11001, mIntRet: 0, body: { hdd_info: { parted_status: 1 } } };
    const reply = (cmd: number, payload: unknown) => Buffer.from(JSON.stringify({ cmd, payload }) + "\0");

    it("waits for a 1351 carrying both the storage command and the storage query", async () => {
      const { router, data } = layers();
      data.command.mockImplementation(async () => {
        data.emit("notify", 1307, reply(1307, report), head(1307, 255));
        data.emit("notify", 1351, Buffer.from("not json"), head(1351, 255));
        data.emit("notify", 1351, reply(1306, { ...report, mIntRet: -1 }), head(1351, 255));
        data.emit("notify", 1351, reply(1307, { cmd: 11002, mIntRet: -1 }), head(1351, 255));
        data.emit("notify", 1351, reply(1307, report), head(1351, 255));
        return u32(0);
      });
      await expect(router.readStorageInfo(route, { timeoutMs: 100 })).resolves.toEqual(report);
      const payload = { cmd: 11001, version: 0, mChannel: 255 };
      const body = { account_id: "synthetic-admin", cmd: 1307, mChannel: 255, mValue3: 0, payload };
      expect(data.command).toHaveBeenCalledExactlyOnceWith(1350, JSON.stringify(body), 255);
      router.close();
    });

    it.each([-1, "0", undefined])("rejects a storage result of %s", async (mIntRet) => {
      const { router, data } = layers();
      data.command.mockImplementation(async () => {
        data.emit("notify", 1351, reply(1307, { ...report, mIntRet }), head(1351, 255));
        return u32(0);
      });
      await expect(router.readStorageInfo(route, { timeoutMs: 100 })).rejects.toThrow("refused");
      router.close();
    });

    it("rejects a command refusal and releases the listener when the channel closes", async () => {
      const { router, data } = layers();
      data.command.mockResolvedValueOnce(u32(-1));
      await expect(router.readStorageInfo(route, { timeoutMs: 100 })).rejects.toMatchObject({ code: -1 });
      data.command.mockImplementationOnce(async () => {
        data.emit("close");
        data.emit("notify", 1351, reply(1307, report), head(1351, 255));
        return u32(0);
      });
      await expect(router.readStorageInfo(route, { timeoutMs: 100 })).rejects.toThrow("data channel closed");
      expect(data.listenerCount("notify")).toBe(1);
      router.close();
    });

    it("cleans up the wait on cancellation and timeout and never sends an already cancelled read", async () => {
      const { router, data } = layers();
      const control = new AbortController();
      const opts = { timeoutMs: 100, signal: control.signal };
      data.command.mockImplementationOnce(async () => {
        control.abort(new Error("cancelled"));
        return u32(0);
      });
      await expect(router.readStorageInfo(route, opts)).rejects.toThrow("cancelled");
      await expect(router.readStorageInfo(route, opts)).rejects.toThrow("cancelled");
      expect(data.command).toHaveBeenCalledOnce();
      await expect(router.readStorageInfo(route, { timeoutMs: 20 })).rejects.toThrow("within 20 ms");
      expect(data.listenerCount("notify")).toBe(1);
      router.close();
    });
  });

  it("answers a query with the payload of the 1351 notify echoing its id on the device's channel", async () => {
    const { router, data } = layers();
    const reply = (cmd: number, payload: unknown) => Buffer.from(JSON.stringify({ cmd, payload }) + "\0");
    data.command.mockImplementation(async () => {
      queueMicrotask(() => {
        data.emit("notify", 1351, Buffer.from("not json"), head(1351, 3));
        data.emit("notify", 1351, reply(6237, { from: "sibling" }), head(1351, 4));
        data.emit("notify", 1351, reply(1955, { from: "other query" }), head(1351, 3));
        data.emit("notify", 1351, reply(6237, { voice_list: [] }), head(1351, 3));
      });
      return u32(0);
    });
    const route = { ...ROUTE, attached: true, stationAccountId: "synthetic-member" };
    await expect(router.query(route, 3, 6237, { timeoutMs: 100 })).resolves.toEqual({ voice_list: [] });
    const body = { account_id: "synthetic-member", cmd: 6237, mChannel: 3, mValue3: 0, payload: {} };
    expect(data.command).toHaveBeenCalledExactlyOnceWith(1350, JSON.stringify(body), 3);
    data.command.mockResolvedValue(Buffer.from(new Int32Array([-1]).buffer));
    await expect(router.query(route, 3, 6237, { timeoutMs: 100 })).rejects.toMatchObject({ code: -1 });
    router.close();
  });

  it("answers a control query, sent as a 1700, with the payload of the 1351 notify echoing its id", async () => {
    const { router, data } = layers();
    const reply = (points: unknown[]) => Buffer.from(JSON.stringify({ cmd: 6034, payload: { points } }) + "\0");
    data.command.mockImplementation(async () => {
      queueMicrotask(() => {
        data.emit("notify", 1351, reply([]), head(1351, 4));
        data.emit("notify", 1351, reply([{ index: 0, enable: 1 }]), head(1351, 3));
      });
      return u32(0);
    });
    const answer = router.controlQuery({ ...ROUTE, attached: true }, 3, 6034, { value: 0 }, { timeoutMs: 100 });
    await expect(answer).resolves.toEqual({ points: [{ index: 0, enable: 1 }] });
    const body = JSON.stringify({ commandType: 6034, data: { value: 0 } });
    expect(data.command).toHaveBeenCalledExactlyOnceWith(1700, body, 3);
    router.close();
  });

  it("answers two concurrent preset image reads each with the notify carrying its own index", async () => {
    const { router, data } = layers();
    const reply = (index: number) =>
      Buffer.from(JSON.stringify({ cmd: 6097, payload: { index, data: `/9j/${index}` } }) + "\0");
    data.command.mockImplementation(async (_cmd: number, body?: unknown) => {
      if (JSON.parse(String(body)).data.value === 2)
        queueMicrotask(() => [2, 1].forEach((i) => data.emit("notify", 1351, reply(i), head(1351, 3))));
      return u32(0);
    });
    const image = (index: number) =>
      router.controlQuery(ROUTE, 3, 6097, { value: index }, { timeoutMs: 100, match: (r) => r.index === index });
    await expect(Promise.all([image(1), image(2)])).resolves.toEqual([
      { index: 1, data: "/9j/1" },
      { index: 2, data: "/9j/2" },
    ]);
    router.close();
  });

  it("pages a day by station record id over RTC and answers only the recording group", async () => {
    const { router, data } = layers();
    const route = { ...ROUTE, stationSn: "T8N00P0000000000" };
    const table = "history_record_info";
    const rows = Array.from({ length: 51 }, (_, i) => ({
      record_id: 60 - i,
      device_sn: i < 50 ? "removed" : "current",
    }));
    data.command.mockImplementation(async (_cmd, body) => {
      const { transaction, payload } = JSON.parse(body as string).payload;
      const groups = [
        { table_name: "event_person_list", payload: [{ record_id: 1 }] },
        { table_name: table, payload: payload.start_id ? rows.slice(49) : rows.slice(0, 50) },
      ];
      const reply = Buffer.from(JSON.stringify({ transaction, data: groups }));
      queueMicrotask(() => data.emit("notify", 1306, reply, head(1306, 255)));
      return u32(0);
    });
    await expect(router.readRecordDay(route, "20261231", { timeoutMs: 100 })).resolves.toEqual(rows);
    const requests = data.command.mock.calls.map(([, body]) => JSON.parse(body as string).payload);
    expect(requests).toMatchObject(
      [0, 11].map((start_id) => ({
        cmd: 10011,
        table,
        payload: { start_id, count: 50, start_date: "20261231", end_date: "20270101" },
      })),
    );
    expect(requests[0].transaction).not.toBe(requests[1].transaction);
    router.close();
  });

  it("names a read unanswered when the data channel connects only after its timeout", async () => {
    const { router, signal, data } = layers();
    signal.loggedIn = false;
    signal.start.mockImplementation(
      async () =>
        void setTimeout(() => {
          signal.loggedIn = true;
          signal.emit("login", "contact");
        }, 50),
    );
    await expect(router.readTable(ROUTE, "synthetic_table", { timeoutMs: 10 })).rejects.toThrow("within 10 ms");
    expect(data.command).not.toHaveBeenCalled();
    router.close();
  });

  it("hands every station notify on the data channel to the inbound path as a P2P frame, its params lifted", async () => {
    const onFrame = vi.fn();
    const { router, data } = layers(onFrame);
    await router.dispatchCommand(ROUTE, { kind: "set-param", param: 1035, value: 1, channel: 3 });
    const json = { cmd: 1351, payload: { params: [{ dev_type: 3, param_type: 1145, param_value: 1 }] } };
    data.emit("notify", 1351, Buffer.from(JSON.stringify(json) + "\0"), head(1351, 3));
    data.emit("notify", 1145, Buffer.from("rtsp://u:p@192.0.2.9/live0\0"), head(1145, 3));
    expect(onFrame.mock.calls.map(([sn, f]) => [sn, f.commandId, f.channel, f.params])).toEqual([
      [ROUTE.stationSn, 1351, 3, { 1145: "1" }],
      [ROUTE.stationSn, 1145, 3, undefined],
    ]);
    expect(onFrame.mock.calls[1]![1].data.toString()).toBe("rtsp://u:p@192.0.2.9/live0\0");
    router.close();
  });

  it("frames the native kinds as the app's RTC sender groups their ids", async () => {
    const { router, data } = layers();
    const account = Buffer.alloc(128);
    account.write("synthetic-admin");
    await router.dispatchCommand(ROUTE, { kind: "set-param", param: 1035, value: 1, channel: 3 });
    await router.dispatchCommand(ROUTE, { kind: "p2p-station-scalar", cmd: 1235, value: 7, channel: 3 });
    await router.dispatchCommand(ROUTE, { kind: "set-param", param: 1250, value: 2, channel: 3 });
    await router.dispatchCommand(ROUTE, { kind: "set-param", param: 1013, value: 5, channel: 3, form: "int-pair" });
    await router.dispatchCommand(ROUTE, { kind: "p2p-int-string", cmd: 1202, value: 9, valueSub: 3, channel: 3 });
    await router.dispatchCommand(ROUTE, {
      kind: "p2p-int-string",
      cmd: 1201,
      value: 4,
      valueSub: 6,
      channel: 255,
      form: "int-pair",
    });
    await router.dispatchCommand(ROUTE, { kind: "set-json-raw", cmd: 1271, data: { t: 1 }, channel: 3 });
    await router.dispatchCommand(ROUTE, { kind: "set-json-raw", cmd: 1255, data: { t: 2 }, channel: 3 });
    await router.dispatchCommand(ROUTE, { kind: "set-param", param: 1230, value: 4, channel: 3, stationAccount: true });
    await router.dispatchCommand(ROUTE, {
      kind: "set-payload",
      cmd: 6266,
      payload: {},
      channel: 3,
      stationAccount: true,
    });
    await router.dispatchCommand(ROUTE, { kind: "set-json", param: 6013, data: { account_id: "$userId" }, channel: 3 });
    expect(data.command.mock.calls).toEqual([
      [1035, Buffer.concat([u32(3, 1), account]), 3],
      [1235, Buffer.concat([u32(7), account]), 255],
      [1250, Buffer.concat([u32(2), account]), 3],
      [1013, u32(3, 5), 3],
      [1202, u32(3, 9), 3],
      [1201, u32(6, 4), 255],
      [1271, JSON.stringify({ t: 1 }), 3],
      [1255, JSON.stringify({ t: 2, account_id: "synthetic-admin" }), 255],
      [1230, buildDirectBinaryBody(4, "synthetic-station", 3), 3],
      [1350, JSON.stringify({ account_id: "synthetic-station", cmd: 6266, mChannel: 3, mValue3: 0, payload: {} }), 3],
      [1700, JSON.stringify({ commandType: 6013, data: { account_id: "synthetic-admin" } }), 3],
    ]);
    router.close();
  });

  it("sends a rename as the 389-byte RTC string body: the P2P body, then a fresh P-256 public key in hex", async () => {
    const { router, data } = layers();
    const rename = { kind: "p2p-string", cmd: 1217, value: "Garden", channel: 3 } as const;
    await router.dispatchCommand(ROUTE, rename);
    await router.dispatchCommand(ROUTE, rename);
    const [[id, body, channel], [, again]] = data.command.mock.calls as unknown as [number, Buffer, number][];
    expect([id, channel, body.length]).toEqual([1217, 255, 389]);
    expect(body.subarray(0, 261)).toEqual(buildStringBody(3, "Garden", "synthetic-admin"));
    const key = body.subarray(261).toString();
    expect(key).toMatch(/^[0-9A-F]{128}$/);
    const peer = createECDH("prime256v1");
    peer.generateKeys();
    expect(() => peer.computeSecret(Buffer.from(`04${key}`, "hex"))).not.toThrow();
    expect(again.subarray(261)).not.toEqual(body.subarray(261));
    router.close();
  });

  it("refuses what the app's RTC sender does not frame, before connecting", async () => {
    const { router, priv1 } = layers();
    for (const cmd of [
      { kind: "set-param", param: 1044, value: 1, channel: 3 },
      { kind: "set-param", param: 1035, value: 1, channel: 3, form: "int-pair" },
      { kind: "set-json-raw", cmd: 1035, data: {}, channel: 3 },
      { kind: "p2p-int-string", cmd: 1035, value: 1, valueSub: 3, channel: 3 },
      { kind: "p2p-string", cmd: 1035, value: "name", channel: 3 },
      { kind: "set-payload", cmd: 1214, payload: {}, channel: 3, counter: "bump" },
    ] as const)
      await expect(router.dispatchCommand(ROUTE, cmd)).rejects.toThrow("not framed by the app's RTC sender");
    expect(priv1).not.toHaveBeenCalled();
    router.close();
  });

  it("places a fresh PRIV1 call once the data channel closes", async () => {
    const { router, data, priv1 } = layers();
    const cmd = { kind: "set-json", param: 1400, data: {}, channel: 3 } as const;
    await router.dispatchCommand(ROUTE, cmd);
    data.emit("close");
    await router.dispatchCommand(ROUTE, cmd);
    expect(priv1).toHaveBeenCalledTimes(2);
    router.close();
  });

  it("re-calls a closed data channel at once twice, then after the app's 20 s backoff unless the station answered", async () => {
    const { router, data, priv1 } = layers();
    const cmd = { kind: "set-json", param: 1400, data: {}, channel: 3 } as const;
    const fail = async () => (await router.dispatchCommand(ROUTE, cmd), data.emit("close"));
    await fail();
    await fail();
    priv1.mock.calls[1]![1].answered!();
    await fail();
    await fail();
    await fail();
    expect(priv1).toHaveBeenCalledTimes(5);
    router.dispatchCommand(ROUTE, cmd).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    expect(priv1).toHaveBeenCalledTimes(5);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 30_000);
    await router.dispatchCommand(ROUTE, cmd);
    expect(priv1).toHaveBeenCalledTimes(6);
    vi.restoreAllMocks();
    router.close();
  });

  it("refuses a live view whose PM call never connects as unreachable, before the 25 s warm deadline", async () => {
    const { router, agent } = layers();
    agent.connected = false;
    vi.useFakeTimers();
    const consumer = await router.mediaProviderFor(ROUTE).live();
    const errors: Error[] = [];
    consumer.on("error", (e) => errors.push(e));
    vi.advanceTimersByTime(20_000);
    vi.useRealTimers();
    expect(errors).toEqual([expect.any(LiveStreamStartError)]);
    expect((errors[0] as LiveStreamStartError).cause).toBeInstanceOf(StationUnreachableError);
    router.close();
  });

  it("goes on with a new PM call when its call is hung up under a login since lost, not when the login still holds", async () => {
    const { router, signal, agent, pmIce } = layers();
    const calls = ["first", "second", "third"].map((uuid, i) => ({ uuid, ...CALL, audio: 10 + i }));
    const agents = calls.map(() =>
      Object.assign(new EventEmitter(), { connected: false, write: vi.fn(), close: vi.fn() }),
    );
    calls.forEach((c, i) => {
      signal.call.mockReturnValueOnce(c);
      pmIce.mockReturnValueOnce(agents[i] as unknown as IceAgent);
    });
    const errors: Error[] = [];
    const consumer = await router.mediaProviderFor(ROUTE).live();
    consumer.on("error", (e) => errors.push(e));

    signal.loggedIn = false;
    agents[0]!.emit("close");
    await new Promise((r) => setImmediate(r));
    expect(signal.call).toHaveBeenCalledTimes(1);
    signal.loggedIn = true;
    signal.emit("login", "contact");
    await vi.waitFor(() => expect(signal.call).toHaveBeenCalledTimes(2));

    signal.emit("login", "contact");
    agents[1]!.emit("close");
    await vi.waitFor(() => expect(signal.call).toHaveBeenCalledTimes(3));
    agents[2]!.connected = true;
    agents[2]!.emit("connected");
    expect(agents[2]!.write.mock.calls[0]![0].readUInt32BE(4)).toBe(12);
    showView(agents[2]!);
    expect(errors).toEqual([]);
    consumer.stop();
    router.close();
    expect(signal.hangup).toHaveBeenLastCalledWith("third");

    const held = layers();
    held.agent.connected = false;
    const refused = await held.router.mediaProviderFor(ROUTE).live();
    refused.on("error", (e) => errors.push(e));
    held.agent.emit("close");
    expect([held.signal.call.mock.calls.length, errors.length]).toEqual([1, 1]);
    held.router.close();

    const ended = layers();
    ended.agent.connected = false;
    await ended.router.mediaProviderFor(ROUTE).live();
    ended.signal.loggedIn = false;
    ended.agent.emit("close");
    ended.router.close();
    ended.signal.loggedIn = true;
    ended.signal.emit("login", "contact");
    await new Promise((r) => setImmediate(r));
    expect(ended.signal.call).toHaveBeenCalledTimes(1);
    expect(agent.write).not.toHaveBeenCalled();
  });

  it("sends a command over a new PRIV1 call when its call is hung up under a login since lost", async () => {
    const { router, signal, data, priv1 } = layers();
    const refused = Object.assign(new EventEmitter(), { connected: false, close: vi.fn() });
    priv1.mockReturnValueOnce(refused as unknown as RtcDataChannel);
    const sent = router.dispatchCommand(ROUTE, { kind: "set-param", param: 1035, value: 1, channel: 3 });
    await vi.waitFor(() => expect(priv1).toHaveBeenCalledTimes(1));
    signal.loggedIn = false;
    refused.emit("close");
    await new Promise((r) => setTimeout(r, 50));
    expect(priv1).toHaveBeenCalledTimes(1);
    signal.loggedIn = true;
    signal.emit("login", "contact");
    await expect(sent).resolves.toBe(true);
    expect([priv1.mock.calls.length, data.command.mock.calls.length]).toEqual([2, 1]);
    router.close();
  });

  it("starts a live view on a PM call with the start JSON over ANKE, under the data channel's counter", async () => {
    const { router, signal, agent, priv1, pmIce } = layers();
    await router.dispatchCommand(
      { ...ROUTE, attached: false },
      { kind: "set-json", param: 1400, data: {}, channel: 0 },
    );
    const counter = priv1.mock.calls[0]![1].counter!;
    expect(counter.word).toBe(0x01020304);
    const consumer = await router.mediaProviderFor(ROUTE).live();
    expect(signal.call).toHaveBeenCalledExactlyOnceWith(6);
    expect(pmIce.mock.calls).toEqual([[signal, expect.objectContaining({ uuid: "pm-call" }), true, undefined]]);
    expect(agent.write).toHaveBeenCalled();
    expect(counter.word).toBe(0x01020305);
    consumer.stop();
    router.close();
    expect(agent.close).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(agent.close).toHaveBeenCalledOnce();
    expect(signal.hangup).toHaveBeenCalledWith("pm-call");
  });

  it("records fMP4 fragments off the live view, its AAC audio muxed beside the video", async () => {
    const { router, agent } = layers();
    const recording = router.mediaProviderFor({ ...ROUTE, version: 4000 }).recordFragments!()[Symbol.asyncIterator]();
    const first = recording.next();
    await vi.waitFor(() => expect(agent.write).toHaveBeenCalled());
    const rtp = (seq: number, marker: boolean, ...payload: Buffer[]) =>
      Buffer.concat([Buffer.from([0x80, marker ? 0xe3 : 0x63, 0, seq, 0, 0, 0x23, 0x28, 0, 0, 0, 1]), ...payload]);
    const trailer = Buffer.alloc(9);
    trailer.writeBigUInt64LE(BigInt(Date.now()));
    trailer[8] = 3;
    agent.emit("data", rtp(1, false, Buffer.from("6742c01eaabb", "hex")));
    agent.emit("data", rtp(2, false, Buffer.from("68ce3c80", "hex")));
    agent.emit("data", rtp(3, true, Buffer.from("658884001122", "hex"), trailer));
    agent.emit(
      "data",
      Buffer.concat([
        Buffer.from("806f0002000023280000000a", "hex"),
        Buffer.from("fff16040013ffc0102", "hex"),
        Buffer.from([3]),
      ]),
    );
    const { value } = await first;
    expect(value.init.includes("avc1")).toBe(true);
    expect(value.init.includes("mp4a")).toBe(true);
    await recording.return!();
    router.close();
  });

  it("keeps the data channel open during a live view and closes it afterward, unless a command used it", async () => {
    for (const commanded of [false, true]) {
      const { router, data, agent, priv1 } = layers();
      const starting = router.mediaProviderFor(ROUTE).live();
      await vi.waitFor(() => expect(agent.write).toHaveBeenCalled());
      showView(agent);
      const view = await starting;
      expect(priv1).toHaveBeenCalledOnce();
      if (commanded) await router.dispatchCommand(ROUTE, { kind: "set-param", param: 1145, value: 1, channel: 3 });
      expect(data.close).not.toHaveBeenCalled();
      vi.useFakeTimers();
      view.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(agent.close).toHaveBeenCalled();
      expect(data.close).toHaveBeenCalledTimes(commanded ? 0 : 1);
      vi.useRealTimers();
      router.close();
    }
  });

  it("opens the data channel again if it closes during a live view", async () => {
    const { router, data, agent, priv1 } = layers();
    const starting = router.mediaProviderFor(ROUTE).live();
    await vi.waitFor(() => expect(agent.write).toHaveBeenCalled());
    showView(agent);
    const view = await starting;
    expect(priv1).toHaveBeenCalledOnce();
    data.emit("close");
    await vi.waitFor(() => expect(priv1).toHaveBeenCalledTimes(2));
    view.stop();
    router.close();
  });

  it("lets the station's answer set the PM remote description but on a T8223 to 3319 and a T8224 below 3420", async () => {
    const own = [];
    for (const [stationSn, version] of [
      ["T8223P0000000000", 3319],
      ["T8223P0000000000", 3320],
      ["T8224P0000000000", 3419],
      ["T8224P0000000000", 3420],
    ] as const) {
      const { router, pmIce } = layers();
      const consumer = await router.mediaProviderFor({ ...ROUTE, stationSn, version }).live();
      own.push((pmIce.mock.calls[0] as unknown[])[2]);
      consumer.stop();
      router.close();
    }
    expect(own).toEqual([false, true, false, true]);
  });

  /** The `XZYH` command of the ANKE frame in the `i`th APP packet the PM agent wrote, opened under the PM key. */
  function sent(agent: { write: { mock: { calls: unknown[][] } } }, i: number) {
    const p = agent.write.mock.calls[i]![0] as Buffer;
    const x = p.subarray(32, 32 + p.readUInt32LE(24));
    let body = x.subarray(16);
    if (x[10] === 0x0a) {
      const d = createDecipheriv("aes-128-gcm", Buffer.from(CALL.key), body.subarray(16, 28));
      d.setAAD(Buffer.from("eufy security"));
      d.setAuthTag(body.subarray(0, 16));
      body = Buffer.concat([d.update(body.subarray(32)), d.final()]);
    }
    return { cmd: x.readUInt16LE(4), channel: x[12], flag: x[14], body };
  }

  describe("event playback on a recording's own PM call", () => {
    const route = { ...ROUTE, stationSn: "T8N00-test", version: 0 };
    const recordedAt = Date.UTC(2025, 2, 10, 10);
    const open = { cmd: 0, play_speed: 1, play_type: 1, record_id: 42, file_path: "", key: "" };
    function recorder() {
      const f = layers();
      const cancel = new AbortController();
      f.data.close.mockImplementation(() => void f.data.emit("close"));
      f.agent.close.mockImplementation(() => f.agent.emit("close"));
      let seq = 0;
      const packet = (head: number, unit: string, trailer: number) => {
        const buf = Buffer.concat([Buffer.alloc(12), Buffer.from(unit, "hex"), Buffer.alloc(9, trailer)]);
        buf.writeUInt32BE(head + ++seq);
        buf.writeUInt32BE(9000 * seq, 4);
        buf.writeBigUInt64LE(BigInt(recordedAt), buf.length - 9);
        f.agent.emit("data", buf);
      };
      const video = (trailer = 10) => packet(0x80e30000, "6501", trailer);
      const audio = (trailer = 10) => packet(0x806f0000, "fff15080", trailer);
      const play = (changes: { recordId?: number; startMs?: number } = {}) =>
        f.router.playRecording(route, { recordId: 42, ...changes, signal: cancel.signal });
      const command = (i: number) => {
        const { body, ...header } = sent(f.agent, i);
        return { ...header, body: JSON.parse(body.toString()) };
      };
      return { ...f, play, audio, video, cancel, command };
    }

    it("opens by recording ID and stops, each command under its own flag in both header bytes", async () => {
      const f = recorder();
      const stream = await f.play();
      expect(f.data.command).not.toHaveBeenCalled();
      expect(f.command(0)).toEqual({ cmd: 1700, channel: 10, flag: 10, body: { commandType: 6001, data: open } });
      const video = vi.fn(),
        audio = vi.fn(),
        stop = vi.fn();
      stream.on("video", video).on("audio", audio).on("stop", stop);
      f.video();
      f.audio();
      f.audio(255);
      expect(video).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceTimestamp: recordedAt }));
      expect(audio).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceTimestamp: recordedAt }));
      stream.stop();
      stream.stop();
      expect(f.command(1)).toEqual({
        cmd: 1700,
        channel: 11,
        flag: 11,
        body: { commandType: 6001, data: { ...open, cmd: 3 } },
      });
      expect(f.agent.write).toHaveBeenCalledTimes(2);
      expect(f.agent.close).not.toHaveBeenCalled();
      await new Promise<void>((resolve) => process.nextTick(resolve));
      expect(f.agent.close).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      expect(f.signal.hangup).toHaveBeenCalledOnce();
      f.router.close();
    });

    it("seeks by the whole second, without a file path or key", async () => {
      const f = recorder();
      const stream = await f.play({ startMs: recordedAt + 12999 });
      expect(f.command(0).body.data).toEqual({
        cmd: 0,
        play_speed: 1,
        play_type: 1,
        record_id: 42,
        begin_time: recordedAt / 1000 + 12,
      });
      stream.stop();
      f.router.close();
    });

    it.each([{ recordId: 0 }, { recordId: 2 ** 53 }, { recordId: 2.5 }, { startMs: 0 }, { startMs: 1.2 }])(
      "rejects an invalid request %o before reaching the station",
      async (changes) => {
        const f = recorder();
        await expect(f.play(changes)).rejects.toThrow("Invalid recording request");
        expect(f.priv1).not.toHaveBeenCalled();
        f.router.close();
      },
    );

    it.each(["abort", "relogin", "control close", "shutdown"])(
      "ends both tracks on %s and releases once",
      async (why) => {
        const f = recorder();
        const stream = await f.play();
        const video = vi.fn(),
          audio = vi.fn(),
          stop = vi.fn();
        stream.on("video", video).on("audio", audio).on("stop", stop);
        f.video();
        f.audio();
        if (why === "abort") f.cancel.abort();
        if (why === "relogin") f.signal.emit("login");
        if (why === "control close") f.data.emit("close");
        if (why === "shutdown") f.router.close();
        f.audio();
        f.video();
        stream.stop();
        expect(video).toHaveBeenCalledOnce();
        expect(audio).toHaveBeenCalledOnce();
        expect(stop).toHaveBeenCalledOnce();
        expect(f.signal.hangup).toHaveBeenCalledOnce();
        f.router.close();
      },
    );

    it("ends without starting when aborted before the call connects", async () => {
      const f = recorder();
      f.agent.connected = false;
      const stream = await f.play();
      const stopped = vi.fn();
      stream.on("stop", stopped);
      f.cancel.abort();
      f.agent.emit("connected");
      const commands = f.agent.write.mock.calls.map((_, i) => f.command(i).body.data.cmd);
      expect(commands).not.toContain(0);
      expect(stopped).toHaveBeenCalledOnce();
      expect(f.signal.hangup).toHaveBeenCalledOnce();
      f.router.close();
    });

    it("places no call when aborted while the data channel connects", async () => {
      const f = recorder();
      f.data.connected = false;
      const pending = f.play();
      await vi.waitFor(() => expect(f.priv1).toHaveBeenCalled());
      f.cancel.abort();
      await expect(pending).rejects.toBe(f.cancel.signal.reason);
      expect(f.pmIce).not.toHaveBeenCalled();
      f.router.close();
    });

    it("places no call when aborted as the data channel is handed over", async () => {
      const f = recorder();
      Object.defineProperty(f.data, "connected", {
        get: () => {
          f.cancel.abort();
          return true;
        },
      });
      await expect(f.play()).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
      expect(f.pmIce).not.toHaveBeenCalled();
      f.router.close();
    });
  });

  it("starts a T9000 camera's view with its rtcLive 1350, the single-camera page filled, as a sealed ANKE command", async () => {
    const { router, agent } = layers();
    const consumer = await router.mediaProviderFor(ROUTE).live({ entryType: 4 });
    const start = sent(agent, 0);
    const json = JSON.parse(start.body.toString()) as { payload: Record<string, unknown> } & Record<string, unknown>;
    expect(start).toMatchObject({ cmd: 1350, channel: 3, flag: 0 });
    expect(json).toMatchObject({ cmd: 1003, mChannel: 3, account_id: "synthetic-admin", mValue3: 1003, msg_id: 1 });
    expect(json.payload).toMatchObject({ accountId: "synthetic-admin", entrytype: 4, msg_id: 1, audio_chn: 3 });
    // The single-camera page: one channel order, camera id 0.
    expect(json.payload).toMatchObject({ camera_type: 0, chn_list: [{ cameraType: 0, chn: 3, index: 0, sensor: 0 }] });
    expect(json.payload.streamtype).toBe(2);
    expect(String(json.transaction)).toMatch(/^\d{13}$/);
    consumer.stop();
    router.close();
    const stop = sent(agent, agent.write.mock.calls.length - 1);
    expect(stop).toMatchObject({ cmd: 1350, channel: 3, flag: 0 });
    expect(JSON.parse(stop.body.toString())).toMatchObject({ cmd: 1004, mChannel: 3, payload: { channel: 3 } });
  });

  /** `RtcLivePlayerBridge` starts with the camera's stated admin, else `""`; the stop's envelope keeps `p2pRequest`'s. */
  it("starts a camera stating no admin with an empty account and stops it as the signed-in user", async () => {
    const { router, agent } = layers();
    const consumer = await router.mediaProviderFor({ ...ROUTE, adminUserId: undefined }).live();
    const json = JSON.parse(sent(agent, 0).body.toString()) as { payload: Record<string, unknown> };
    expect(json).toMatchObject({ account_id: "", payload: { accountId: "" } });
    consumer.stop();
    router.close();
    const stop = sent(agent, agent.write.mock.calls.length - 1);
    expect(JSON.parse(stop.body.toString())).toMatchObject({ account_id: "synthetic-user", cmd: 1004 });
  });

  it("lists a camera's lenses in the lens page's chn_list", async () => {
    const { router, agent } = layers();
    const consumer = await router.mediaProviderFor({ ...ROUTE, sensors: [0, 1] }).live();
    const json = JSON.parse(sent(agent, 0).body.toString()) as { payload: Record<string, unknown> };
    expect(json.payload.chn_list).toEqual([
      { cameraType: 0, chn: 3, index: 0, sensor: 0 },
      { cameraType: 0, chn: 3, index: 1, sensor: 1 },
    ]);
    consumer.stop();
    router.close();
  });

  /** `MediaLiveStreamVideoView.startPlay`: one lens on the single-camera page, its id as `cameraType` and `sensor`. */
  it("streams one lens of a dual-lens camera on the single-camera page, both on the lens page without a view", async () => {
    const start = NVR_LIVE!.start.payload as { payload: object };
    const tb = { ...NVR_LIVE!.start, payload: { ...start, payload: { ...start.payload, stitch_mode: 5 } } };
    const route = { ...ROUTE, stationSn: "T8N00P0000000000", cameraSn: "T8E00P0000000001", sensors: [0, 1] };
    const payload = async (view?: number) => {
      const { router, agent } = layers();
      const consumer = await router.mediaProviderFor({ ...route, live: { ...NVR_LIVE!, startTB: tb } }).live({ view });
      const json = JSON.parse(sent(agent, 0).body.toString()) as { payload: Record<string, unknown> };
      consumer.stop();
      router.close();
      return json.payload;
    };
    const one = await payload(1);
    expect(one).toMatchObject({ camera_type: 1, chn_list: [{ cameraType: 1, chn: 3, index: 0, sensor: 1 }] });
    expect(one).not.toHaveProperty("stitch_mode");
    expect(await payload()).toMatchObject({ camera_type: 0, stitch_mode: 5 });
    await expect(layers().router.mediaProviderFor(route).live({ view: 2 })).rejects.toThrow("lists no lens 2");
  });

  it.each([
    ["without sessionPerCamera", false, true],
    ["for a standalone camera with sessionPerCamera", true, false],
  ])("shares only the selected view until its final reader leaves, %s", async (_name, perCamera, attached) => {
    for (const [view, other] of [
      [0, 1],
      [1, undefined],
      [undefined, 0],
    ]) {
      const { router, signal, agent } = layers(undefined, perCamera);
      const media = router.mediaProviderFor({ ...ROUTE, attached, sensors: [0, 1] });
      const first = media.live({ view });
      const competing = media.live({ view: other });
      await expect(competing).rejects.toThrow("another view");
      const second = await media.live({ view });
      (await first).stop();
      await expect(media.openReadable!({ view: other })).rejects.toThrow("another view");
      await expect(media.snapshotLive({ view: other })).rejects.toMatchObject({ reason: "source-failed" });
      expect(signal.call).toHaveBeenCalledOnce();
      second.stop();
      const next = await media.live({ view: other });
      expect(signal.call).toHaveBeenCalledTimes(2);
      expect(signal.hangup).toHaveBeenCalledOnce();
      const start = JSON.parse(sent(agent, agent.write.mock.calls.length - 1).body.toString());
      expect(start.payload.chn_list.map((x: { sensor: number }) => x.sensor)).toEqual(
        other === undefined ? [0, 1] : [other],
      );
      next.stop();
      router.close();
    }
  });

  it("starts a standalone T8170 with its 1700 inner 1000, the event-stream flag in byte 14, and stops with 1004", async () => {
    const { router, agent } = layers();
    const sn = "T8170P0000000000";
    const route = { ...ROUTE, stationSn: sn, cameraSn: sn, attached: false, channel: 0, version: 1000 };
    const consumer = await router.mediaProviderFor({ ...route, live: SOLO_LIVE }).live();
    const start = sent(agent, 0);
    expect(start).toMatchObject({ cmd: 1700, channel: 0, flag: 10 });
    expect(JSON.parse(start.body.toString())).toMatchObject({
      commandType: 1000,
      data: { cmd: 1000, mChannel: 0, account_id: "synthetic-admin", streamtype: 2, extValue: 1000 },
    });
    consumer.stop();
    router.close();
    const stop = sent(agent, agent.write.mock.calls.length - 1);
    expect(stop).toMatchObject({ cmd: 1004, channel: 0, flag: 0 });
    expect(stop.body).toEqual(Buffer.alloc(4));
  });

  it("sends an old T8223's 1700 start and 1004 stop over the data channel, from 3.3.7.6 over ANKE", async () => {
    const sn = "T8223P0000000000";
    // The bundle's routes: the start always 0, the stop 1 from 3.3.7.6 on.
    const live = (stop: number) => ({
      start: { ...SOLO_LIVE!.start, rtcSendRoute: 0 },
      stop: { ...SOLO_LIVE!.stop, rtcSendRoute: stop },
    });
    const route = { ...ROUTE, stationSn: sn, cameraSn: sn, attached: false, channel: 0 };
    const old = layers();
    const consumer = await old.router.mediaProviderFor({ ...route, version: 3375, live: live(0) }).live();
    await vi.waitFor(() => expect(old.data.command).toHaveBeenCalledWith(1700, expect.any(Buffer), 0, 10));
    consumer.stop();
    old.router.close();
    expect(old.data.command).toHaveBeenLastCalledWith(1004, Buffer.alloc(4), 0, 0);
    expect(old.agent.write).not.toHaveBeenCalled();
    const fresh = layers();
    const view = await fresh.router.mediaProviderFor({ ...route, version: 3376, live: live(1) }).live();
    expect(sent(fresh.agent, 0)).toMatchObject({ cmd: 1700, flag: 10 });
    expect(fresh.data.command).not.toHaveBeenCalled();
    view.stop();
    fresh.router.close();
  });

  it("fails a data-channel live start its station leaves unanswered once its descriptor's request window ends", async () => {
    const sn = "T8223P0000000000";
    const { router, data } = layers();
    data.command.mockReturnValue(new Promise(() => {}));
    const live = { start: { ...SOLO_LIVE!.start, rtcSendRoute: 0, timeoutMs: 50 }, stop: SOLO_LIVE!.stop };
    const route = { ...ROUTE, stationSn: sn, cameraSn: sn, attached: false, channel: 0, version: 3375, live };
    const consumer = await router.mediaProviderFor(route).live();
    const failed = new Promise<Error>((r) => consumer.on("error", r));
    await expect(failed).resolves.toBeInstanceOf(Error);
    router.close();
  });

  it("routes a T8030 child's live frames on the station's context: 1700 over ANKE above 3742, its route-0 stop on the data channel", async () => {
    const hub = "T8030P0000000000";
    const live = { start: { ...SOLO_LIVE!.start, rtcSendRoute: 0 }, stop: { ...SOLO_LIVE!.stop, rtcSendRoute: 0 } };
    const route = { ...ROUTE, stationSn: hub, cameraSn: "T8223P0000000001", channel: 2, live };
    const old = layers();
    const consumer = await old.router.mediaProviderFor({ ...route, version: 3742 }).live();
    await vi.waitFor(() => expect(old.data.command).toHaveBeenCalledWith(1700, expect.any(Buffer), 2, 10));
    consumer.stop();
    old.router.close();
    expect(old.data.command).toHaveBeenLastCalledWith(1004, u32(2), 2, 0);
    const fresh = layers();
    const view = await fresh.router.mediaProviderFor({ ...route, version: 3743 }).live();
    expect(sent(fresh.agent, 0)).toMatchObject({ cmd: 1700, flag: 10 });
    view.stop();
    fresh.router.close();
    expect(fresh.agent.write).toHaveBeenCalledOnce();
  });

  it("bounds a battery camera's live view by the host's budget and grace", async () => {
    const { router, agent } = layers();
    const consumer = await router
      .mediaProviderFor(ROUTE)
      .live({ powered: "battery", batteryBudgetMs: 30, budgetGraceMs: 7 } as never);
    const notices: { graceMs: number }[] = [];
    consumer.on("budget", (n) => notices.push(n));
    const idr = Buffer.alloc(22);
    idr.writeUInt32BE(0x80e30001);
    idr.writeUInt32BE(9000, 4);
    idr[12] = 0x65;
    idr.writeBigUInt64LE(BigInt(Date.now()), 13);
    idr[21] = 3;
    agent.emit("data", idr);
    await vi.waitFor(() => expect(notices).toEqual([expect.objectContaining({ graceMs: 7 })]), { timeout: 1000 });
    consumer.stop();
    router.close();
  });

  it.each([false, true])(
    "keeps the selected lens for talkback without a view (sessionPerCamera %s)",
    async (perCamera) => {
      const { router, signal, agent } = layers(undefined, perCamera);
      const talkStart = { cmd: 1005, body: "native", payload: {}, layout: "u32-ch" } as const;
      const talkStop = { cmd: 1006, body: "native", payload: {}, layout: "u32-ch" } as const;
      const media = router.mediaProviderFor({ ...ROUTE, sensors: [0, 1], live: { ...NVR_LIVE!, talkStart, talkStop } });
      const first = media.live({ view: 1 });
      const opening = media.talkback!();
      setImmediate(() => showView(agent));
      const talk = await opening;
      (await first).stop();
      if (!perCamera) await expect(media.live({ view: 0 })).rejects.toThrow("another view");
      expect(signal.call).toHaveBeenCalledOnce();
      await talk.stop();
      router.close();
    },
  );

  it("talks inside a T9000 camera's view: 1005/1006 over the data channel, its audio's AAC as plain RTP on the PM call", async () => {
    const { router, agent, data } = layers();
    const talkStart = { cmd: 1005, body: "native", payload: {}, layout: "u32-ch" } as const;
    const talkStop = { cmd: 1006, body: "native", payload: {}, layout: "u32-ch" } as const;
    const route = { ...ROUTE, version: 4000, live: { ...NVR_LIVE!, talkStart, talkStop } };
    const opening = router.mediaProviderFor(route).talkback!();
    await vi.waitFor(() => expect(agent.write).toHaveBeenCalled());
    showView(agent, Buffer.from("e1d0", "hex"));
    const talk = await opening;
    expect(talk.codec).toBe("aac-eld");
    await vi.waitFor(() => expect(data.command).toHaveBeenLastCalledWith(1005, u32(3), 3, 0));
    const eld = Buffer.from("one eld unit");
    talk.write(eld);
    const spoken = () => agent.write.mock.calls.map(([p]) => p as Buffer).find((p) => p[1] === (0x80 | 103));
    await vi.waitFor(() => expect(spoken()).toBeDefined());
    const rtp = spoken()!;
    expect([rtp[0], rtp.readUInt32BE(8), rtp.subarray(12)]).toEqual([0x80, CALL.audio, eld]);
    await talk.stop();
    expect(data.command).toHaveBeenLastCalledWith(1006, u32(3), 3, 0);
    router.close();
  });

  it("sends talkback audio only once start_intercom is written, as the app enables its mic on its success", async () => {
    const { router, agent, data } = layers();
    data.connected = false;
    const talkStart = { cmd: 1005, body: "native", payload: {}, layout: "u32-ch" } as const;
    const talkStop = { cmd: 1006, body: "native", payload: {}, layout: "u32-ch" } as const;
    const route = { ...ROUTE, version: 4000, live: { ...NVR_LIVE!, talkStart, talkStop } };
    const opening = router.mediaProviderFor(route).talkback!();
    await vi.waitFor(() => expect(agent.write).toHaveBeenCalled());
    showView(agent, Buffer.from("e1d0", "hex"));
    const talk = await opening;
    const audio = () => agent.write.mock.calls.filter(([p]) => ((p as Buffer)[1]! & 0x7f) === 103);
    talk.write(Buffer.from("before the start"));
    await new Promise((r) => setTimeout(r, 100));
    expect([data.command.mock.calls.length, audio().length]).toEqual([0, 0]);
    data.connected = true;
    await vi.waitFor(() => expect(data.command).toHaveBeenCalledWith(1005, u32(3), 3, 0));
    talk.write(Buffer.from("after the start"));
    await vi.waitFor(() => expect(audio()).toHaveLength(1));
    expect((audio()[0]![0] as Buffer).subarray(12)).toEqual(Buffer.from("after the start"));
    await talk.stop();
    router.close();
  });

  it("a failed start_intercom sends no stop_intercom until the talkback is stopped, as the app's player sits in Failed", async () => {
    const { router, agent, data, priv1 } = layers();
    const refused = () => {
      throw new Error("no data channel");
    };
    priv1.mockImplementationOnce(refused).mockImplementationOnce(refused);
    const talkStart = { cmd: 1005, body: "native", payload: {}, layout: "u32-ch" } as const;
    const talkStop = { cmd: 1006, body: "native", payload: {}, layout: "u32-ch" } as const;
    const route = { ...ROUTE, version: 4000, live: { ...NVR_LIVE!, talkStart, talkStop } };
    const opening = router.mediaProviderFor(route).talkback!();
    await vi.waitFor(() => expect(agent.write).toHaveBeenCalled());
    showView(agent);
    const talk = await opening;
    const failed = new Promise<Error>((r) => talk.on("error", r));
    expect((await failed).message).toContain("did not take start_intercom");
    await new Promise((r) => setTimeout(r, 50));
    expect(data.command).not.toHaveBeenCalled();
    await talk.stop();
    await vi.waitFor(() => expect(data.command).toHaveBeenCalledWith(1006, u32(3), 3, 0));
    router.close();
  });

  it("fails start_intercom on the data channel when the station answers it non-zero, as the native bridge reads it", async () => {
    const { router, agent, data } = layers();
    data.command.mockImplementation(async (cmd: number) => (cmd === 1005 ? u32(0xffffffff) : Buffer.alloc(0)));
    const talkStart = { cmd: 1005, body: "native", payload: {}, layout: "u32-ch" } as const;
    const talkStop = { cmd: 1006, body: "native", payload: {}, layout: "u32-ch" } as const;
    const opening = router.mediaProviderFor({ ...ROUTE, version: 4000, live: { ...NVR_LIVE!, talkStart, talkStop } })
      .talkback!();
    await vi.waitFor(() => expect(agent.write).toHaveBeenCalled());
    showView(agent);
    const talk = await opening;
    const failed = new Promise<Error>((r) => talk.on("error", r));
    expect((await failed).message).toContain("did not take start_intercom");
    await talk.stop();
    router.close();
  });

  it("refuses a second camera on a watched station, and with sessionPerCamera gives it a client of its own", async () => {
    const other: RtcLiveRoute = { ...ROUTE, cameraSn: "T8425P0000000002", channel: 4 };
    const single = layers();
    await single.router.mediaProviderFor(ROUTE).live();
    await expect(single.router.mediaProviderFor(other).live()).rejects.toThrow("is serving T8425P0000000001");
    const wall = layers(undefined, true);
    const a = await wall.router.mediaProviderFor(ROUTE).live();
    const b = await wall.router.mediaProviderFor(other).live();
    expect(wall.signal.call).toHaveBeenCalledTimes(2);
    expect(wall.signal.start).toHaveBeenCalledTimes(2);
    a.stop();
    b.stop();
    single.router.close();
    wall.router.close();
  });

  describe("a client per camera with sessionPerCamera", () => {
    const cameraOn = (n: number, live = NVR_LIVE): RtcLiveRoute => ({
      ...ROUTE,
      cameraSn: `T8425P000000000${n}`,
      channel: 2 + n,
      live,
    });
    /** A router whose every client is a fake of its own, in the order they were opened. */
    const wall = (onFrame?: RtcCommandRouterDeps["onFrame"]) => {
      const clients: (Pick<ReturnType<typeof layers>, "signal" | "data"> & { appId?: string })[] = [];
      const cached: string[] = [];
      const { agent, pmIce } = layers();
      const router = new RtcCommandRouter({
        userId: () => "synthetic-user",
        appId: "0123456789abcdef",
        sessionPerCamera: true,
        onFrame,
        tokens: { get: (key) => void cached.push(key), set: () => undefined },
        layers: {
          signal: ({ appId }) => {
            const { signal, data } = layers();
            clients.push({ appId, signal, data });
            return signal as unknown as RtcSignalClient;
          },
          priv1: (s) => clients.find((c) => (c.signal as unknown) === s)!.data as unknown as RtcDataChannel,
          pmIce,
        },
      });
      return { router, clients, cached, agent };
    };
    const notify = (c: { data: EventEmitter }) => c.data.emit("notify", 1351, Buffer.from("{}\0"), head(1351, 3));

    it("runs each camera's view on a login, app id and data channel of its own", async () => {
      const { router, clients, cached } = wall();
      router.keepWarm(cameraOn(1));
      await router.mediaProviderFor(cameraOn(1)).live();
      await router.mediaProviderFor(cameraOn(2)).live();
      expect(clients.map((c) => c.signal.call.mock.calls.length)).toEqual([0, 1, 1]);
      expect(new Set(clients.map((c) => c.appId)).size).toBe(3);
      expect(clients[0]!.appId).toBe("0123456789abcdef");
      expect(cached).toEqual([ROUTE.stationSn, mediaKeyOf(ROUTE.stationSn, 3), mediaKeyOf(ROUTE.stationSn, 4)]);
      await vi.waitFor(() => expect(clients.map((c) => c.data.listenerCount("notify"))).toEqual([1, 1, 1]));
      router.close();
      expect(clients.map((c) => c.signal.close.mock.calls.length)).toEqual([1, 1, 1]);
    });

    it("runs two lenses and the lens page of one camera side by side, each shared by its own readers", async () => {
      const { router, clients, cached } = wall();
      const media = router.mediaProviderFor({ ...cameraOn(1), sensors: [0, 1] });
      const open = await Promise.all([0, 1, 1, undefined].map((view) => media.live({ view })));
      expect(clients.map((c) => c.signal.call.mock.calls.length)).toEqual([1, 1, 1]);
      expect(new Set(clients.map((c) => c.appId)).size).toBe(3);
      expect(cached).toEqual([0, 1, undefined].map((view) => mediaKeyOf(ROUTE.stationSn, 3, view)));
      open[0]!.stop();
      const again = await media.live({ view: 1 });
      expect(clients).toHaveLength(3);
      expect(clients[1]!.signal.hangup).not.toHaveBeenCalled();
      again.stop();
      router.close();
    });

    it.each([
      ["the lens it names, watched before another one", [1, 0], undefined, 1, 0],
      ["a client of its own for a lens nobody watches", [0], undefined, 1, 1],
      ["the watched lens over a later one that lingers, without a view", [0, 1], 1, undefined, 0],
    ])("talks on %s", async (_name, watched, stopped, view, client) => {
      const { router, clients, agent } = wall();
      const talkStart = { cmd: 1005, body: "native", payload: {}, layout: "u32-ch" } as const;
      const talkStop = { cmd: 1006, body: "native", payload: {}, layout: "u32-ch" } as const;
      const media = router.mediaProviderFor({
        ...cameraOn(1, { ...NVR_LIVE!, talkStart, talkStop }),
        sensors: [0, 1],
      });
      const open = [];
      for (const lens of watched) open.push(await media.live({ view: lens }));
      if (stopped !== undefined) open[stopped]!.stop();
      const opening = media.talkback!({ view });
      setImmediate(() => showView(agent));
      const talk = await opening;
      const talked = () =>
        clients.flatMap((c, i) => (c.data.command.mock.calls.some(([cmd]) => (cmd as number) === 1005) ? [i] : []));
      await vi.waitFor(() => expect(talked()).toEqual([client]));
      expect(clients).toHaveLength(Math.max(watched.length, client + 1));
      await talk.stop();
      router.close();
    });

    it("hands a push on once, off the shared channel, or off one camera's when only those are connected", async () => {
      const onFrame = vi.fn();
      const { router, clients } = wall(onFrame);
      await router.mediaProviderFor(cameraOn(1)).live();
      await router.mediaProviderFor(cameraOn(2)).live();
      await vi.waitFor(() => expect(clients.map((c) => c.data.listenerCount("notify"))).toEqual([1, 1]));
      clients.forEach(notify);
      expect(onFrame).toHaveBeenCalledOnce();
      router.keepWarm(cameraOn(1));
      await vi.waitFor(() => expect(clients[2]?.data.listenerCount("notify")).toBe(1));
      clients.forEach(notify);
      expect(onFrame).toHaveBeenCalledTimes(2);
      router.close();
    });

    it("places a recording's PM call on the client it logged in, and closes that client with the recording", async () => {
      const { router, clients } = wall();
      const recording = router.mediaProviderFor(cameraOn(1)).recordFragments!();
      await vi.waitFor(() => expect(clients.some((c) => c.signal.call.mock.calls.length)).toBe(true));
      expect(clients).toHaveLength(1);
      expect(clients[0]!.signal.close).not.toHaveBeenCalled();
      recording.stop();
      router.close();
      expect(clients[0]!.signal.close).toHaveBeenCalledOnce();
    });

    it("closes a camera's client when its view stops, once the stop frame is out", async () => {
      vi.useFakeTimers();
      // A native 1004 without an `rtc_type` goes over the data channel, so the client has to outlive its answer.
      const { router, clients } = wall();
      const view = await router
        .mediaProviderFor(cameraOn(1, { ...NVR_LIVE, stop: { ...SOLO_LIVE.stop, rtcSendRoute: 0 } }))
        .live();
      await vi.advanceTimersByTimeAsync(100);
      const { data, signal } = clients[0]!;
      let answer!: (reply: Buffer<ArrayBuffer>) => void;
      data.command.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      view.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(data.command).toHaveBeenCalledOnce();
      expect(signal.close).not.toHaveBeenCalled();
      answer(Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(0);
      expect(signal.close).toHaveBeenCalledOnce();
      void router.mediaProviderFor(cameraOn(1)).live();
      await vi.advanceTimersByTimeAsync(0);
      expect(clients.map((c) => c.signal.call.mock.calls.length)).toEqual([1, 1]);
      router.close();
    });
  });

  it("refuses a live view without the start JSON", async () => {
    const { router } = layers();
    await expect(router.mediaProviderFor({ ...ROUTE, live: undefined }).live()).rejects.toThrow("no RTC start frame");
    router.close();
  });

  it("rejects a live view at once with the error its signalling start failed with, and starts afresh next time", async () => {
    const { router, signal } = layers();
    signal.start.mockRejectedValueOnce(new Error("bind failed"));
    await expect(router.mediaProviderFor(ROUTE).live()).rejects.toThrow("bind failed");
    await router.mediaProviderFor(ROUTE).live();
    expect(signal.start).toHaveBeenCalledTimes(2);
    router.close();
  });

  it("names the last signalling answer when the login never comes", async () => {
    const { router, signal } = layers();
    signal.start.mockResolvedValueOnce(undefined);
    Object.assign(signal, { heard: "DISCOVER 200" });
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    await expect(router.mediaProviderFor(ROUTE).live()).rejects.toThrow(
      `rtc: ${ROUTE.stationSn} signalling did not log in within 20000 ms (last answer: DISCOVER 200)`,
    );
    router.close();
  });

  it("quick-logs a station in with its cached token and caches the token a new login hands out", async () => {
    const { signal, data, priv1, pmIce } = layers();
    const options: RtcSignalOptions[] = [];
    const token = { aes: "A".repeat(16), contactId: "synthetic-contact", addr: "192.0.2.2", authTimestamp: 1 };
    const tokens = { get: vi.fn(() => token), set: vi.fn() };
    const router = new RtcCommandRouter({
      userId: () => "synthetic-user",
      appId: "0123456789abcdef",
      tokens,
      layers: { signal: (o) => (options.push(o), signal as unknown as RtcSignalClient), priv1, pmIce },
    });
    await router.dispatchCommand(ROUTE, { kind: "set-json", param: 1400, data: {}, channel: 3 });
    expect([tokens.get.mock.calls[0], options[0]!.token]).toEqual([[ROUTE.stationSn], token]);
    const fresh = { ...token, aes: "B".repeat(16) };
    signal.emit("token", fresh);
    expect(tokens.set).toHaveBeenCalledExactlyOnceWith(ROUTE.stationSn, fresh);
    expect(data.command).toHaveBeenCalled();
    router.close();
  });

  it("ships without node-datachannel", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies).not.toHaveProperty("node-datachannel");
  });
});
