import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { StationUnreachableError, type LiveVideoFrame } from "../../../core/contracts.js";
import type { Logger } from "../../../core/logger.js";
import type { RtcCallSdp } from "../call.js";
import type { IceAgent } from "../ice.js";
import { Anke, RtcPmLiveStream, ankeChecksum, ankeFrame } from "../pm-live.js";
import { mediaOpen } from "../rtp.js";

const CALL: RtcCallSdp = {
  ufrag: "abcd",
  pwd: "q".repeat(22),
  key: "0123456789abcdefXYZ",
  iv: "ivivivivivab",
  audio: 0x11223344,
  video: 7,
};
const CHANNEL = 3;
const START_JSON = JSON.stringify({ cmd: 1003, mChannel: CHANNEL, payload: { chn_list: [] } });
const STOP_JSON = JSON.stringify({ cmd: 1004, mChannel: CHANNEL, mValue3: 0, payload: { channel: CHANNEL } });
const command =
  (json: string, cmd = 1350, flag = 0) =>
  () => ({ cmd, body: Buffer.from(json), channel: CHANNEL, flag });
const [START, STOP] = [command(START_JSON), command(STOP_JSON)];
const SSRC = 0x0a0b0c0d;
const WAIT = { stationSn: "T8000P0000000000", connectMs: 20_000 };

/** The station's GCM: key = first 16 chars, nonce = the iv string, no AAD, tag appended. */
function seal(unit: Buffer, clear: number): Buffer {
  const c = createCipheriv("aes-128-gcm", Buffer.from(CALL.key.slice(0, 16)), Buffer.from(CALL.iv));
  const ct = Buffer.concat([c.update(unit.subarray(clear)), c.final()]);
  return Buffer.concat([unit.subarray(0, clear), ct, c.getAuthTag()]);
}

/** A station RTP packet: plain, as the app's SRTP session passes it. */
function rtpPacket(seq: number, payload: Buffer, marker: boolean, pt = 99): Buffer {
  const h = Buffer.alloc(12);
  h[0] = 0x80;
  h[1] = (marker ? 0x80 : 0) | pt;
  h.writeUInt16BE(seq, 2);
  h.writeUInt32BE(9000, 4);
  h.writeUInt32BE(SSRC, 8);
  return Buffer.concat([h, payload]);
}

/** A station RTCP APP `AZWC` packet around an ANKE frame, plain. */
function rtcpApp(frame: Buffer): Buffer {
  const pad = Buffer.alloc((4 - (frame.length % 4)) % 4);
  const h = Buffer.from([0x9e, 204, 0, 0, 0, 0, 0, 0, 0x41, 0x5a, 0x57, 0x43]);
  h.writeUInt16BE((12 + frame.length + pad.length) / 4 - 1, 2);
  h.writeUInt32BE(SSRC, 4);
  return Buffer.concat([h, frame, pad]);
}

const xzyhReply = (result: number, cmd = 1350) => {
  const f = Buffer.alloc(20);
  f.write("XZYH", 0, "latin1");
  f.writeUInt16LE(cmd, 4);
  f.writeUInt32LE(4, 6);
  f.writeInt32LE(result, 16);
  return f;
};

/** The ANKE frame of one APP packet the app wrote, after the plain 12-byte RTCP header. */
const frameOf = (p: Buffer) => p.subarray(12, 12 + 20 + p.readUInt32LE(24));

function fakeAgent(connected = false) {
  const agent = Object.assign(new EventEmitter(), { connected, write: vi.fn<(d: Buffer) => void>() });
  return agent as typeof agent & IceAgent;
}

beforeEach(() => vi.useFakeTimers({ now: 1_700_000_000_000 }));
afterEach(() => vi.useRealTimers());

