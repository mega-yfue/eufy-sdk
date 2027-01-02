/**
 * RTC command router: drives a station the vendor app connects natively over the app's own RTC client.
 *
 * One {@link RtcSignalClient} per station, logged in on first use and kept, as the app keeps one client per hub, and
 * one more per camera view being watched with {@link RtcCommandRouterDeps.sessionPerCamera}.
 * Commands ride the PRIV1 call's KCP data channel ({@link priv1}), placed on the first command; a live view places a
 * PM call of its own ({@link pmIce}, {@link RtcPmLiveStream}). Both seal under the station's one
 * {@link RtcCommandCounter}.
 *
 * Commands go as the app's RTC sender frames them ({@link RtcCommandRouter.dispatchCommand}). A command waits for the
 * data channel in 20 ms steps, as the app's `getRtcFileChannelConnectedStatus` wait does, and settles on its reply,
 * which is not an observation of the resulting state. A wait that runs out drops the data channel (before login, the
 * station's client keeps retrying as the app's does); a data channel that closes (its KCP detect or watchdog failing, {@link RtcDataChannel.detect}) is
 * dropped too, and the next command places a fresh PRIV1 call, as the app's request wait re-calls a disconnected file
 * channel, after the app's backoff from the third failure on. A call the server refuses with a 480 is hung up, and once
 * the client is logged in again its command or live view goes on with a new call, inside the time it already had.
 *
 * The station's database: a `1350` with inner `1306` (CMD_DATABASE) answers a table and inner `1308`
 * (CMD_DATABASE_IMAGE) a stored image, each as the station's notify under that command id, matched by its content
 * (`transaction`, `file`) since the notify stream carries other reports between them.
 *
 * One live view per station, as the app plays one: a second camera is refused while the first one's view has consumers.
 * With {@link RtcCommandRouterDeps.sessionPerCamera} each attached camera's view runs on a client of its own instead,
 * filed under {@link mediaKeyOf} as the P2P router files a camera's own connection, with its own login, app id and data
 * channel, closed when the view ends. A station can end a client's running view when that client starts another. Each
 * lens of a camera and its lens page count as views of their own there, so they stream side by side.
 */
import { createECDH, createHash, randomInt } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CommandResultError,
  LiveSnapshotUnavailableError,
  type Command,
  type TalkbackHandle,
  type AacEncoder,
  type MediaProvider,
  type PlayRecordingOptions,
  type LiveStreamHandle,
  type SessionFrame,
  type SharedSourceHints,
  type AbortableCall,
} from "../../core/contracts.js";
import type { Logger } from "../../core/logger.js";
import { FragmentRecording, type FragmentRecordingOptions } from "../p2p/fragment-recording.js";
import {
  GET_PARAMS_BODY,
  isMediaKey,
  mediaKeyOf,
  speakerCodec,
  TALKBACK_CODEC_WAIT_MS,
  type SharedLiveOpts,
} from "../p2p/command-router.js";
import { abortable } from "../abortable.js";
import { P2PDataType, parseDataFrameHeader, readNullTerminatedString } from "../p2p/codec.js";
import { CommandType } from "../p2p/commands.js";
import { decodeFrame } from "../p2p/frame.js";
import type { P2PFrame } from "../p2p/p2p-session.js";
import { captureSnapshotFromShared } from "../p2p/media.js";
import {
  CMD_DATABASE,
  CMD_DATABASE_IMAGE,
  DB_QUERY,
  DB_TABLE_TIMEOUT_MS,
  fullTableQuery,
  STORAGE_INFO_QUERY,
  readRecordDay,
} from "../p2p/database-wire.js";
import { openReadableFromConsumer } from "../p2p/readable-egress.js";
import { SharedLiveSource, attachUnlessAborted, type Consumer } from "../p2p/shared-live-source.js";
import { Talkback } from "../p2p/talkback.js";
import { buildDirectBinaryBody, buildStringBody, renderFrame, setPayloadJson } from "../p2p/write-commands.js";
import { RtcCallType } from "./call.js";
import { cmdGcm, kcpMulti, priv1, type RtcCommandCounter, type RtcDataChannel } from "./data-channel.js";
import { pmIce } from "./ice.js";
import { RtcPmLiveStream, mediaGcm, type RtcLiveCommand } from "./pm-live.js";
import { RtcSignalClient, type RtcSignalOptions, type RtcToken } from "./signal-client.js";

const STATION_CHANNEL = 255;
/** The next event-stream flag, as `rtc_get_stream_flag` moves it on. */
const nextFlag = (flag: number) => (((flag + 5) & 0xff) < 15 ? 10 : flag + 1);

/**
 * The app's event screen command: inner `cmd` 0 opens the recording and 3 stops it. A seek sends `begin_time` in
 * whole seconds in place of the empty `file_path` and `key`. Each command takes a stream flag of its own, in header
 * bytes 12 and 14.
 */
function recordingCommand(cmd: 0 | 3, flag: number, recordId: number, startMs?: number): RtcLiveCommand {
  const from = startMs === undefined ? { file_path: "", key: "" } : { begin_time: Math.floor(startMs / 1000) };
  const data = { cmd, play_speed: 1, play_type: 1, record_id: recordId, ...from };
  return { cmd: 1700, body: Buffer.from(JSON.stringify({ commandType: 6001, data })), channel: flag, flag };
}

/** One bound for login, data channel and media ICE; the app's per-request `time_out` is not pinned. */
const CONNECT_TIMEOUT_MS = 20_000;

/** Where a command goes: the station's RTC inputs, and whether it addresses the station or a device on it. */
export interface RtcRoute {
  stationSn: string;
  /** True for a device attached to the station, which keeps the command's own channel. */
  attached: boolean;
  /** The payload's `account_id`: the target record's stated `admin_user_id`; the logged-in user when absent. */
  adminUserId?: string;
  /** The station record's member account id, which a command stating `stationAccount` carries instead. */
  stationAccountId?: string;
  /** The station record's `p2p_did`, `p2p_license` and first IPv4 `signaling_servers` host, `""` where it states none. */
  did: string;
  lic: string;
  host: string;
  /** Its first host-name `signaling_servers` entry. */
  domain?: string;
  /** The station's `main_sw_version` with its dots removed. */
  version: number;
  /** The station's `webrtc_sdk_version`. */
  sdkVersion?: string;
}

/** A live frame with the `rtc_type` its bundle parser gave it (`rtcSendRoute`, absent 0). */
export type RtcLiveFrame = SessionFrame & { rtcSendRoute?: number };

