/**
 * Live view over the vendor app's PrivMedia (PM) call: the live commands as `ANKE` RTCP APP frames, the station's
 * RTP video turned into Annex-B access units, its AAC audio, and talkback AAC back.
 *
 * `ANKE` frame, all fields little-endian: u32 magic 0x12345678, u32 seq, u8 type, 3 bytes 0xAA, u32 payload length,
 * u32 checksum (the byte sum of bytes 0..15 and the payload, wrapping), then the payload. Type 1 carries data, 2
 * acknowledges the seq it echoes, 8 asks for an MTU reply (type 9); 8 and 9 are not checksummed. It leaves as a plain
 * RTCP APP packet (subtype 30, name `ANKE`, sender SSRC = the call's audio value, payload zero-padded to 4 bytes); the
 * station's frames arrive as RTCP whose bytes 8..11 read `AZWC`, the frame from byte 12. RTP and RTCP are plain both
 * ways: the app's SRTP session passes every packet through unchanged.
 *
 * Audio arrives under the offer's `a=rtpmap:111 opus/48000/2`, but each payload is one AAC frame: the app's NetEq
 * builds every receive decoder as its AAC decoder (16 kHz mono), whatever the payload type names, and takes a frame
 * opening with an ADTS sync (`FF Fx`) as AAC-LC, anything else as a raw AAC-ELD unit.
 */
import { randomInt } from "node:crypto";
import { EventEmitter } from "node:events";
import { StationUnreachableError, type LiveStreamHandle } from "../../core/contracts.js";
import { noopLogger, type Logger } from "../../core/logger.js";
import { hasIdr } from "../p2p/annexb.js";
import { AAC_ELD_AUDIO_SPECIFIC_CONFIG } from "../p2p/audio-frame.js";
import { MAGIC_WORD } from "../p2p/codec.js";
import { traceLiveStart } from "../p2p/live-trace.js";
import type { RtcCallSdp } from "./call.js";
import { commandFrame, type RtcCommandCounter } from "./data-channel.js";
import type { IceAgent } from "./ice.js";
import { RtpDepacketizer, idrAt, mediaOpen, mediaSeal, rtpPayload } from "./rtp.js";

const MAGIC = 0x12345678;
const AZWC = 0x415a5743;
const VIDEO_PT: Record<number, "h264" | "h265"> = { 97: "h265", 99: "h264" };
/** The station's audio payload type (the offer's `opus/48000/2`); talkback leaves under the app's AAC encoder's 103. */
const AUDIO_PT = 111;
const TALK_PT = 103;
/** How many audio payloads {@link RtcPmLiveStream} describes at debug per stream. */
const AUDIO_LOG_PACKETS = 20;
/** How often a T8N00 is told the bandwidth it can send at, and its RTCP REMB: 156250 << 6 (10 Mbit/s), SSRC 0. */
const REMB_MS = 200;
const REMB = Buffer.from("8fce0005000000000000000052454d42011a625a00000000", "hex");
/** How far in ms a live-stream trailer timestamp may lie ahead of the clock: 100 years of 365.25 days. */
const TRAILER_AHEAD = 3155760000000n;

/** Whether an AAC unit opens with an ADTS sync, the app's test for AAC-LC (anything else is AAC-ELD). */
const isAdts = (unit: Buffer): boolean => unit[0] === 0xff && unit[1]! >= 0xf0;

/** The app's media AES-GCM gate (`RTCSdkClient.setDeviceVersion`, `isEncVersion`); any other model always encrypts. */
const MEDIA_GCM: Record<string, (v: number) => boolean> = {
  T8223: () => true,
  T8224: () => true,
  T8030: () => true,
  T8025: () => true,
  T8172: (v) => v >= 1021,
  T8N00: (v) => (v >= 1089 && v < 1200) || v >= 1209,
  T9000: (v) => v >= 4100,
};

/** Whether a device's live media is AES-GCM: by serial prefix and the firmware version with its dots removed. */
export function mediaGcm(sn: string, version: number): boolean {
  return MEDIA_GCM[sn.slice(0, 5)]?.(version) ?? true;
}