describe("ANKE frame", () => {
  it("checksums bytes 0..15 and the payload, 0xAA pad included", () => {
    const f = ankeFrame(1, 1, Buffer.from([1, 2, 3]));
    expect([...f.subarray(0, 12)]).toEqual([0x78, 0x56, 0x34, 0x12, 1, 0, 0, 0, 1, 0xaa, 0xaa, 0xaa]);
    expect(f.readUInt32LE(16)).toBe(0x78 + 0x56 + 0x34 + 0x12 + 1 + 1 + 3 * 0xaa + 3 + 6);
    expect(ankeChecksum(f)).toBe(f.readUInt32LE(16));
  });

  it("ACKs a data frame with type 2, re-ACKs a duplicate without queueing it, drops a bad checksum", () => {
    const out: Buffer[] = [];
    const anke = new Anke(CALL.audio, (p) => out.push(p));
    const data = ankeFrame(7, 1, xzyhReply(1));
    anke.input(data);
    anke.input(data);
    const bad = Buffer.from(data);
    bad.writeUInt32LE(8, 4);
    anke.input(bad);
    expect(out).toHaveLength(2);
    for (const p of out) {
      const ack = frameOf(p);
      expect([ack.length, ack.readUInt32LE(4), ack[8], ack.readUInt32LE(12)]).toEqual([20, 7, 2, 0]);
      expect(ack.readUInt32LE(16)).toBe(ankeChecksum(ack));
    }
    expect(anke.result(1350)).toBe(1);
    expect(anke.result(1350)).toBe(-1);
    anke.close();
  });

  it("resends a frame +100, +200, +500, +500, +500 ms, then drops it; an ACK stops it", () => {
    const at: number[] = [];
    const t0 = Date.now();
    const anke = new Anke(CALL.audio, () => at.push(Date.now() - t0));
    anke.send(Buffer.from("x"));
    vi.advanceTimersByTime(5000);
    expect(at).toEqual([0, 100, 300, 800, 1300, 1800]);
    at.length = 0;
    anke.send(Buffer.from("y"));
    anke.input(ankeFrame(1, 2));
    vi.advanceTimersByTime(5000);
    expect(at).toEqual([5000]);
    anke.close();
  });
});

describe("media AES-GCM", () => {
  it("opens an audio payload whole, its tag the last 16 bytes", () => {
    const audio = Buffer.from("aac frame bytes");
    const sealed = seal(audio, 0);
    expect(sealed.length).toBe(audio.length + 16);
    expect(mediaOpen(CALL.key, CALL.iv, sealed, 0)).toEqual(audio);
    sealed[0]! ^= 1;
    expect(mediaOpen(CALL.key, CALL.iv, sealed, 0)).toBeUndefined();
  });
});