/** The camera a live view is for, on its station's route. */
export interface RtcLiveRoute extends RtcRoute {
  cameraSn: string;
  /** The camera's `device_channel` on the station. */
  channel: number;
  /**
   * The bundle frames the app's RTC player starts and stops the view with, without which the view is refused, and its
   * talkback with, without which there is no talkback.
   */
  live?: Record<"start" | "stop", RtcLiveFrame> & Partial<Record<"startTB" | "talkStart" | "talkStop", RtcLiveFrame>>;
  /** The camera's lens ids (its param 9240 sensor list, in order) when it has any: its view is the lens page. */
  sensors?: readonly number[];
}

export interface RtcCommandRouterDeps {
  /** The logged-in user's id (the app's `user_uuid`); `undefined` while logged out. */
  userId: () => string | undefined;
  /** This install's stable id, the app's `app_id`. */
  appId: string;
  /**
   * Each client's signalling cache (the app's `sp_webrtc` and `sp_webrtc_servers`), read at start and written on a
   * change: under the station's serial, a camera's own client under its {@link mediaKeyOf}.
   */
  tokens?: { get(key: string): RtcToken | undefined; set(key: string, token: RtcToken): void };
  logger?: Logger;
  onError?: (e: Error) => void;
  /** ffmpeg for the live still (`ffmpeg` on PATH by default). */
  ffmpegPath?: string;
  /** Each station notify off the data channel, read as a P2P frame is: the app hands both to one receiver. */
  onFrame?: (stationSn: string, frame: P2PFrame) => void;
  /** The native layers, replaceable in a spec. */
  layers?: { signal?: (o: RtcSignalOptions) => RtcSignalClient; priv1?: typeof priv1; pmIce?: typeof pmIce };
  /** Camera wall: one live view per camera and lens rather than per station, each on a client of its own. */
  sessionPerCamera?: boolean;
}

interface Station {
  signal: RtcSignalClient;
  ready: Promise<void>;
  counter: RtcCommandCounter;
  /** The event-stream flag, `rtc_get_stream_flag(ctx, 1)` (ctx+61): 0 until first used. */
  flag: number;
  data?: RtcDataChannel;
  /** How many live views are using the data channel. */
  views: number;
  /** Whether a command has used the data channel, which keeps it open after the views end. */
  kept: boolean;
  /** The app's PRIV1 `call_fail_count` and `scall_sleep` end (ms): see {@link RtcCommandRouter.dataChannel}. */
  fails: number;
  sleepUntil: number;
  /** How many logins have landed: a call placed under an earlier one is placed again when it is hung up. */
  logins: number;
  /** The last data channel that closed before it connected, its call placed under a login since lost. */
  refused?: RtcDataChannel;
  /** What the client is filed under: the station's serial, or {@link mediaKeyOf} for a camera's own, closed with its last use. */
  key: string;
  /** How many opens, views and live frames in flight are using the client. */
  holds: number;
}

class StationStreamBusyError extends Error {
  constructor(stationSn: string, servingSn: string, sameCamera: boolean) {
    super(
      sameCamera
        ? `rtc live: ${servingSn} is serving another view, stop it before switching lenses`
        : `rtc live: ${stationSn} is serving ${servingSn}; one camera at a time without sessionPerCamera`,
    );
    this.name = "StationStreamBusyError";
  }
}

/**
 * The app's RTC sender (`cmd_sender_send_command`) frames a native command by its id, over the same ids and groups
 * as its P2P sender: `A` `[u32 channel][u32 value][account_id → 128]` on the device channel, `B` `[u32 value]
 * [account_id → 128]` on 255, `C` that on the device channel, `I` `[u32 channel][u32 value]` on the device channel,
 * `J` `[u32 value][u32 value_sub]` on 255, `E` the JSON text (on the device channel for 1204, 1271 and 1350, else
 * 255), `G` the P2P string body ({@link buildStringBody}) and a fresh P-256 public key on 255. Every other id is
 * framed some other way, sent nowhere, or not implemented (-103).
 */
const NATIVE_GROUPS: Record<string, readonly number[]> = {
  A: [
    1011, 1015, 1017, 1019, 1035, 1045, 1056, 1145, 1146, 1152, 1200, 1207, 1210, 1213, 1214, 1226, 1227, 1229, 1230,
    1233, 1236, 1240, 1241, 1243, 1246, 1272, 1273, 1275, 1400, 1401, 1402, 1403, 1408, 1409, 1410, 1412, 1413, 1506,
    1507, 1607, 1609, 1610, 1611, 1702, 1703, 1704, 1705, 1706, 1707, 1708, 1709,
  ],
  B: [
    1029, 1034, 1036, 1043, 1057, 1203, 1218, 1219, 1220, 1221, 1222, 1223, 1224, 1232, 1234, 1235, 1237, 1238, 1248,
    1253, 1257, 1269, 1800,
  ],
  C: [1249, 1250, 1251, 1252, 9258],
  E: [1060, 1204, 1254, 1255, 1256, 1258, 1259, 1260, 1261, 1262, 1264, 1271, 1350, 1404],
  G: [1025, 1132, 1215, 1216, 1217, 1414],
  I: [1013, 1202, 1205, 1206],
  J: [1026, 1164, 1201],
};
const nativeGroup = (id: number) => Object.keys(NATIVE_GROUPS).find((g) => NATIVE_GROUPS[g]!.includes(id));
const JSON_ON_DEVICE_CHANNEL = [1204, 1271, 1350];

/** `x` as JSON, a `"$userId"` a bundle's parser put in it the account id, as the P2P sender fills it. */
const withUser = (x: unknown, accountId: string) => JSON.stringify(x, (_, v) => (v === "$userId" ? accountId : v));

/** A reply's code as the app's `ack_processor_process_response` reads it: its first int32, 0 for an empty body. */
const replyCode = (reply: Buffer) => (reply.length >= 4 ? reply.readInt32LE(0) : 0);

const u32s = (...v: number[]) => Buffer.from(new Uint32Array(v.map((x) => x >>> 0)).buffer);

/**
 * The app's `rtc_crypto_get_ecc_crypto`: a fresh P-256 key pair per command (`GenerateKeyForECC`, micro-ecc), its
 * 64-byte public key (X ‖ Y) as 128 upper-case hex characters. The private half, which the app keeps on the
 * device context, is dropped: nothing the SDK sends reads it back.
 */
const eccPublicHex = () =>
  Buffer.from(createECDH("prime256v1").generateKeys().subarray(1).toString("hex").toUpperCase());