/** The `ANKE` checksum of a frame: bytes 0..15 and the payload its length field states. */
export function ankeChecksum(f: Buffer): number {
  let sum = 0;
  for (const b of f.subarray(0, 16)) sum += b;
  for (const b of f.subarray(20, 20 + f.readUInt32LE(12))) sum += b;
  return sum >>> 0;
}

/** An `ANKE` frame of `type` with `payload`. */
export function ankeFrame(seq: number, type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const f = Buffer.concat([Buffer.alloc(20, 0xaa), payload]);
  f.writeUInt32LE(MAGIC, 0);
  f.writeUInt32LE(seq >>> 0, 4);
  f[8] = type;
  f.writeUInt32LE(payload.length, 12);
  f.writeUInt32LE(type === 9 ? 0 : ankeChecksum(f), 16);
  return f;
}

interface Sent {
  seq: number;
  frame: Buffer;
  retries: number;
  last: number;
  timeout: number;
}

/**
 * The `ANKE` reliability layer of one call. A data frame is resent unchanged every 100 ms tick once 100, 200, 500,
 * 500 and 500 ms have passed since its previous send, and dropped one 500 ms period after the fifth resend or on its
 * ACK. A received data frame is ACKed, duplicates (among the last 1000 seqs) only re-ACKed; new payloads queue for
 * {@link Anke.result}.
 */
export class Anke {
  private seq = 0;
  private readonly sent: Sent[] = [];
  private readonly seen: number[] = [];
  private readonly received: Buffer[] = [];
  private readonly timer = setInterval(() => this.tick(), 100);

  constructor(
    private readonly ssrc: number,
    private readonly out: (packet: Buffer) => void,
  ) {}

  /** Send `payload` as a type-1 frame. */
  send(payload: Buffer): void {
    const frame = ankeFrame(this.seq, 1, payload);
    this.sent.push({ seq: this.seq++, frame, retries: 0, last: Date.now(), timeout: 100 });
    this.write(frame);
  }

  /** One station frame. */
  input(f: Buffer): void {
    if (f.length < 20 || f.readUInt32LE(0) !== MAGIC) return;
    const [seq, type] = [f.readUInt32LE(4), f[8]!];
    if ((type & 0xfe) !== 8 && f.readUInt32LE(16) !== ankeChecksum(f)) return;
    if (type === 2) for (let i = this.sent.length; i--;) if (this.sent[i]!.seq === seq) this.sent.splice(i, 1);
    if (type === 8 && f.length >= 34) this.write(ankeFrame(seq, 9, f.subarray(20, 34)));
    if (type !== 1) return;
    if (!this.seen.includes(seq)) {
      if (this.seen.push(seq) > 1000) this.seen.shift();
      this.received.push(Buffer.from(f.subarray(20, 20 + f.readUInt32LE(12))));
    }
    this.write(ankeFrame(seq, 2));
  }

  /**
   * The app's check of a command's answer, taking one queued payload: -1 when none is queued; its length when it is
   * 15 bytes or shorter, not an `XZYH` frame of command `cmd`, or states an empty body; else the i32 at byte 16 (a
   * reply shorter than 20 bytes reads 0xAA past its end). Above 0 is success.
   */
  result(cmd: number): number {
    const p = this.received.shift();
    if (!p) return -1;
    if (p.length <= 15 || p.toString("latin1", 0, 4) !== MAGIC_WORD || p.readUInt16LE(4) !== cmd || !p.readUInt32LE(6))
      return p.length;
    return Buffer.concat([p, Buffer.alloc(4, 0xaa)]).readInt32LE(16);
  }

  close(): void {
    clearInterval(this.timer);
  }

  private tick(): void {
    const now = Date.now();
    for (const s of [...this.sent]) {
      if (now - s.last < Math.min(500, s.timeout)) continue;
      if (s.retries >= 5) {
        this.sent.splice(this.sent.indexOf(s), 1);
        continue;
      }
      s.retries++;
      s.last = now;
      s.timeout = s.timeout < 200 ? s.timeout + 100 : 500;
      this.write(s.frame);
    }
  }