describe("RtcPmLiveStream", () => {
  const sps = Buffer.concat([Buffer.from([0x67, 0x42]), Buffer.alloc(20, 0x11)]);
  const pps = Buffer.concat([Buffer.from([0x68, 0xce]), Buffer.alloc(20, 0x22)]);
  const idr = Buffer.concat([Buffer.from([0x65, 0x88]), Buffer.alloc(40, 0x33)]);
  const sc = Buffer.from([0, 0, 0, 1]);
  const trailer = (ms: bigint = BigInt(Date.now())) => {
    const t = Buffer.alloc(9);
    t.writeBigUInt64LE(ms);
    t[8] = CHANNEL;
    return t;
  };
  /** SPS, PPS, IDR as the station sends them: each parameter set sealed from byte 2, the IDR from its header + 2. */
  function keyframe(seq: number): Buffer[] {
    const unit = Buffer.concat([sc, sps, sc, pps, sc, idr]);
    const sealed = seal(unit, 4 + sps.length + 4 + pps.length + 4 + 2);
    const idrPart = sealed.subarray(4 + sps.length + 4 + pps.length + 4);
    return [
      rtpPacket(seq, seal(sps, 2), false),
      rtpPacket(seq + 1, seal(pps, 2), false),
      rtpPacket(seq + 2, Buffer.concat([idrPart, trailer()]), true),
    ];
  }

  function stream(gcm = true, start = START, logger?: Logger) {
    const agent = fakeAgent();
    const s = new RtcPmLiveStream(agent, { ...WAIT, call: CALL, gcm, cmdGcm: gcm, start, stop: STOP, logger });
    const errors: Error[] = [];
    const frames: LiveVideoFrame[] = [];
    s.on("error", (e) => errors.push(e)).on("video", (f) => frames.push(f));
    return { agent, s, errors, frames };
  }

  it("reports 10 Mbit/s to a T8N00 from its connection until the view ends", () => {
    const agent = fakeAgent();
    const opts = {
      ...WAIT,
      stationSn: "T8N00P0000000000",
      call: CALL,
      gcm: true,
      cmdGcm: true,
      start: START,
      stop: STOP,
    };
    const s = new RtcPmLiveStream(agent, opts);
    const reports = () => agent.write.mock.calls.flatMap(([p]) => (p[1] === 206 ? [p.toString("hex")] : []));
    s.start();
    vi.advanceTimersByTime(1000);
    expect(reports()).toEqual([]);
    agent.connected = true;
    agent.emit("connected");
    // REMB (RFC 4585 PSFB, FMT 15) from the audio SSRC: one SSRC entry of 0, 156250 << 6 bit/s.
    const remb = "8fce0005" + "11223344" + "00000000" + "52454d42" + "011a625a" + "00000000";
    expect(reports()).toEqual([remb]);
    expect(agent.write.mock.calls[0]![0][1]).toBe(206);
    vi.advanceTimersByTime(600);
    expect(reports()).toEqual([remb, remb, remb, remb]);
    s.stop();
    vi.advanceTimersByTime(1000);
    expect(reports()).toHaveLength(4);
  });

  it("reports no bandwidth to another station", () => {
    const { agent, s } = stream();
    s.start();
    agent.emit("connected");
    vi.advanceTimersByTime(600);
    expect(agent.write.mock.calls.some(([p]) => p[1] === 206)).toBe(false);
  });

  it("sends the start once ICE connects, as a plain RTCP APP `ANKE` frame of a sealed 1350", () => {
    const { agent, s } = stream();
    s.start();
    expect(agent.write).not.toHaveBeenCalled();
    agent.emit("connected");
    const p = agent.write.mock.calls[0]![0];
    expect([p[0], p[1], p.readUInt32BE(4), p.toString("latin1", 8, 12)]).toEqual([0x9e, 204, CALL.audio, "ANKE"]);
    const f = frameOf(p);
    expect(p.length).toBe(12 + Math.ceil(f.length / 4) * 4);
    expect(p.readUInt16BE(2)).toBe(p.length / 4 - 1);
    expect([f.readUInt32LE(4), f[8], f.readUInt32LE(16)]).toEqual([0, 1, ankeChecksum(f)]);
    const x = f.subarray(20);
    expect([x.toString("latin1", 0, 4), x.readUInt16LE(4), x[10], x[12], x[13]]).toEqual([
      "XZYH",
      1350,
      0x0a,
      CHANNEL,
      1,
    ]);
    const body = x.subarray(16);
    expect(body.readUInt32LE(28)).toBe(0x01020304);
    const d = createDecipheriv("aes-128-gcm", Buffer.from(CALL.key.slice(0, 16)), body.subarray(16, 28));
    d.setAAD(Buffer.from("eufy security"));
    d.setAuthTag(body.subarray(0, 16));
    expect(Buffer.concat([d.update(body.subarray(32)), d.final()]).toString()).toBe(START_JSON);
  });

  /** The bring-up's phases, in order, from the trace records the stream logs at debug. */
  function phases() {
    const seen: string[] = [];
    const logger = {
      debug: (_m: string, t?: { phase?: string }) => t?.phase && seen.push(t.phase),
      info() {},
      warn() {},
      error() {},
    };
    return { seen, ...stream(true, START, logger as Logger) };
  }

  it("rejects ICE that never connects with StationUnreachableError at the connect wait, before the warm deadline", () => {
    const { s, errors, seen } = phases();
    s.start();
    vi.advanceTimersByTime(WAIT.connectMs - 1);
    expect(errors).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(errors).toEqual([expect.any(StationUnreachableError)]);
    expect((errors[0] as StationUnreachableError).waitedMs).toBe(WAIT.connectMs);
    expect(seen).toEqual(["session-connect-wait", "session-unreachable"]);
  });

  it("rejects a call hung up before ICE connects, the signalling never answering, as unreachable", () => {
    const { agent, s, errors, seen } = phases();
    s.start();
    vi.advanceTimersByTime(5000);
    agent.emit("close");
    expect(errors).toEqual([expect.any(StationUnreachableError)]);
    expect(seen).toEqual(["session-connect-wait", "session-unreachable"]);
  });

  it("traces the wait, then the connect, and arms nothing past it", () => {
    const { agent, s, errors, seen } = phases();
    s.start();
    agent.emit("connected");
    vi.advanceTimersByTime(WAIT.connectMs);
    expect(seen).toEqual(["session-connect-wait", "session-connected"]);
    expect(errors.filter((e) => e instanceof StationUnreachableError)).toEqual([]);
  });

  it("emits the decrypted key frame from a station RTP stream, parameter sets opened from byte 2, stamped with its trailer's Unix ms", () => {
    const { agent, s, frames } = stream();
    s.start();
    for (const p of keyframe(100)) agent.emit("data", p);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ codec: "h264", keyframe: true, sourceTimestamp: 1_700_000_000_000 });
    expect(frames[0]!.data).toEqual(Buffer.concat([sc, sps, sc, pps, sc, idr]));
  });

  it("drops a unit whose trailer names another channel, then waits for a key frame; tells why at debug on stop", () => {
    const debug: string[] = [];
    const logger = { debug: (m: string) => debug.push(m), info() {}, warn() {}, error() {} };
    const { agent, s, frames } = stream(false, START, logger);
    s.start();
    const p = (seq: number, ch: number) => {
      const t = trailer();
      t[8] = ch;
      return rtpPacket(seq, Buffer.concat([Buffer.from([0x41, 0x9a, 1, 2]), t]), true);
    };
    agent.emit("data", p(1, CHANNEL + 1));
    agent.emit("data", p(2, CHANNEL));
    for (let seq = 4; seq <= 36; seq++) agent.emit("data", p(seq, CHANNEL));
    expect(frames).toHaveLength(0);
    s.stop();
    expect(debug.filter((m) => m.startsWith("[rtc-pm] video"))).toEqual([
      "[rtc-pm] video: 0 units delivered; dropped 1 for an RTP gap, 1 for the channel trailer, 0 for the key frame tag, 33 waiting for a key frame",
    ]);
  });

  it("emits payload type 111 as the app decodes it: ADTS as aac-lc, else aac-eld; trailer off, opened whole (inserted when its tag fails), a mismatched channel dropped", () => {
    const { agent, s } = stream();
    const audio: unknown[] = [];
    s.on("audio", (f) => audio.push(f));
    s.start();
    const adts = Buffer.concat([Buffer.from("fff16040", "hex"), Buffer.alloc(20, 0x21)]);
    const eld = Buffer.from("a raw eld unit");
    const other = trailer();
    other[8] = CHANNEL + 1;
    const badTag = seal(adts, 0);
    badTag[badTag.length - 1]! ^= 1;
    agent.emit("data", rtpPacket(1, Buffer.concat([seal(adts, 0), trailer()]), true, 111));
    agent.emit("data", rtpPacket(2, Buffer.concat([seal(adts, 0), other]), true, 111));
    agent.emit("data", rtpPacket(3, Buffer.concat([badTag, trailer()]), true, 111));
    agent.emit("data", rtpPacket(4, Buffer.concat([seal(eld, 0), trailer()]), true, 111));
    const sourceTimestamp = 1_700_000_000_000;
    expect(audio).toEqual([
      { codec: "aac-lc", data: adts, sourceTimestamp },
      { codec: "aac-lc", data: adts, sourceTimestamp },
      { codec: "aac-eld", data: eld, config: Buffer.from("f8f03000", "hex"), sourceTimestamp },
    ]);
  });

  it("stamps each audio frame with its trailer's Unix ms, the video's clock; none when the trailer is past 100 years ahead", () => {
    const { agent, s, frames } = stream();
    const audio: { sourceTimestamp?: number }[] = [];
    s.on("audio", (f) => audio.push(f));
    s.start();
    for (const p of keyframe(100)) agent.emit("data", p);
    const unit = () => seal(Buffer.from([0x78, 1, 2, 3]), 0);
    agent.emit("data", rtpPacket(1, Buffer.concat([unit(), trailer(1_699_999_999_980n)]), true, 111));
    agent.emit("data", rtpPacket(2, Buffer.concat([unit(), trailer(1_700_000_000_012n)]), true, 111));
    agent.emit("data", rtpPacket(3, Buffer.concat([unit(), trailer(2n ** 63n)]), true, 111));
    expect(frames[0]!.sourceTimestamp).toBe(1_700_000_000_000);
    expect(audio.map((f) => f.sourceTimestamp)).toEqual([1_699_999_999_980, 1_700_000_000_012, undefined]);
  });

  it("emits a repeated audio packet once: a seq not past the last one emitted is dropped, across the 16-bit wrap", () => {
    const { agent, s } = stream();
    const seqs: number[] = [];
    s.on("audio", (f: { data: Buffer }) => seqs.push(f.data[4]!));
    s.start();
    const send = (seq: number) =>
      agent.emit(
        "data",
        rtpPacket(seq, Buffer.concat([seal(Buffer.from([0x78, 1, 2, 3, seq & 0xff]), 0), trailer()]), true, 111),
      );
    for (const seq of [0xfffe, 0xfffe, 0xffff, 0xfffe, 0, 0, 1, 0xffff, 1, 2]) send(seq);
    expect(seqs).toEqual([0xfe, 0xff, 0, 1, 2]);
  });

  it("describes the first audio payloads at debug: RTP seq and timestamp, trailer, tag and the first plaintext bytes", () => {
    const debug: string[] = [];
    const logger = { debug: (m: string) => debug.push(m), info() {}, warn() {}, error() {} };
    const agent = fakeAgent();
    const s = new RtcPmLiveStream(agent, {
      ...WAIT,
      call: CALL,
      gcm: true,
      cmdGcm: true,
      start: START,
      stop: STOP,
      logger,
    });
    s.start();
    const badTag = seal(Buffer.from([0xff, 0xf1, 0x50, 0x80, 9]), 0);
    badTag[badTag.length - 1]! ^= 1;
    agent.emit("data", rtpPacket(1, Buffer.concat([seal(Buffer.from([0x78, 1, 2, 3, 4]), 0), trailer()]), true, 111));
    agent.emit("data", rtpPacket(2, Buffer.concat([badTag, trailer()]), true, 111));
    for (let i = 3; i < 40; i++)
      agent.emit("data", rtpPacket(i, Buffer.concat([seal(Buffer.from([0x78, 1]), 0), trailer()]), true, 111));
    const audio = debug.filter((m) => m.startsWith("[rtc-pm] audio"));
    expect(audio).toHaveLength(20);
    expect(audio[0]).toBe("[rtc-pm] audio #1 seq=1 ts=9000 payload=30 trailer=9 gcm=ok head=78010203");
    expect(audio[1]).toBe("[rtc-pm] audio #2 seq=2 ts=9000 payload=30 trailer=9 gcm=failed head=fff15080");
  });

  it("sends talkback AAC as the app's encoder does: plain RTP 103, sealed whole, an ADTS frame 1024 ticks, an ELD unit 480", () => {
    const { agent, s } = stream();
    const adts = Buffer.from("fff15080", "hex");
    const eld = Buffer.from("an eld unit");
    s.sendAudio(adts);
    s.sendAudio(adts);
    s.sendAudio(eld);
    const [a, b, c] = agent.write.mock.calls.map(([p]) => p as Buffer);
    expect([a![1], b![1], a!.readUInt32BE(8)]).toEqual([0x80 | 103, 103, CALL.audio]);
    const step = (x: Buffer, y: Buffer) => [
      (y.readUInt16BE(2) - x.readUInt16BE(2)) & 0xffff,
      (y.readUInt32BE(4) - x.readUInt32BE(4)) >>> 0,
    ];
    expect([step(a!, b!), step(b!, c!)]).toEqual([
      [1, 1024],
      [1, 480],
    ]);
    expect(mediaOpen(CALL.key, CALL.iv, c!.subarray(12), 0)).toEqual(eld);
  });

  it("succeeds on the station's 1350 reply, and on a first video unit", async () => {
    const a = stream();
    a.s.start();
    a.agent.emit("connected");
    a.agent.emit("data", rtcpApp(ankeFrame(0, 1, xzyhReply(1))));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.errors).toEqual([]);
    expect(a.agent.write.mock.calls.some(([p]) => frameOf(p)[8] === 2)).toBe(true);

    const b = stream();
    b.s.start();
    b.agent.emit("connected");
    await vi.advanceTimersByTimeAsync(3_000);
    for (const p of keyframe(1)) b.agent.emit("data", p);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(b.errors).toEqual([]);

    const c = stream();
    c.s.start();
    c.agent.emit("connected");
    await vi.advanceTimersByTimeAsync(9_900);
    expect(c.errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(c.errors.map((e) => e.message)).toEqual(["rtc pm live: start not answered"]);
  });

  it("checks a 1700 start's answer under 1700, with its flag in header byte 14", async () => {
    const { agent, s, errors } = stream(false, command("{}", 1700, 10));
    s.start();
    agent.emit("connected");
    expect(frameOf(agent.write.mock.calls[0]![0])[20 + 14]).toBe(10);
    agent.emit("data", rtcpApp(ankeFrame(0, 1, xzyhReply(0, 1700))));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(errors.map((e) => e.message)).toEqual(["rtc pm live: start refused (0)"]);
  });

  it("fails at once on a reply of 0 or below, naming the station's result", async () => {
    for (const result of [0, -5]) {
      const { agent, s, errors } = stream();
      s.start();
      agent.emit("connected");
      agent.emit("data", rtcpApp(ankeFrame(0, 1, xzyhReply(result))));
      await vi.advanceTimersByTimeAsync(1_100);
      expect(errors.map((e) => e.message)).toEqual([`rtc pm live: start refused (${result})`]);
    }
  });

  it("keeps a view whose start is answered 0 once audio or part of a video unit has arrived", async () => {
    const audio = rtpPacket(1, Buffer.concat([seal(Buffer.from([0xff, 0xf1, 1, 2]), 0), trailer()]), true, 111);
    const [part, ...rest] = keyframe(1);
    for (const [media, later] of [[audio, keyframe(1)] as const, [part!, rest] as const]) {
      const { agent, s, errors, frames } = stream();
      s.start();
      agent.emit("connected");
      agent.emit("data", rtcpApp(ankeFrame(0, 1, xzyhReply(0))));
      agent.emit("data", media);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(errors).toEqual([]);
      for (const p of later) agent.emit("data", p);
      expect(frames.map((f) => f.keyframe)).toEqual([true]);
    }
  });

  it("sends the stop as the next ANKE frame, inner cmd 1004", () => {
    const agent = fakeAgent(true);
    const s = new RtcPmLiveStream(agent, {
      ...WAIT,
      call: CALL,
      gcm: false,
      cmdGcm: false,
      start: START,
      stop: STOP,
    });
    s.start();
    s.stop();
    const f = frameOf(agent.write.mock.calls[1]![0]);
    expect(f.readUInt32LE(4)).toBe(1);
    expect(JSON.parse(f.subarray(36).toString()).cmd).toBe(1004);
  });
});