export class RtcCommandRouter {
  private readonly stations = new Map<string, Station>();
  private readonly lives = new Map<
    string,
    { cameraSn: string; view?: number; source: SharedLiveSource; stream?: RtcPmLiveStream }
  >();
  private readonly talking = new Set<string>();
  /** The app's `RtcLivePlayerBridge.msgIdMap`: the last live `msg_id` per station, process-wide. */
  private readonly msgIds = new Map<string, number>();
  private lastTransaction = 0;

  constructor(private readonly deps: RtcCommandRouterDeps) {}

  /**
   * Send a command as the app's RTC sender frames it: `set-payload` as `1350` ({@link setPayloadJson}), `set-json` as
   * `1700` `{commandType, data}`, both on 255 for the station and the device's channel for an attached one; the native
   * kinds by their id's group in {@link NATIVE_GROUPS}. Refused: a kind or id the app's RTC sender does not frame, a
   * lock-sealed payload, a payload with a header counter. Answers `true` on the station's reply, as the app's RTC
   * bridge waits for it (`ack_reader_get_ack`): its first int32 is the code, and a non-zero one rejects with a
   * {@link CommandResultError}, as does no reply within the data channel's wait.
   */
  async dispatchCommand(route: RtcRoute, cmd: Command): Promise<boolean> {
    const { id, body, channel } = this.frame(route, cmd);
    this.station(route).kept = true;
    const data = await this.dataChannel(route);
    const code = replyCode(await data.command(id, body, channel));
    if (code !== 0) throw new CommandResultError(route.stationSn, id, code, 20_000);
    return true;
  }

  private frame(route: RtcRoute, cmd: Command): { id: number; body: string | Buffer; channel: number } {
    const own = (channel: number) => (route.attached ? channel : STATION_CHANNEL);
    switch (cmd.kind) {
      case "set-json":
        return {
          id: 1700,
          body: withUser({ commandType: cmd.param, data: cmd.data }, this.accountId(route)),
          channel: own(cmd.channel),
        };
      case "set-payload": {
        if (cmd.lock || cmd.counter) break;
        const { channel, mValue3, unzip } = cmd;
        const body = setPayloadJson(cmd.cmd, cmd.payload, {
          accountId: this.accountId(route, cmd.stationAccount),
          channel,
          mValue3,
          unzip,
        });
        return { id: 1350, body, channel: own(channel) };
      }
      case "set-json-raw": {
        if (nativeGroup(cmd.cmd) !== "E") break;
        const accountId = this.accountId(route, cmd.stationAccount);
        const body = withUser(cmd.cmd === 1255 ? { ...cmd.data, account_id: accountId } : cmd.data, accountId);
        return { id: cmd.cmd, body, channel: JSON_ON_DEVICE_CHANNEL.includes(cmd.cmd) ? cmd.channel : STATION_CHANNEL };
      }
      case "p2p-string": {
        if (nativeGroup(cmd.cmd) !== "G") break;
        const body = Buffer.concat([
          buildStringBody(cmd.channel, cmd.value, this.accountId(route, cmd.stationAccount), cmd.int),
          eccPublicHex(),
        ]);
        return { id: cmd.cmd, body, channel: STATION_CHANNEL };
      }
      case "p2p-int-string": {
        const { cmd: id, form, value, channel } = cmd;
        if (form && nativeGroup(id) === "J") return { id, body: u32s(cmd.valueSub, value), channel: STATION_CHANNEL };
        if (!form && nativeGroup(id) === "I") return { id, body: u32s(channel, value), channel };
        break;
      }
      case "set-param":
      case "p2p-station-scalar": {
        const { value, channel, stationAccount } = cmd;
        const id = cmd.kind === "set-param" ? cmd.param : cmd.cmd;
        const account = this.accountId(route, stationAccount);
        const group = nativeGroup(id);
        if (group === "I") return { id, body: u32s(channel, value), channel };
        if (cmd.kind === "set-param" && cmd.form) break;
        if (group === "A") return { id, body: buildDirectBinaryBody(value, account, channel), channel };
        if (group === "B" || group === "C")
          return {
            id,
            body: buildDirectBinaryBody(value, account),
            channel: group === "B" ? STATION_CHANNEL : channel,
          };
      }
    }
    const id = "cmd" in cmd ? cmd.cmd : "param" in cmd ? cmd.param : "";
    throw new Error(`rtc: ${cmd.kind} ${id} is not framed by the app's RTC sender`);
  }