  private write(frame: Buffer): void {
    const pad = Buffer.alloc((4 - (frame.length % 4)) % 4);
    const h = Buffer.from([0x9e, 204, 0, 0, 0, 0, 0, 0, 0x41, 0x4e, 0x4b, 0x45]);
    h.writeUInt16BE((12 + frame.length + pad.length) / 4 - 1, 2);
    h.writeUInt32BE(this.ssrc >>> 0, 4);
    this.out(Buffer.concat([h, frame, pad]));
  }
}

/**
 * A live command as the app's RTC sender frames it: its id, body, header channel and header byte 14; `send` when the
 * sender routes it over the data channel instead, where the native bridge waits for its answer: `true` on code 0.
 */
export interface RtcLiveCommand {
  cmd: number;
  body: Buffer;
  channel: number;
  flag: number;
  send?: () => Promise<boolean>;
}

export interface RtcPmLiveOptions {
  /** The PM call's `sdp_info`: its audio value is the RTCP sender SSRC, its key and iv the media AES-GCM's. */
  call: RtcCallSdp;
  /** Whether the device's media is AES-GCM ({@link mediaGcm}). */
  gcm: boolean;
  /** The station the call is to, and how long in ms its ICE may take to connect. */
  stationSn: string;
  connectMs: number;
  /** Whether its live commands are ({@link cmdGcm}). */
  cmdGcm: boolean;
  /** The commands that start (framed on `start()`) and stop (framed when sent) the view. */
  start: () => RtcLiveCommand;
  stop: () => RtcLiveCommand;
  counter?: RtcCommandCounter;
  /** A new call and its ICE for a view whose call was hung up before it connected; `undefined` when the view ends. */
  redial?: () => Promise<{ call: RtcCallSdp; agent: IceAgent }> | undefined;
  logger?: Logger;
}

/**
 * One live view on a PM call's media ICE. `start()` sends the start once ICE is connected and then checks for its
 * answer at once and every second, ten times: a queued reply above 0 or media already arriving is success, any other
 * answer or ten empty checks end the view with `error`. ICE that closes or is not connected within `connectMs` ends
 * it with a {@link StationUnreachableError}, unless `redial` gives a new call to go on with inside the same `connectMs`.
 * `stop()` sends the stop.
 *
 * Video is the RTP of payload type 97 (H.265) or 99 (H.264). With `gcm`, a parameter-set packet (H.264 SPS/PPS
 * over 18 bytes, H.265 VPS/SPS/PPS over 16) is opened from its third byte; a packet that does not open is kept. Each
 * access unit's last byte must be the start's header channel (`sendRTCChannelNotify`), else it is dropped; the 8
 * bytes before it, a u64 LE ms timestamp no further than 100 years ahead of the clock, go with it. A key frame of 17
 * bytes or more with its IDR NAL header past offset 0 is then opened from that header + 2, and dropped when it does
 * not open. After a drop, units wait for the next key frame. Audio (payload type 111) carries the same trailer, its
 * timestamp going with the frame as the video's does, so both stamp one device clock; with `gcm`, audio is opened
 * whole, and a payload whose tag fails goes on deciphered all the same, as the app inserts it. An audio packet whose
 * RTP seq is not past the last one emitted is a repeat, and dropped.
 */