  /**
   * Query one on-station table and answer its rows: inner `{cmd: 1306, payload: {cmd: 10000, table, payload,
   * transaction}}`, answered by the notify echoing `transaction`. Rejects with the station's `msg` on a non-zero
   * `mIntRet`, when `signal` aborts, and when `timeoutMs` (default {@link DB_TABLE_TIMEOUT_MS}) passes.
   */
  readTable(
    route: RtcRoute,
    table: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown[]> {
    return this.readDatabase(route, table, DB_QUERY.FULL_TABLE, fullTableQuery(), opts);
  }

  /** One station-local day of recording rows over the data channel, one timeout per page. */
  readRecordDay(
    route: RtcRoute,
    day: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown[]> {
    return readRecordDay(day, (table, cmd, query) => this.readDatabase(route, table, cmd, query, opts));
  }

  /** A table or one page, matched by the station's echoed transaction. */
  private readDatabase(
    route: RtcRoute,
    table: string,
    cmd: number,
    query: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown[]> {
    this.lastTransaction = Math.max(Date.now(), this.lastTransaction + 1);
    const transaction = String(this.lastTransaction);
    const payload = { cmd, table, payload: query, transaction };
    return this.readJson(route, CMD_DATABASE, payload, opts, (body) => {
      if (String(body.transaction) !== transaction) return undefined;
      if (typeof body.mIntRet === "number" && body.mIntRet !== 0)
        throw new Error(`rtc: ${route.stationSn} refused ${table}: ${body.msg ?? body.mIntRet} (${body.mIntRet})`);
      if (body.data === "") return [];
      return Array.isArray(body.data) ? body.data : undefined;
    });
  }

  /**
   * A station's storage report. The 1351 notify echoes the storage command and inner query, with no
   * transaction id.
   */
  async readStorageInfo(route: RtcRoute, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    opts.signal?.throwIfAborted();
    const cmd = CommandType.CMD_STORAGE_INFO_HB3;
    const payload = { cmd: STORAGE_INFO_QUERY, version: 0, mChannel: STATION_CHANNEL };
    return this.read(
      route,
      [CommandType.CMD_NOTIFY_PAYLOAD],
      () => this.dispatchCommand(route, { kind: "set-payload", cmd, payload, channel: STATION_CHANNEL }),
      opts,
      (raw, head) => {
        const { json } = decodeFrame(route.stationSn, parseDataFrameHeader(head), raw, raw, P2PDataType.DATA);
        const report = json?.payload as { cmd?: unknown; mIntRet?: unknown } | undefined;
        if (json?.cmd !== cmd || report?.cmd !== STORAGE_INFO_QUERY) return undefined;
        if (report.mIntRet !== 0) throw new Error("rtc: station refused the storage report");
        return report;
      },
    );
  }

  /**
   * Play the recording `recordId` names on a PM call of its own, from its start or `startMs`. The stream stops when
   * `signal` aborts, when the station logs in again and when its data channel closes.
   */
  async playRecording(route: RtcRoute, { recordId, startMs, signal }: PlayRecordingOptions): Promise<LiveStreamHandle> {
    signal?.throwIfAborted();
    if (![recordId, startMs ?? 1].every((n) => Number.isSafeInteger(n) && n > 0))
      throw new RangeError("Invalid recording request");
    const st = this.station(route);
    const data = await this.dataChannel(route, signal);
    signal?.throwIfAborted();
    const flag = () => (st.flag = nextFlag(st.flag));
    const stream = this.pmCall(
      route,
      st,
      () => recordingCommand(0, flag(), recordId, startMs),
      () => recordingCommand(3, flag(), recordId),
      true,
    );
    const stop = () => stream.stop();
    const release = () => {
      signal?.removeEventListener("abort", stop);
      st.signal.off("login", stop);
      data.off("close", stop);
    };
    stream.once("stop", release).once("error", release);
    signal?.addEventListener("abort", stop, { once: true });
    st.signal.once("login", stop);
    data.once("close", stop);
    return stream.start();
  }

  /** Fetch one stored image by its on-station path: inner `{cmd: 1308, payload: [{file}]}`, answered `{file, content}`. */
  readImage(
    route: RtcRoute,
    filePath: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Buffer> {
    return this.readJson(route, CMD_DATABASE_IMAGE, [{ file: filePath }], opts, (body) =>
      body.file === filePath && typeof body.content === "string" ? Buffer.from(body.content, "base64") : undefined,
    );
  }

  /**
   * Read a camera's live RTSP URL as the app's URL read goes over RTC: one publish switch `1145` value 1 on the
   * camera's channel, answered on the data channel, settled by the station's notify on that channel under `1145` or
   * `1146` (`isNotifyMatches`) carrying the `rtsp://` text; a refusal ends it. Bounded by `timeoutMs` (30 s).
   */
  readRtspUrl(
    route: RtcRoute,
    channel: number,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const nas = [CommandType.CMD_NAS_SWITCH, CommandType.CMD_NAS_TEST];
    const send = () => this.dispatchCommand(route, { kind: "set-param", param: nas[0]!, value: 1, channel });
    return this.read(route, nas, send, { timeoutMs: 30_000, ...opts }, (body, head) => {
      const url = body.toString("latin1").split("\0")[0]!;
      return head[12] === channel && url.startsWith("rtsp://") ? url : undefined;
    });
  }

  /**
   * Send a `1350` carrying `subCmd` for the device on `channel` and answer the `payload` of the `1351` notify whose
   * JSON `cmd` echoes it, on that channel for an attached device. The account id is the station's member one, as a
   * legacy request carries. A refusal ends it. Bounded by `timeoutMs` (15 s).
   */
  query(
    route: RtcRoute,
    channel: number,
    subCmd: number,
    opts: { timeoutMs?: number; payload?: Record<string, unknown> } = {},
  ): Promise<Record<string, unknown>> {
    const { payload = {}, timeoutMs } = opts;
    const cmd: Command = { kind: "set-payload", cmd: subCmd, payload, channel, stationAccount: true };
    return this.ask(route, channel, subCmd, cmd, timeoutMs);
  }

  /** {@link query} for a request the app sends as a `1700` `{commandType: param, data}`, answered by the same notify. */
  controlQuery(
    route: RtcRoute,
    channel: number,
    param: number,
    data: Record<string, unknown>,
    opts: { timeoutMs?: number; match?: (payload: Record<string, unknown>) => boolean } = {},
  ): Promise<Record<string, unknown>> {
    return this.ask(route, channel, param, { kind: "set-json", param, data, channel }, opts.timeoutMs, opts.match);
  }

  /** Send `cmd` and answer the `payload` of the `1351` notify whose JSON `cmd` is `subCmd` ({@link query}). */
  private ask(
    route: RtcRoute,
    channel: number,
    subCmd: number,
    cmd: Command,
    timeoutMs = 15_000,
    match: (payload: Record<string, unknown>) => boolean = () => true,
  ): Promise<Record<string, unknown>> {
    const send = () => this.dispatchCommand(route, cmd);
    return this.read(route, [CommandType.CMD_NOTIFY_PAYLOAD], send, { timeoutMs }, (body, head) => {
      const frame = decodeFrame(route.stationSn, parseDataFrameHeader(head), body, body, P2PDataType.DATA);
      if (route.attached && frame.channel !== channel) return undefined;
      const answer = frame.json?.cmd === subCmd ? frame.json.payload : undefined;
      return answer && typeof answer === "object" && match(answer as Record<string, unknown>)
        ? (answer as Record<string, unknown>)
        : undefined;
    });
  }

  /**
   * The app's params read (`getParams`) over RTC: 1103 with {@link GET_PARAMS_BODY} `[u32 mValue][u32 mValueSub]` on
   * `channel`, as the app's RTC sender frames 1103 in a case of its own. The station's camera-info notify answers it
   * ({@link RtcCommandRouterDeps.onFrame}); the reply only carries a code.
   */
  async getParams(route: RtcRoute, channel: number): Promise<void> {
    this.station(route).kept = true;
    const data = await this.dataChannel(route);
    await data.command(CommandType.CMD_CAMERA_INFO, GET_PARAMS_BODY, channel);
  }

  /**
   * Bring the station's data channel up now, so a command fires without a cold connect. The station stays connected
   * until {@link close}, so the disposer has nothing to release.
   */
  keepWarm(route: RtcRoute): () => void {
    this.station(route).kept = true;
    this.dataChannel(route).catch((e: unknown) => this.deps.onError?.(e instanceof Error ? e : new Error(String(e))));
    return () => undefined;
  }

  /** Live view, a readable feed, fragmented recording and a live still of a camera over a PM call. A bounded clip has no wire here. */
  mediaProviderFor(route: RtcLiveRoute): MediaProvider {
    const keyOf = (view?: number) =>
      this.deps.sessionPerCamera && route.attached ? mediaKeyOf(route.stationSn, route.channel, view) : route.stationSn;
    return {
      live: (opts) =>
        this.withLiveSource(route, keyOf(opts?.view), opts ?? {}, (source) =>
          attachUnlessAborted(source, opts?.signal),
        ),
      openReadable: (opts) =>
        this.withLiveSource(route, keyOf(opts?.view), opts ?? {}, (source) =>
          openReadableFromConsumer(attachUnlessAborted(source, opts?.signal), opts),
        ),
      snapshotLive: (opts) =>
        this.withLiveSource(route, keyOf(opts?.view), opts ?? {}, (source) =>
          captureSnapshotFromShared(source, { ...opts, logger: this.deps.logger, ffmpegPath: this.deps.ffmpegPath }),
        ).catch((e: unknown) => {
          if (!(e instanceof StationStreamBusyError)) throw e;
          throw new LiveSnapshotUnavailableError("source-failed", e.message, { cause: e });
        }),
      recordFragments: (opts) => this.recordFragments(route, keyOf(opts?.view), opts ?? {}),
      record: async () => {
        throw new Error(`record is not available for ${route.cameraSn} over RTC`);
      },
      ...(route.live?.talkStart && {
        talkback: (opts) =>
          this.openTalkback(
            route,
            opts?.view === undefined ? (this.joinableKey(route) ?? keyOf()) : keyOf(opts.view),
            opts ?? {},
          ),
      }),
    };
  }

  /**
   * The key of the camera's own client a talkback without a view joins: the last one opened whose view has readers,
   * else the last one opened, which may still be logging in.
   */
  private joinableKey(route: RtcLiveRoute): string | undefined {
    const camera = mediaKeyOf(route.stationSn, route.channel);
    const own = [...this.stations.keys()].filter((key) => key === camera || key.startsWith(`${camera}:`));
    return own.findLast((key) => this.lives.get(key)?.source.consumerCount) ?? own.at(-1);
  }

  /** A fragmented recording off the live view, whose client stays held until the recording has attached. */
  private recordFragments(
    route: RtcLiveRoute,
    key: string,
    opts: FragmentRecordingOptions & SharedSourceHints,
  ): FragmentRecording {
    const recording: FragmentRecording = new FragmentRecording(
      new Promise((resolve, reject) => {
        this.withLiveSource(route, key, opts, async (source) => {
          resolve(source);
          await recording.ready;
        }).catch(reject);
      }),
      opts,
    );
    return recording;
  }

  /**
   * Talk to a camera as the app's RTC player does, inside its live view: once the view shows video, `start_intercom`
   * goes out, and once it succeeds (its `ANKE` answer, or its answer on the data channel) one AAC unit per write
   * follows on the view's PM call ({@link RtcPmLiveStream.sendAudio}), paced by {@link Talkback}; audio before
   * that is dropped, as the app's mic track stays off. A failed start is reported as `error` and leaves the talkback
   * open and silent, as the app's player sits in its Failed state: `stop_intercom` goes out only when it is stopped or
   * its view ends, as the app's `stopTalk` / `release` send it from any state but Idle. The view is held while talking
   * and ends the talkback with it. One talkback per station: its PM call carries one audio track.
   */
  private async openTalkback(
    route: RtcLiveRoute,
    key: string,
    opts: SharedSourceHints & { encoder?: AacEncoder },
  ): Promise<TalkbackHandle> {
    const sn = route.stationSn;
    if (this.talking.has(sn)) throw new Error(`talkback: ${sn} is already talking; stop it before starting another`);
    const { talkStart, talkStop } = route.live!;
    const pm = () => this.lives.get(key)?.stream;
    let consumer: Consumer | undefined;
    let speaking = false;
    const talk: Talkback = new Talkback(
      {
        sendFrame: (frame) => {
          const st = this.stations.get(key);
          const sent = st && pm()?.command(this.liveCommand(route, st, frame, 0));
          if (frame !== talkStart) return;
          void (sent ?? Promise.resolve(false)).then((ok) => {
            if (ok) return void (speaking = true);
            const e = new Error(`talkback: ${route.cameraSn} did not take start_intercom`);
            if (talk.listenerCount("error")) talk.emit("error", e);
            else this.deps.logger?.warn(e.message);
          });
        },
        sendAudioFrame: (_channel, packet) => speaking && pm()?.sendAudio(packet),
      },
      {
        channel: route.channel,
        start: talkStart!,
        stop: talkStop!,
        encoder: opts.encoder,
        releaseMedia: () => consumer?.stop(),
        logger: this.deps.logger,
      },
    );
    this.talking.add(sn);
    talk.on("stop", () => this.talking.delete(sn));
    try {
      consumer = await this.withLiveSource(route, key, opts, (source) => source.attach(), "talkback");
      // The app's encoder follows the format its decoder last detected, AAC-LC until then; its ELD unit is 480 samples.
      const codec = speakerCodec(consumer, talk, TALKBACK_CODEC_WAIT_MS);
      await new Promise<void>((resolve, reject) => {
        const settle = (e?: Error) => {
          consumer!.off("video", onVideo).off("error", settle).off("stop", onStop);
          if (e) reject(e);
          else resolve();
        };
        const onVideo = () => settle();
        const onStop = () => settle(new Error(`talkback: ${route.cameraSn}'s live view stopped`));
        consumer!.on("video", onVideo).on("error", settle).on("stop", onStop);
      });
      consumer.on("stop", () => void talk.stop());
      consumer.on(
        "error",
        (e) => void (talk.listenerCount("error") ? talk.emit("error", e) : this.deps.logger?.warn(e.message)),
      );
      consumer.on("budget", (notice) => talk.emit("budget", notice));
      const speaks = await codec;
      if (!this.talking.has(sn)) throw new Error(`talkback: ${route.cameraSn}'s live view stopped`);
      return talk.start(speaks, speaks === "aac-eld" ? 30 : undefined);
    } catch (e) {
      this.talking.delete(sn);
      consumer?.stop();
      throw e;
    }
  }

  /** Tear every station down (logout / shutdown), each live source first so its stop still goes out. */
  close(): void {
    for (const live of this.lives.values()) live.source.dispose();
    this.lives.clear();
    for (const key of [...this.stations.keys()]) this.drop(key);
  }

  private accountId(route: RtcRoute, station?: true): string {
    const id = (station ? route.stationAccountId : route.adminUserId) ?? this.deps.userId();
    if (id === undefined) throw new Error(`rtc: not logged in, cannot drive ${route.stationSn}`);
    return id;
  }

  /**
   * The client filed under `key`, the station's own by default, created and started on first use; a route missing its
   * did, license or host throws. A camera's own client calls under an app id of its own: a station can end the
   * running view of a client that shares one with the next.
   */
  private station(route: RtcRoute, key = route.stationSn): Station {
    const sn = route.stationSn;
    const known = this.stations.get(key);
    if (known) return known;
    const userId = this.deps.userId();
    if (!userId) throw new Error(`rtc: not logged in, cannot reach ${sn}`);
    const { did, lic, host } = route;
    if (!did || !lic || !host)
      throw new Error(`rtc: ${sn}'s record states no p2p_did, p2p_license or IPv4 signalling host`);
    const signal = (this.deps.layers?.signal ?? ((o) => new RtcSignalClient(o)))({
      sn,
      did,
      lic,
      host,
      domain: route.domain,
      userId,
      appId:
        key === sn ? this.deps.appId : createHash("md5").update(`${this.deps.appId}:${key}`).digest("hex").slice(0, 16),
      token: this.deps.tokens?.get(key),
      logger: this.deps.logger,
    });
    signal.on("token", (t) => this.deps.tokens?.set(key, t));
    const ready = new Promise<void>((resolve, reject) => {
      signal.on("login", () => {
        st.logins++;
        resolve();
      });
      signal.start().catch((e: unknown) => {
        if (this.stations.get(key) === st) this.stations.delete(key);
        reject(e instanceof Error ? e : new Error(String(e)));
      });
    });
    ready.catch(() => undefined);
    const st: Station = {
      signal,
      ready,
      counter: { word: 0x01020304 },
      flag: 0,
      views: 0,
      kept: false,
      fails: 0,
      sleepUntil: 0,
      logins: 0,
      key,
      holds: 0,
    };
    this.stations.set(key, st);
    return st;
  }

  /** Whether the login numbered `login` ({@link Station.logins}) has been lost. */
  private lost(st: Station, login: number): boolean {
    return !st.signal.loggedIn || st.logins !== login;
  }

  /**
   * Wait for the station's login, or its next one after a 480, until `deadline`: a failed start rejects with its own
   * error, a deadline that runs out names the last answer the signalling heard.
   */
  private async loggedIn(sn: string, st: Station, deadline: AbortSignal, signal?: AbortSignal): Promise<void> {
    try {
      await abortable(st.ready, deadline);
      if (!st.signal.loggedIn) await once(st.signal, "login", { signal: deadline });
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      if (!deadline.aborted) throw e;
      throw new Error(
        `rtc: ${sn} signalling did not log in within ${CONNECT_TIMEOUT_MS} ms (last answer: ${st.signal.heard})`,
        { cause: e },
      );
    }
  }

  /**
   * The station's connected data channel, its PRIV1 call placed once the signalling is logged in. A channel that
   * closes counts a failure, which the station's answer to a PRIV1 call clears; from the third failure on, the next
   * call waits as the app's `scall_sleep` does: 20 s, then 50 s, then 100 s, each plus 0 to 9 s.
   */
  private async dataChannel(
    route: RtcRoute,
    signal?: AbortSignal,
    key = route.stationSn,
    deadline = AbortSignal.any([AbortSignal.timeout(CONNECT_TIMEOUT_MS), ...(signal ? [signal] : [])]),
  ): Promise<RtcDataChannel> {
    const sn = route.stationSn;
    const st = this.station(route, key);
    await this.loggedIn(sn, st, deadline, signal);
    let data: RtcDataChannel;
    try {
      const flag = kcpMulti(sn, route.sdkVersion) ? 1 : 0;
      if (!st.data) await sleep(Math.max(0, st.sleepUntil - Date.now()), undefined, { signal: deadline });
      data = st.data!;
      if (!data) {
        const login = st.logins;
        const placed =
          (data =
          st.data =
            (this.deps.layers?.priv1 ?? priv1)(st.signal, {
              sn,
              version: route.version,
              flag,
              counter: st.counter,
              answered: () => (st.fails = 0),
            }));
        placed.on("notify", (_cmd, body, head) => {
          if (this.reporter(sn) === placed)
            this.deps.onFrame?.(sn, decodeFrame(sn, parseDataFrameHeader(head), body, body, P2PDataType.DATA));
        });
        placed.once("close", () => {
          const refused = !placed.connected && this.lost(st, login);
          if (refused) st.refused = placed;
          if (st.data === placed) {
            st.data = undefined;
            st.kept &&= refused;
          }
          const n = st.fails++;
          if (n >= 2) st.sleepUntil = Date.now() + 1000 * (randomInt(10) + (n === 2 ? 20 : n === 3 ? 50 : 100));
        });
      }
      while (!data.connected && st.refused !== data) await sleep(20, undefined, { signal: deadline });
      if (data.connected) return data;
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      if (st.data) {
        st.data.close();
        st.data = undefined;
      }
      throw new Error(`rtc: ${sn} data channel did not connect within ${CONNECT_TIMEOUT_MS} ms`, { cause: e });
    }
    return this.dataChannel(route, signal, key, deadline);
  }

  /**
   * Keep the station's data channel open during a live view. Without that channel's heartbeat, a battery station
   * silently drops the PM call after about 24 s. If the channel closes during the view, it is opened again. If it
   * doesn't connect, the view carries on without it. The returned function closes the channel when the last view ends,
   * so a battery station can sleep, unless a command has used it.
   */
  private holdDataChannel(route: RtcRoute, st: Station): () => void {
    const held = new AbortController();
    st.views++;
    const open = (): void =>
      void this.dataChannel(route, held.signal, st.key).then(
        (data) => data.once("close", () => held.signal.aborted || open()),
        (e: unknown) => {
          if (!held.signal.aborted) this.deps.logger?.warn(`[rtc] live view without a data channel: ${String(e)}`);
        },
      );
    open();
    return () => {
      if (held.signal.aborted) return;
      held.abort();
      if (--st.views || st.kept) return;
      st.data?.close();
      st.data = undefined;
    };
  }

  /** Send a `1350` with inner `cmd` on the station channel and answer the first JSON notify of `cmd` that `pick` claims. */
  private async readJson<T>(
    route: RtcRoute,
    cmd: number,
    payload: unknown,
    opts: { timeoutMs?: number; signal?: AbortSignal },
    pick: (body: Record<string, unknown>) => T | undefined,
  ): Promise<T> {
    const json = setPayloadJson(cmd, payload, { accountId: this.accountId(route), channel: STATION_CHANNEL });
    const send = (data: RtcDataChannel) => data.command(1350, json, STATION_CHANNEL).catch(() => undefined);
    return this.read(route, [cmd], send, opts, (body) => {
      try {
        return pick(JSON.parse(readNullTerminatedString(body)) as Record<string, unknown>);
      } catch (e) {
        if (e instanceof SyntaxError) return undefined;
        throw e;
      }
    });
  }

  /** Arm a wait on the station's notifies under `cmds`, then `send`; answer the first one `pick` claims. */
  private async read<T>(
    route: RtcRoute,
    cmds: readonly number[],
    send: (data: RtcDataChannel) => Promise<unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal },
    pick: (body: Buffer, head: Buffer) => T | undefined,
  ): Promise<T> {
    const cmd = cmds[0];
    const timeoutMs = opts.timeoutMs ?? DB_TABLE_TIMEOUT_MS;
    this.station(route).kept = true;
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(opts.signal ? [opts.signal] : [])]);
    const data = await this.dataChannel(route, opts.signal);
    return new Promise<T>((resolve, reject) => {
      const settle = (fn: () => void) => {
        data.off("notify", onNotify).off("close", onClose);
        signal.removeEventListener("abort", onAbort);
        fn();
      };
      const onNotify = (id: number, body: Buffer, head: Buffer) => {
        if (!cmds.includes(id)) return;
        try {
          const value = pick(body, head);
          if (value !== undefined) settle(() => resolve(value));
        } catch (e) {
          settle(() => reject(e));
        }
      };
      const onClose = () =>
        settle(() => reject(new Error(`rtc: ${route.stationSn} data channel closed before cmd ${cmd} answered`)));
      const onAbort = () =>
        settle(() =>
          reject(
            opts.signal?.aborted
              ? opts.signal.reason
              : new Error(`rtc: ${route.stationSn} cmd ${cmd} not answered within ${timeoutMs} ms`),
          ),
        );
      data.on("notify", onNotify).once("close", onClose);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) return onAbort();
      send(data).catch((e: unknown) => settle(() => reject(e)));
    });
  }

  /**
   * Hand `use` the station's live source for this camera in the same turn it is created or reused, so a consumer it
   * attaches is counted before another caller looks. A watched source for a different camera or view refuses this
   * one. A lingering source with no readers gives up its slot. A lens outside the camera's list is refused.
   * Talkback without a lens joins whichever view of the same camera holds the audio track.
   */
  private async withLiveSource<T>(
    route: RtcLiveRoute,
    key: string,
    opts: SharedSourceHints & AbortableCall & Pick<SharedLiveOpts, "batteryBudgetMs" | "budgetGraceMs">,
    use: (source: SharedLiveSource) => T,
    purpose: "video" | "talkback" = "video",
  ): Promise<Awaited<T>> {
    opts.signal?.throwIfAborted();
    const live = route.live;
    if (!live) throw new Error(`rtc live: no RTC start frame for ${route.cameraSn} in the bundle data`);
    const { view } = opts;
    if (view !== undefined && !route.sensors?.includes(view))
      throw new Error(`rtc live: ${route.cameraSn} lists no lens ${view}`);
    const selection = purpose === "talkback" && view === undefined ? "any" : view;
    const sn = route.stationSn;
    this.conflictingSource(route, key, selection);
    const st = this.station(route, key);
    const release = this.hold(st);
    try {
      await this.loggedIn(
        sn,
        st,
        AbortSignal.any([AbortSignal.timeout(CONNECT_TIMEOUT_MS), ...(opts.signal ? [opts.signal] : [])]),
        opts.signal,
      );
      const idle = this.conflictingSource(route, key, selection);
      if (idle) {
        this.lives.delete(key);
        idle.dispose();
      }
      let entry = this.lives.get(key);
      if (!entry) {
        const source: SharedLiveSource = new SharedLiveSource({
          makeStream: () =>
            (entry!.stream = this.pmStream(route, this.station(route, key), live, opts.entryType ?? 0, view)),
          label: `${sn}#${route.channel}`,
          logger: this.deps.logger,
          powered: opts.powered,
          batteryBudgetMs: opts.batteryBudgetMs,
          budgetGraceMs: opts.budgetGraceMs,
          preBufferSeconds: opts.preBufferSeconds,
          onStopped: () => {
            if (this.lives.get(key)?.source === source) this.lives.delete(key);
          },
        });
        entry = { cameraSn: route.cameraSn, view, source };
        this.lives.set(key, entry);
      }
      return await use(entry.source);
    } finally {
      release();
    }
  }