export class RtcPmLiveStream extends EventEmitter implements LiveStreamHandle {
  private anke!: Anke;
  private readonly logger: Logger;
  private audioLogged = 0;
  private audioSeq?: number;
  /** Video units delivered, and dropped after depacketising: channel trailer, key frame tag, waiting for a key frame. */
  private readonly video = { units: 0, channel: 0, tag: 0, waitKey: 0, logged: false };
  private call!: RtcCallSdp;
  private seal?: { key: Buffer; counter: RtcCommandCounter };
  private readonly units = new Map<number, RtpDepacketizer>();
  private running = false;
  private closed = false;
  private firstUnit = false;
  /** The result of the last {@link command}'s `ANKE` answer when it was 0 or below and not -1 (none queued). */
  private refusal?: number;
  private firstKey = false;
  private waitKey = false;
  private startedAt = 0;
  private startCommand?: RtcLiveCommand;
  private talkSeq?: number;
  private talkTs?: number;
  private connectTimer?: NodeJS.Timeout;
  private rembTimer?: NodeJS.Timeout;
  private readonly onConnected = () => {
    clearTimeout(this.connectTimer);
    const waitedMs = Date.now() - this.startedAt;
    traceLiveStart(this.logger, { phase: "session-connected", waitedMs, ...this.agent.peerPath });
    this.sendStart();
  };
  private readonly onClose = () => {
    this.closed = true;
    const again = this.running && !this.agent.connected ? this.opts.redial?.() : undefined;
    if (again) {
      this.anke.close();
      again.then(
        ({ agent, call }) => {
          this.use(agent, call);
          agent.once("connected", this.onConnected);
        },
        () => undefined,
      );
      return;
    }
    this.logVideo();
    this.anke.close();
    if (this.agent.connected) this.fail(new Error("rtc pm live: session closed"));
    else this.unreachable();
  };

  constructor(
    private agent: IceAgent,
    private readonly opts: RtcPmLiveOptions,
  ) {
    super();
    this.logger = opts.logger ?? noopLogger;
    this.use(agent, opts.call);
  }

  /** Run the view on `call` and its ICE. */
  private use(agent: IceAgent, call: RtcCallSdp): void {
    this.agent = agent;
    this.call = call;
    this.closed = false;
    this.anke = new Anke(call.audio, (p) => agent.write(p));
    if (this.opts.cmdGcm)
      this.seal = {
        key: Buffer.from(call.key, "latin1").subarray(0, 16),
        counter: this.opts.counter ?? { word: 0x01020304 },
      };
    agent.on("data", (d) => this.onDatagram(d));
    agent.once("close", this.onClose);
  }

  start(): this {
    if (this.running || this.closed) return this;
    this.running = true;
    this.startedAt = Date.now();
    this.startCommand = this.opts.start();
    if (this.agent.connected) void this.sendStart();
    else {
      traceLiveStart(this.logger, { phase: "session-connect-wait", waitMs: this.opts.connectMs });
      this.agent.once("connected", this.onConnected);
      this.connectTimer = setTimeout(() => this.unreachable(), this.opts.connectMs);
    }
    return this;
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    clearTimeout(this.connectTimer);
    this.agent.off("connected", this.onConnected);
    this.logVideo();
    void this.command(this.opts.stop());
    this.emit("stop");
  }

  /**
   * Report the bandwidth to a T8N00 until the view ends, as a WebRTC receiver does. Without it the recorder sends
   * the first packets of its first keyframe and drops the rest, and the picture waits for the next keyframe.
   */
  private reportBandwidth(): void {
    clearInterval(this.rembTimer);
    if (!this.opts.stationSn.startsWith("T8N00")) return;
    const report = Buffer.from(REMB);
    report.writeUInt32BE(this.call.audio >>> 0, 4);
    const send = () => (this.running && !this.closed ? this.agent.write(report) : clearInterval(this.rembTimer));
    this.rembTimer = setInterval(send, REMB_MS);
    send();
  }

  private async sendStart(): Promise<void> {
    this.reportBandwidth();
    if ((await this.command(this.startCommand!)) || !this.running) return;
    const why = this.refusal === undefined ? "not answered" : `refused (${this.refusal})`;
    this.fail(new Error(`rtc pm live: start ${why}`));
  }