  /** Return the incompatible source to retire after login, or refuse while it has readers. */
  private conflictingSource(route: RtcLiveRoute, key: string, view?: number | "any"): SharedLiveSource | undefined {
    const current = this.lives.get(key);
    if (!current) return undefined;
    const sameCamera = current.cameraSn === route.cameraSn;
    if (sameCamera && (view === "any" || current.view === view)) return undefined;
    if (current.source.consumerCount > 0)
      throw new StationStreamBusyError(route.stationSn, current.cameraSn, sameCamera);
    return current.source;
  }

  /**
   * One live view on its own {@link pmCall}. A camera with lenses opens its lens page (`startTB`), or with a `view`
   * the single-camera page on that lens.
   */
  private pmStream(
    route: RtcLiveRoute,
    st: Station,
    live: NonNullable<RtcLiveRoute["live"]>,
    entryType: number,
    view?: number,
  ): RtcPmLiveStream {
    const start = (view === undefined && route.sensors && live.startTB) || live.start;
    return this.pmCall(
      route,
      st,
      () => this.liveCommand(route, st, start, entryType, view),
      () => this.liveCommand(route, st, live.stop, entryType, view),
    );
  }

  /**
   * A stream on a fresh PM call, with the data channel kept open for it ({@link holdDataChannel}). When the stream
   * stops or fails, its ICE closes, the call hangs up and the data channel is released. The station's answer
   * sets the remote description ({@link pmIce} `ownSdp`) except on a T8223 at 3319 or below and a T8224 below 3420,
   * whose INFO `sdp` does, as `WebrtcApp_Event_RtcTrying` gates it. The ICE closes a tick after the end: a socket
   * closed in the tick of its last send drops that datagram, the stream's stop.
   */
  private pmCall(
    route: RtcRoute,
    st: Station,
    start: () => RtcLiveCommand,
    stop: () => RtcLiveCommand,
    playback = false,
  ): RtcPmLiveStream {
    const sn = route.stationSn;
    const ownSdp = !/^T822[34]/.test(sn) || route.version > (sn.startsWith("T8223") ? 3319 : 3419);
    let login = 0;
    const place = () => {
      login = st.logins;
      const call = st.signal.call(RtcCallType.PM);
      return { call, agent: (this.deps.layers?.pmIce ?? pmIce)(st.signal, call, ownSdp, this.deps.logger) };
    };
    let placed = place();
    const ended = new AbortController();
    const stream = new RtcPmLiveStream(placed.agent, {
      call: placed.call,
      stationSn: sn,
      connectMs: CONNECT_TIMEOUT_MS,
      gcm: mediaGcm(route.stationSn, route.version),
      cmdGcm: cmdGcm(route.stationSn, route.version),
      start,
      stop,
      playback,
      counter: st.counter,
      redial: () =>
        this.lost(st, login)
          ? this.loggedIn(sn, st, ended.signal, ended.signal).then(() => {
              ended.signal.throwIfAborted();
              return (placed = place());
            })
          : undefined,
      logger: this.deps.logger,
    });
    const closeData = this.holdDataChannel(route, st);
    const release = this.hold(st);
    const end = () => {
      ended.abort();
      process.nextTick(() => placed.agent.close());
      st.signal.hangup(placed.call.uuid);
      closeData();
      release();
    };
    return stream.once("stop", end).once("error", end);
  }

  /**
   * A live frame as the app's RTC sender frames it ({@link renderFrame}), its page the one
   * `LiveParamHelper.getLiveParams` builds: `$chnList` one `{cameraType: 0, chn, index, sensor}` per lens (index 0 for lens 0, else 1) on the lens page,
   * else the single-camera page's one `{cameraType: lens, chn, index: 0, sensor: lens}`, and `$cameraType` that lens: the
   * `view` as `MediaLiveStreamVideoView.startPlay` puts it, else 0 (camera id `CameraFixed`); `$msgId` the next
   * `getNextMsgId` of the player device's parent (1 to 255, then 1 again): the station, or the camera itself on a lens
   * page (a sensor device's parent), `$entryType` the view's. Header byte 14 is the
   * station's event-stream flag for a `1700` of inner `1000`, moved on per use ({@link nextFlag}), else 0.
   *
   * It goes over `ANKE` or the data channel as the app's RTC sender (`cmd_sender_send_command`) routes it on the
   * station's context, `rtc_type` the frame's `rtcSendRoute` (absent 0): a `1350` when it is 1, or with inner 1003 or
   * 1004 on an `is_specific_device_model` station; a `1700` of inner 1000 to 1002 when it is 1 or the station is
   * `is_livecmd_support_media_rtcp` (a T8223, T8224 or T8030 above its {@link cmdGcm} floor); a `1004` when it is 1 or
   * the station is `is_rtcp_solo` (a T8223/T8224 by its key mode, the same floor); anything else over the data channel.
   */
  private liveCommand(
    route: RtcLiveRoute,
    st: Station,
    frame: RtcLiveFrame,
    entryType: number,
    view?: number,
  ): RtcLiveCommand {
    const sn = route.stationSn;
    const lenses = view === undefined ? route.sensors : undefined;
    const lens = view ?? 0;
    const parent = lenses ? route.cameraSn : sn;
    const { cmd, body, header } = renderFrame(frame, route.channel, this.accountId(route), {
      $chnList: () =>
        lenses?.map((s) => ({ cameraType: 0, chn: route.channel, index: s === 0 ? 0 : 1, sensor: s })) ?? [
          { cameraType: lens, chn: route.channel, index: 0, sensor: lens },
        ],
      $cameraType: () => lens,
      $msgId: () => this.msgIds.set(parent, ((this.msgIds.get(parent) ?? 0) % 255) + 1).get(parent),
      $entryType: () => entryType,
      // `RtcLivePlayerBridge` starts with the camera's stated admin, else `""`; the envelope keeps esiotkit's.
      $userId: () => route.adminUserId ?? "",
    });
    const bump = cmd === 1700 && frame.subCmd === 1000;
    if (bump) st.flag = nextFlag(st.flag);
    const flag = bump ? st.flag : 0;
    // The native's 900-byte RTCP ceiling is not checked; every live frame is far below it.
    const type = frame.rtcSendRoute === 1;
    const floor = /^T(8223|8224|8030)/.test(sn) && cmdGcm(sn, route.version);
    const solo = /^T(8180|8172|8215|8170|86C1|8174|8L60|8217|8404)/.test(sn) || (floor && !sn.startsWith("T8030"));
    const inner = frame.subCmd ?? (frame.payload as { cmd?: number } | undefined)?.cmd;
    const rtcp =
      cmd === 1350
        ? type || ((inner === 1003 || inner === 1004) && (solo || /^T(8030|8N00|9000|7000|8040)/.test(sn)))
        : cmd === 1700
          ? inner !== undefined && inner >= 1000 && inner <= 1002 && (type || floor)
          : cmd === 1004 && (type || solo);
    const send = async () => {
      st.kept = true;
      const release = this.hold(st);
      try {
        const window = frame.timeoutMs ? AbortSignal.timeout(frame.timeoutMs) : undefined;
        const d = st.data?.connected ? st.data : await this.dataChannel(route, window, st.key);
        return replyCode(await abortable(d.command(cmd, body, header, flag), window)) === 0;
      } catch (e) {
        this.deps.logger?.warn(`[rtc] ${sn} live ${cmd} over the data channel: ${String(e)}`);
        return false;
      } finally {
        release();
      }
    };
    return { cmd, body, channel: header, flag, ...(!rtcp && { send }) };
  }

  /** The one channel whose notifies are handed on: the station's own when connected, else a camera's. */
  private reporter(sn: string): RtcDataChannel | undefined {
    const own = [...this.stations.values()].filter((st) => isMediaKey(st.key) && st.key.startsWith(sn));
    return [this.stations.get(sn), ...own].find((st) => st?.data?.connected)?.data;
  }

  /** Keep a client in use until the returned function is called; a camera's own client closes with its last use. */
  private hold(st: Station): () => void {
    st.holds++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (!--st.holds && isMediaKey(st.key) && this.stations.get(st.key) === st) this.drop(st.key);
    };
  }

  private drop(key: string): void {
    const st = this.stations.get(key);
    this.stations.delete(key);
    st?.data?.close();
    st?.signal.close();
  }
}