  /**
   * Send one talkback AAC unit as the app's audio track does: RTP payload type 103 under the call's audio SSRC,
   * sealed whole with `gcm`, no trailer, the timestamp stepping by the unit's 16 kHz samples (an ADTS frame 1024, a
   * raw AAC-ELD unit 480).
   */
  sendAudio(unit: Buffer): void {
    const h = Buffer.alloc(12);
    h[0] = 0x80;
    h[1] = TALK_PT | (this.talkSeq === undefined ? 0x80 : 0);
    this.talkSeq = ((this.talkSeq ?? randomInt(0x10000)) + 1) & 0xffff;
    this.talkTs = ((this.talkTs ?? randomInt(2 ** 32)) + (isAdts(unit) ? 1024 : 480)) >>> 0;
    h.writeUInt16BE(this.talkSeq, 2);
    h.writeUInt32BE(this.talkTs, 4);
    h.writeUInt32BE(this.call.audio >>> 0, 8);
    const { key, iv } = this.call;
    this.agent.write(Buffer.concat([h, this.opts.gcm ? mediaSeal(key, iv, unit) : unit]));
  }

  /**
   * Send a command: over `ANKE`, or by its own `send`. `true` on success. An `ANKE` command succeeds on an answer above
   * 0 or once any audio or video packet has arrived, which is wider than the app's check (`setCmd2Rtcp`): that counts
   * an answer above 0 or a first video frame. An `ANKE` answer of 0 or below other than -1 is kept in {@link refusal};
   * a command never answered, or one sent by its own `send` (which keeps no code), leaves it unset.
   */
  async command(c: RtcLiveCommand): Promise<boolean> {
    this.refusal = undefined;
    if (c.send) return c.send();
    this.anke.send(commandFrame(c.cmd, c.body, c.channel, this.seal, c.flag));
    for (let i = 0; i < 10 && !this.closed; i++) {
      const r = this.anke.result(c.cmd);
      if (r > 0 || this.audioSeq !== undefined || this.units.size) return true;
      if (r !== -1) {
        this.refusal = r;
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  }

  private unreachable(): void {
    if (!this.running) return;
    const waitedMs = Date.now() - this.startedAt;
    traceLiveStart(this.logger, { phase: "session-unreachable", waitedMs });
    this.fail(new StationUnreachableError(this.opts.stationSn, waitedMs));
  }

  private fail(err: Error): void {
    if (!this.running) return;
    this.running = false;
    clearTimeout(this.connectTimer);
    this.logger.warn(`[rtc-pm] ${err.message}`);
    this.emit("error", err);
  }

  private onDatagram(p: Buffer): void {
    if (p.length < 12) return;
    const pt = p[1]! & 0x7f;
    if (pt >= 64 && pt < 96) {
      if (p.length % 4 === 0 && p.readUInt32BE(8) === AZWC) this.anke.input(p.subarray(12));
      return;
    }
    if (!this.running) return;
    if (pt === AUDIO_PT) return this.onAudio(p);
    const codec = VIDEO_PT[pt];
    if (!codec) return;
    let units = this.units.get(pt);
    if (!units) {
      const single = this.opts.gcm ? (nal: Buffer) => this.openParameterSet(codec, nal) : undefined;
      units = new RtpDepacketizer(codec, (unit) => this.onUnit(codec, unit), single);
      this.units.set(pt, units);
    }
    units.push(p);
  }

  private openParameterSet(codec: "h264" | "h265", nal: Buffer): Buffer {
    const set =
      codec === "h265"
        ? [32, 33, 34].includes((nal[0]! >> 1) & 0x3f) && nal.length > 16
        : [7, 8].includes(nal[0]! & 0x1f) && nal.length > 18;
    return (set && mediaOpen(this.call.key, this.call.iv, nal, 2)) || nal;
  }

  /**
   * A unit without its live-stream trailer: `undefined` when its last byte is not the start's header channel; the
   * 8 bytes before it go too, as `ms`, when they read as a u64 LE Unix ms timestamp no further than 100 years
   * ahead of the clock.
   */
  private untrail(unit: Buffer): { data: Buffer; ms?: number } | undefined {
    if (unit[unit.length - 1] !== this.startCommand!.channel) return undefined;
    const ahead = BigInt(Math.floor(Date.now() / 1000)) * 1000n + TRAILER_AHEAD;
    const ms = unit.length >= 9 ? unit.readBigUInt64LE(unit.length - 9) : undefined;
    if (ms === undefined || ms > ahead) return { data: unit.subarray(0, unit.length - 1) };
    return { data: unit.subarray(0, unit.length - 9), ms: Number(ms) };
  }

  private onAudio(packet: Buffer): void {
    const payload = rtpPayload(packet);
    const { data, ms: sourceTimestamp } = (payload && this.untrail(payload)) || {};
    const plain = data && (this.opts.gcm ? mediaOpen(this.call.key, this.call.iv, data, 0, true) : data);
    if (payload && this.audioLogged < AUDIO_LOG_PACKETS) this.logAudio(packet, payload, data, plain);
    const seq = packet.readUInt16BE(2);
    const ahead = this.audioSeq === undefined ? 1 : (seq - this.audioSeq) & 0xffff;
    if (!plain || !ahead || ahead >= 0x8000) return;
    this.audioSeq = seq;
    if (isAdts(plain)) this.emit("audio", { codec: "aac-lc", data: plain, sourceTimestamp });
    else this.emit("audio", { codec: "aac-eld", data: plain, config: AAC_ELD_AUDIO_SPECIFIC_CONFIG, sourceTimestamp });
  }

  /**
   * The first audio payloads' shape at debug, no key material, 4 bytes of it; the RTP seq and timestamp tell a
   * resent packet (same seq) from a frame sent again (same timestamp) and the station's rate (timestamp step).
   */
  private logAudio(packet: Buffer, payload: Buffer, data: Buffer | undefined, plain: Buffer | undefined): void {
    this.audioLogged++;
    const tag = !data || !this.opts.gcm ? "off" : mediaOpen(this.call.key, this.call.iv, data, 0) ? "ok" : "failed";
    const trailer = data ? payload.length - data.length : "channel-mismatch";
    this.logger.debug(
      `[rtc-pm] audio #${this.audioLogged} seq=${packet.readUInt16BE(2)} ts=${packet.readUInt32BE(4)} payload=${payload.length} trailer=${trailer} gcm=${tag} head=${plain?.subarray(0, 4).toString("hex") ?? "-"}`,
    );
  }

  /** Once per view, at debug: what became of its video, to tell loss on the path from a unit refused here. */
  private logVideo(): void {
    if (!this.startedAt || this.video.logged) return;
    this.video.logged = true;
    const rtpDropped = [...this.units.values()].reduce((n, u) => n + u.dropped, 0);
    const { units, channel, tag, waitKey } = this.video;
    this.logger.debug(
      `[rtc-pm] video: ${units} units delivered; dropped ${rtpDropped} for an RTP gap, ${channel} for the channel trailer, ${tag} for the key frame tag, ${waitKey} waiting for a key frame`,
    );
  }

  private onUnit(codec: "h264" | "h265", unit: Buffer): void {
    const keyframe = hasIdr(unit, codec);
    if (!keyframe && this.waitKey) return void this.video.waitKey++;
    const trailed = this.untrail(unit);
    if (!trailed) return void ((this.waitKey = true), this.video.channel++);
    let data = trailed.data;
    const idr = keyframe && this.opts.gcm && data.length >= 17 ? idrAt(data, codec) : -1;
    if (idr >= 1) {
      const plain = mediaOpen(this.call.key, this.call.iv, data, idr + 2);
      if (!plain) return void ((this.waitKey = true), this.video.tag++);
      data = plain;
    }
    this.video.units++;
    if (keyframe) this.waitKey = false;
    if (!this.firstUnit) traceLiveStart(this.logger, { phase: "first-video-unit", keyframe });
    if (keyframe && !this.firstKey) traceLiveStart(this.logger, { phase: "first-keyframe" });
    this.firstUnit = true;
    this.firstKey ||= keyframe;
    this.emit("video", { codec, data, keyframe, width: 0, height: 0, sourceTimestamp: trailed.ms });
  }
}
