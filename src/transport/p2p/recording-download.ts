/**
 * Download of a recording held on a HomeBase, or on a standalone camera's own storage, over the P2P session of
 * the device that holds it. {@link RECORDING_STATIONS} and {@link STANDALONE_RECORDING_CAMERAS} hold every way
 * those models differ; the rest is shared. A standalone camera is its own station here.
 *
 * The request is `CMD_DOWNLOAD_VIDEO` (1024) in the string-pair shape
 * ({@link stringPairCommandBody}) on the camera's channel. The station answers on
 * {@link RECORDING_DATA_TYPE}, tagged with the channel the camera recorded on, with the recording's
 * `CMD_VIDEO_FRAME` (1300) and `CMD_AUDIO_FRAME` (1301) frames, faster than real time, then `CMD_DOWNLOAD_FINISH`
 * (1304) on the control data type, tagged with the station's {@link RecordingStation.finishChannel} whatever the
 * camera's channel.
 *
 * Frame layouts on a station that seals its recordings (HomeBase 2):
 *
 * ```
 * video, keyframe: the live E2E layout ({@link VideoFrameDecoder}), length = 179 + len exactly
 * video, other frames: the same 22B header (u32@0 = len · u16@6 = frame number · u48@0x0e = stamp in ms),
 *   then len bytes of plaintext H.264
 * audio: 16B header (u32@0 = len · u8@5 = codec, 0 = AAC-LC), then 16B GCM tag, 12B GCM nonce and len
 *   bytes of AES-256-GCM AAC under the media key of the preceding keyframe, AAD as live video; the
 *   plaintext is a whole ADTS frame, header included
 * ```
 *
 * Frame layouts on a station that stores them in the clear (HomeBase 3):
 *
 * ```
 * video, every frame: the same 22B header, then len bytes of Annex-B H.264 or H.265, length = 22 + len
 * audio: the same 16B header, then len bytes of ADTS AAC
 * ```
 *
 * Frame layouts on a station that encrypts its keyframes' heads (Wall Light Cam S100):
 *
 * ```
 * video, keyframe, each frame of a split one included: the same 22B header, then len bytes whose first 128 are
 *   AES-128-ECB under the recording's key ({@link recordingKeyframeKey}) and the rest in the clear
 * video, other frames: as on a station in the clear
 * audio: as on a station in the clear
 * ```
 *
 * @module p2p/recording-download
 */
import { createDecipheriv } from "node:crypto";
import {
  RecordingDownloadError,
  type RecordingDownload,
  type RecordingSink,
  type VideoCodec,
} from "../../core/contracts.js";
import { getImageKey } from "../http/decodeImageV1.js";
import { sniffAnnexbCodec } from "./annexb.js";
import { CommandType } from "./commands.js";
import { STATION_CHANNEL, type P2PFrame, type P2PSession } from "./p2p-session.js";
import {
  AccessUnitAssembler,
  STATION_CHUNK_BYTES,
  VideoFrameDecoder,
  continuesAccessUnit,
  parseVideoFrameHeader,
  type VideoFrameHeader,
} from "./video.js";
import { AUDIO_HEADER_LEN, openSealedAudio } from "./audio-frame.js";

/** Data type a station sends a recording's frames on: the binary channel (`0xd1 0x03`), not live video's. */
export const RECORDING_DATA_TYPE = 3;
/** Bytes of video frame header; a plaintext frame's payload starts here. */
const VIDEO_HEADER_LEN = 0x16;
/** Bytes at the head of a keyframe that a station with {@link RecordingStation.keyframeHead} encrypts. */
const KEYFRAME_HEAD_BYTES = 128;
/** Audio codec id for AAC-LC in the audio frame header. */
const AUDIO_CODEC_AAC_LC = 0;
/** How long the station may take to send the first frame of a recording. */
const FIRST_FRAME_WAIT_MS = 20_000;
/**
 * Silence after the last frame that ends a transfer whose finish frame never arrived. Not covered: a station
 * that pauses longer than this mid-transfer and then resumes. The listener has stopped by then, so the rest of
 * that recording, its finish frame included, would reach the next download of the same camera.
 * `CMD_DOWNLOAD_CANCEL` would close that gap once its wire is captured.
 */
const IDLE_END_MS = 15_000;
/** Longest a transfer may run, whatever arrives. */
const DEFAULT_TRANSFER_MS = 120_000;
/**
 * Most frame bytes a transfer holds. The station sends faster than real time, so the time bounds alone do
 * not bound memory; an event recording is far below this.
 */
export const MAX_TRANSFER_BYTES = 32 * 1024 * 1024;

/** One recording frame as received, in arrival order. */
export interface RecordingFrame {
  commandId: number;
  signCode: number;
  raw: Buffer;
}

/**
 * How one station model stores its attached cameras' recordings and serves them over `CMD_DOWNLOAD_VIDEO`
 * (1024): where a recording lives, whether it is sealed, which channel the finish frame is tagged with, and
 * where a split picture continues. A model without an entry in {@link RECORDING_STATIONS} offers no download.
 */
export interface RecordingStation {
  /**
   * The path the station stores the recording named `recording` of the camera on station channel `channel`
   * under. Answers `undefined` for a name the station could not hold. With `storagePath`, the path the station's
   * own record names for the recording, it answers that path when it names a camera folder, not necessarily
   * `channel`'s, and the month and name of `recording` on a volume the station stores on, and `undefined`
   * otherwise; a station whose record path is unconfirmed answers `undefined` for any `storagePath`. A request
   * therefore never reaches outside the station's camera folders.
   */
  readonly path: (channel: number, recording: string, storagePath?: string) => string | undefined;
  /**
   * Whether the station stores a recording sealed under its event's cipher, which opens with that cipher's ECC
   * private key, or in the clear, which reads no key. The frame layouts of each are in this module's
   * documentation.
   */
  readonly sealed: boolean;
  /** The channel the station tags `CMD_DOWNLOAD_FINISH` (1304) with. The camera's own channel is taken too. */
  readonly finishChannel: number;
  /**
   * The payload size the station fills a `CMD_VIDEO_FRAME` to when an access unit continues in the next frame
   * ({@link AccessUnitAssembler}).
   */
  readonly chunkBytes: number;
  /**
   * The result code that opens the station's `CMD_DOWNLOAD_VIDEO` reply on the camera's channel when it holds no
   * recording at the path, after which it sends nothing. Absent on a station whose reply is unconfirmed.
   */
  readonly missingCode?: number;
  /**
   * Whether the station encrypts the first {@link KEYFRAME_HEAD_BYTES} bytes of each keyframe frame, every frame
   * of a split keyframe included, under the key its `CMD_DOWNLOAD_VIDEO` reply names ({@link recordingKeyframeKey}),
   * every other byte in the clear. Read only on a station that does not seal its recordings.
   */
  readonly keyframeHead?: boolean;
  /**
   * Whether the station leaves the frame number of every video frame at 0. Its pictures are then numbered in
   * arrival order, so a gap in the recording is not seen and only a picture that yields nothing counts as missing.
   */
  readonly unnumbered?: boolean;
}

/**
 * The folder a HomeBase names after a camera's station channel: `Camera` and the channel as two digits.
 * Answers `undefined` for a channel outside `0`–`99` or one that is not an integer.
 */
function cameraFolder(channel: number): string | undefined {
  if (!Number.isInteger(channel) || channel < 0 || channel > 99) return undefined;
  return `Camera${String(channel).padStart(2, "0")}`;
}

/** The channel of the {@link cameraFolder} in a recording's path: the one the camera had when it recorded. */
function recordedChannel(path: string): number | undefined {
  const folder = /\/Camera(\d{2})\//.exec(path);
  return folder ? Number(folder[1]) : undefined;
}

/**
 * The path a HomeBase 2 stores a camera's recording under: its {@link cameraFolder}, then the recording's name
 * as `yyyyMMddHHmmss`, `h264_yyyyMMddHHmmss` or `h265_yyyyMMddHHmmss`. Answers `undefined` for any other name,
 * for a channel {@link cameraFolder} refuses, and for any `storagePath`, which this station's path does not take.
 * Every form is digits behind at most one fixed prefix, so the anchored test lets no `..`, slash or other
 * character that could reach another path on the station through.
 */
export function homeBase2RecordingPath(channel: number, recording: string, storagePath?: string): string | undefined {
  const folder = cameraFolder(channel);
  if (storagePath !== undefined || !folder || !/^(?:h26[45]_)?\d{14}$/.test(recording)) return undefined;
  return `/media/mmcblk0p1/${folder}/${recording}.dat`;
}

/**
 * The volumes a HomeBase 3 stores recordings on, as its `history_record_info` rows name them in `storage_path`:
 * `emmcdata`, its internal storage, and `hdd_dataN`, an installed drive.
 */
const HOMEBASE3_STORAGE_PATH =
  /^\/zx\/(?:emmcdata|hdd_data\d{1,2})\/Camera\d{2}\/(\d{6})\/(\d{14})\/(\d{14})\.zxvideo$/;

/**
 * The path a HomeBase 3 stores a camera's recording under:
 * `/zx/<volume>/<cameraFolder>/<yyyyMM>/<name>/<name>.zxvideo`, where the name is the recording's start as
 * `yyyyMMddHHmmss`, whatever the codec, and `<yyyyMM>` is its first six digits. Without `storagePath` the volume
 * is `emmcdata`, the station's internal storage. A station with a drive installed stores on `hdd_dataN` instead
 * and names that path in the row's `storage_path`; given as `storagePath`, it is answered when its volume is
 * `emmcdata` or `hdd_dataN`, its camera folder is `Camera` and two digits, and its month and both names are the
 * ones built from `recording`. The folder keeps the channel the camera had when it recorded, so it may differ
 * from `channel` after the camera moved to another channel. Answers `undefined` for any other name (a codec
 * prefix, an extension or a path included), for a channel {@link cameraFolder} refuses, and for a `storagePath`
 * of any other shape. Both anchored tests let no `..` or character outside that shape through.
 */
export function homeBase3RecordingPath(channel: number, recording: string, storagePath?: string): string | undefined {
  const folder = cameraFolder(channel);
  if (!folder || !/^\d{14}$/.test(recording)) return undefined;
  if (storagePath === undefined) {
    return `/zx/emmcdata/${folder}/${recording.slice(0, 6)}/${recording}/${recording}.zxvideo`;
  }
  const m = HOMEBASE3_STORAGE_PATH.exec(storagePath);
  if (!m || m[1] !== recording.slice(0, 6) || m[2] !== recording || m[3] !== recording) {
    return undefined;
  }
  return storagePath;
}

/**
 * The path a standalone Wall Light Cam S100 stores its recording under: `/user_data/<cameraFolder>/<name>.dat`,
 * where the name is the recording's `yyyyMMddHHmmss` stamp. With `storagePath`, the path the camera's own record
 * names, answers it only when it is exactly that path. Answers `undefined` for any other name, for a channel
 * {@link cameraFolder} refuses, and for any other `storagePath`, so no `..` or character outside that shape
 * reaches the camera.
 */
export function userDataRecordingPath(channel: number, recording: string, storagePath?: string): string | undefined {
  const folder = cameraFolder(channel);
  if (!folder || !/^\d{14}$/.test(recording)) return undefined;
  const path = `/user_data/${folder}/${recording}.dat`;
  return storagePath === undefined || storagePath === path ? path : undefined;
}

/**
 * The stations whose recording download is confirmed, by station model.
 *
 * `T8010`, HomeBase 2: `/media/mmcblk0p1/CameraNN/<name>.dat`, sealed under the event's cipher, finish tagged
 * with channel 0, split pictures filled to {@link STATION_CHUNK_BYTES}.
 *
 * `T8030`, HomeBase 3: `/zx/<emmcdata|hdd_dataN>/CameraNN/<yyyyMM>/<name>/<name>.zxvideo`, in the clear, finish tagged
 * with {@link STATION_CHANNEL}, a keyframe over 400000 bytes split at exactly 400000, a missing recording
 * answered with -111.
 */
export const RECORDING_STATIONS: ReadonlyMap<string, RecordingStation> = new Map<string, RecordingStation>([
  ["T8010", { path: homeBase2RecordingPath, sealed: true, finishChannel: 0, chunkBytes: STATION_CHUNK_BYTES }],
  [
    "T8030",
    {
      path: homeBase3RecordingPath,
      sealed: false,
      finishChannel: STATION_CHANNEL,
      chunkBytes: 400_000,
      missingCode: -111,
    },
  ],
]);

/**
 * The standalone cameras whose download of their own recordings is confirmed, by camera model. Each is its own
 * station: the recording is requested on the camera's own session and channel.
 *
 * `T84A1`, Wall Light Cam S100: `/user_data/CameraNN/<name>.dat`, H.264, each keyframe's head under the reply's
 * key, finish tagged with channel 0, split pictures filled to {@link STATION_CHUNK_BYTES}, no frame numbers, a
 * missing recording answered with -111.
 */
export const STANDALONE_RECORDING_CAMERAS: ReadonlyMap<string, RecordingStation> = new Map<string, RecordingStation>([
  [
    "T84A1",
    {
      path: userDataRecordingPath,
      sealed: false,
      keyframeHead: true,
      unnumbered: true,
      finishChannel: 0,
      chunkBytes: STATION_CHUNK_BYTES,
      missingCode: -111,
    },
  ],
]);

/**
 * The AES-128 key a recording's keyframe heads are encrypted under ({@link RecordingStation.keyframeHead}), from
 * the raw body of the `CMD_DOWNLOAD_VIDEO` reply: result code 0 as int32 LE, then the recording's code as ten
 * ASCII digits, NUL-terminated. The key is the first 16 bytes of {@link getImageKey} over the camera's serial,
 * its `p2p_did` and that code. Answers `undefined` for a reply that carries no such code.
 */
export function recordingKeyframeKey(reply: Buffer | undefined, serial: string, p2pDid: string): Buffer | undefined {
  if (!reply || reply.length < 14 || reply.readInt32LE(0) !== 0) return undefined;
  const code = reply.subarray(4, 14).toString("latin1");
  if (!/^\d{10}$/.test(code) || (reply.length > 14 && reply[14] !== 0)) return undefined;
  return Buffer.from(getImageKey(serial, p2pDid, code), "utf-8").subarray(0, 16);
}

/** One recording transfer on a station session. */
export interface RecordingTransfer {
  /** The recording's frames, in arrival order. Rejects as {@link receiveRecording} describes. */
  frames: Promise<RecordingFrame[]>;
  /** Resolves once the station has stopped sending this recording, which can be after `frames` rejected. */
  drained: Promise<void>;
  /**
   * The raw body of the station's first `CMD_DOWNLOAD_VIDEO` reply on the camera's channel long enough to open with
   * a result code, read once `frames` settles; `undefined` when none came ahead of the recording's frames.
   */
  reply: Promise<Buffer | undefined>;
}

/**
 * Request one recording and collect its frames until `CMD_DOWNLOAD_FINISH`. Only frames on
 * {@link RECORDING_DATA_TYPE} tagged with the camera's channel, or with the channel of the camera folder in `path`, belong
 * to it, so a live stream open on the same station is never mixed in. A HomeBase 3 tags them with the folder's,
 * which differs after the camera moved to another channel. The finish frame is taken on the camera's channel or on
 * `finishChannel` ({@link RecordingStation.finishChannel}).
 *
 * The reply is read from the frame's raw body: a station sends it in the clear whatever its sign code.
 *
 * `frames` rejects with {@link RecordingDownloadError}: `no-data` when the station's reply on the camera's
 * channel carries `missingCode` ({@link RecordingStation.missingCode}) before any of the recording's frames, which
 * also ends the transfer, or when nothing arrives within
 * {@link FIRST_FRAME_WAIT_MS}, and `incomplete` when the transfer ends without its finish frame, on a
 * {@link IDLE_END_MS} silence, on `timeoutMs` or on {@link MAX_TRANSFER_BYTES}. An abort rejects it at once
 * with the signal's reason. After a time bound, the byte ceiling or an abort, the transfer stops collecting
 * but keeps listening until the station finishes or goes quiet, and only then resolves `drained`.
 *
 * With `onFrame`, each of the recording's frames goes to it as it arrives, with the station's reply as read so
 * far, and is not collected: `frames` resolves empty and the byte ceiling does not apply. An `onFrame` that
 * throws rejects `frames` with its error, and the transfer stops collecting as after an abort.
 */
export function receiveRecording(
  session: P2PSession,
  request: {
    path: string;
    accountId: string;
    channel: number;
    finishChannel: number;
    missingCode?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onFrame?: (frame: RecordingFrame, reply: Buffer | undefined) => void;
  },
): RecordingTransfer {
  let resolveFrames!: (frames: RecordingFrame[]) => void;
  let rejectFrames!: (error: Error) => void;
  const frames = new Promise<RecordingFrame[]>((resolve, reject) => {
    resolveFrames = resolve;
    rejectFrames = reject;
  });
  let resolveDrained!: () => void;
  const drained = new Promise<void>((resolve) => (resolveDrained = resolve));
  let replyBody: Buffer | undefined;
  const reply = frames.then(
    () => replyBody,
    () => replyBody,
  );
  const recordedOn = recordedChannel(request.path);
  const limitMs = request.timeoutMs ?? DEFAULT_TRANSFER_MS;
  let collected: RecordingFrame[] = [];
  const started = Date.now();
  let lastFrameAt = started;
  let received = false;
  let bytes = 0;
  let draining: string | undefined;
  let delivered = false;
  let listening = true;
  const deliver = (error?: Error) => {
    if (delivered) return;
    delivered = true;
    request.signal?.removeEventListener("abort", onAbort);
    if (error) rejectFrames(error);
    else resolveFrames(collected);
  };
  const stop = () => {
    if (!listening) return;
    listening = false;
    clearInterval(tick);
    session.off("data", onData);
    resolveDrained();
  };
  const incomplete = (why: string) =>
    deliver(new RecordingDownloadError("incomplete", `the recording transfer ${why} before its finish frame`));
  const drain = (why: string) => {
    draining ??= why;
    collected = [];
  };
  const onData = (frame: P2PFrame) => {
    if (frame.commandId === CommandType.CMD_DOWNLOAD_VIDEO) {
      if (frame.channel !== request.channel || frame.dataType !== 0 || received || draining) return;
      if (frame.raw.length < 4) return;
      replyBody ??= Buffer.from(frame.raw);
      if (frame.raw.readInt32LE(0) !== request.missingCode) return;
      deliver(new RecordingDownloadError("no-data", `the station holds no recording at ${request.path}`));
      return stop();
    }
    if (frame.commandId === CommandType.CMD_DOWNLOAD_FINISH) {
      if (frame.channel !== request.channel && frame.channel !== request.finishChannel) return;
      if (draining) incomplete(draining);
      else deliver();
      return stop();
    }
    if (frame.channel !== request.channel && frame.channel !== recordedOn) return;
    if (frame.commandId !== CommandType.CMD_VIDEO_FRAME && frame.commandId !== CommandType.CMD_AUDIO_FRAME) return;
    if (frame.dataType !== RECORDING_DATA_TYPE) return;
    received = true;
    lastFrameAt = Date.now();
    if (draining) return;
    const recordingFrame = { commandId: frame.commandId, signCode: frame.signCode, raw: Buffer.from(frame.raw) };
    if (request.onFrame) {
      try {
        request.onFrame(recordingFrame, replyBody);
      } catch (error) {
        deliver(error instanceof Error ? error : new Error(String(error)));
        drain("failed");
      }
      return;
    }
    collected.push(recordingFrame);
    bytes += frame.raw.length;
    if (bytes >= MAX_TRANSFER_BYTES) drain(`reached ${MAX_TRANSFER_BYTES} bytes`);
  };
  const onAbort = () => {
    deliver(request.signal?.reason instanceof Error ? request.signal.reason : new Error("aborted"));
    drain("was aborted");
  };
  const tick = setInterval(() => {
    const now = Date.now();
    if (!received && now - started > FIRST_FRAME_WAIT_MS) {
      deliver(new RecordingDownloadError("no-data", `the station sent nothing within ${FIRST_FRAME_WAIT_MS} ms`));
      stop();
    } else if (received && now - lastFrameAt > IDLE_END_MS) {
      incomplete(draining ?? `went quiet for ${IDLE_END_MS} ms`);
      stop();
    } else if (now - started > 2 * limitMs && draining) {
      incomplete(draining);
      stop();
    } else if (now - started > limitMs) {
      drain(`ran past ${limitMs} ms`);
    }
  }, 250);
  if (request.signal?.aborted) {
    onAbort();
    stop();
    return { frames, drained, reply };
  }
  request.signal?.addEventListener("abort", onAbort, { once: true });
  session.on("data", onData);
  try {
    session.sendStringPairCommand(CommandType.CMD_DOWNLOAD_VIDEO, request.path, request.accountId, request.channel);
  } catch (error) {
    deliver(error instanceof Error ? error : new Error(String(error)));
    stop();
  }
  return { frames, drained, reply };
}

/**
 * The bytes a video frame carries in the clear: `header.payloadLength` bytes after the 22-byte header, or
 * `undefined` for a frame shorter than its header declares.
 */
function clearVideoPayload(raw: Buffer, header: VideoFrameHeader): Buffer | undefined {
  const end = VIDEO_HEADER_LEN + header.payloadLength;
  return raw.length >= end ? raw.subarray(VIDEO_HEADER_LEN, end) : undefined;
}

/**
 * A keyframe's payload with its first {@link KEYFRAME_HEAD_BYTES} bytes opened under `key`, AES-128-ECB, or
 * `undefined` for a frame shorter than its header declares or than that head.
 */
function openKeyframeHead(raw: Buffer, header: VideoFrameHeader, key: Buffer): Buffer | undefined {
  const clear = clearVideoPayload(raw, header);
  if (!clear || clear.length < KEYFRAME_HEAD_BYTES) return undefined;
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  decipher.setAutoPadding(false);
  const head = Buffer.concat([decipher.update(clear.subarray(0, KEYFRAME_HEAD_BYTES)), decipher.final()]);
  return Buffer.concat([head, clear.subarray(KEYFRAME_HEAD_BYTES)]);
}

/**
 * Decodes a recording's frames, pushed in arrival order, into elementary streams. `station` sets where a split
 * picture continues ({@link RecordingStation.chunkBytes}) and whether the frames are sealed
 * ({@link RecordingStation.sealed}). On a sealed station a keyframe goes through one {@link VideoFrameDecoder}
 * under `eccPrivateKeyHex`, and audio opens under that decoder's current media key; a keyframe that does not
 * open, and audio before the first media key, are dropped. On a station in the clear every video payload is read
 * as it is, and audio is everything after its 16-byte header; a keyframe that is in fact sealed begins with an
 * ECIES point rather than a start code, so the assembler drops it. On a station with
 * {@link RecordingStation.keyframeHead}, each keyframe frame has its head opened under `keyframeKey`, and
 * without that key every keyframe is dropped. Split pictures are assembled before they
 * enter the output, and an orphan continuation cannot become its own picture. Audio frames whose codec byte is
 * not AAC-LC are dropped.
 *
 * On a station with {@link RecordingStation.unnumbered}, each frame that does not continue the previous frame's
 * access unit is the next picture, in arrival order. Elsewhere frame numbers are compared only within one frame
 * size: a keyframe whose width or height differs from the last
 * frame that states a size is counted as the frame after the one before it, and the frames after it follow on
 * from there. A frame whose header states no size is passed over.
 *
 * With a `sink`, each access unit and each AAC frame goes to it as it decodes and is not kept, so
 * {@link RecordingDecoder.finish} answers an empty `video` and no `audio`.
 *
 * The constructor throws {@link RecordingDownloadError} `undecodable` on a sealed station whose key is absent or
 * not a P-256 key, and {@link RecordingDecoder.finish} when no video frame decoded.
 */
export class RecordingDecoder {
  private readonly decoder: VideoFrameDecoder | undefined;
  private readonly assembler: AccessUnitAssembler;
  private readonly video: Buffer[] = [];
  private readonly audio: Buffer[] = [];
  private codec: VideoCodec | undefined;
  private readonly numbers = new Set<number>();
  private readonly receivedNumbers = new Set<number>();
  private firstStamp: number | undefined;
  private lastStamp: number | undefined;
  private frameSize: string | undefined;
  private shift = 0;
  private sequence = 0;
  private previous: VideoFrameHeader | undefined;
  private pictures = 0;

  constructor(
    private readonly station: Pick<RecordingStation, "sealed" | "chunkBytes" | "keyframeHead" | "unnumbered">,
    eccPrivateKeyHex?: string,
    private readonly keyframeKey?: Buffer,
    private readonly sink?: RecordingSink,
  ) {
    const eccPrivateKey = station.sealed ? Buffer.from(eccPrivateKeyHex ?? "", "hex") : undefined;
    if (eccPrivateKey && eccPrivateKey.length !== 32) {
      throw new RecordingDownloadError("undecodable", "the cipher key is not a P-256 key");
    }
    this.decoder = eccPrivateKey && new VideoFrameDecoder(eccPrivateKey);
    this.assembler = new AccessUnitAssembler(undefined, station.chunkBytes);
  }

  /** Decode one frame of the recording, the next in arrival order. */
  push({ commandId, raw }: Pick<RecordingFrame, "commandId" | "raw">): void {
    const { station, decoder, keyframeKey } = this;
    if (commandId === CommandType.CMD_VIDEO_FRAME) {
      const header = parseVideoFrameHeader(raw);
      if (!header) return;
      if (station.unnumbered) {
        if (!this.previous || !continuesAccessUnit(this.previous, header, station.chunkBytes)) {
          this.sequence = this.pictures++ & 0xffff;
        }
        this.previous = header;
      } else {
        const size = header.width && header.height ? `${header.width}x${header.height}` : undefined;
        if (header.keyframe && size && this.frameSize !== undefined && size !== this.frameSize) {
          this.shift = (this.sequence + 1 - header.sequence) & 0xffff;
        }
        if (size) this.frameSize = size;
        this.sequence = (header.sequence + this.shift) & 0xffff;
      }
      this.receivedNumbers.add(this.sequence);
      const units = this.assembler.push(raw, (payload) => {
        if (decoder && header.keyframe) return decoder.decodeFrame(payload)?.h264;
        if (station.keyframeHead && header.keyframe)
          return keyframeKey && openKeyframeHead(payload, header, keyframeKey);
        return clearVideoPayload(payload, header);
      });
      for (const unit of units) {
        if (this.sink) this.sink.video(unit.data);
        else this.video.push(unit.data);
        if (unit.keyframe) this.codec ??= sniffAnnexbCodec(unit.data);
        this.numbers.add(this.sequence);
        const stamp = raw.readUIntLE(0x0e, 6);
        this.firstStamp ??= stamp;
        this.lastStamp = stamp;
      }
    } else if (commandId === CommandType.CMD_AUDIO_FRAME) {
      if (raw[5] !== AUDIO_CODEC_AAC_LC) return;
      const mediaKey = decoder?.currentMediaKey;
      const aac = decoder ? mediaKey && openSealedAudio(raw, mediaKey) : raw.subarray(AUDIO_HEADER_LEN);
      if (!aac?.length) return;
      if (this.sink) this.sink.audio(aac);
      else this.audio.push(aac);
    }
  }

  /** The recording decoded from the frames pushed so far. */
  finish(): RecordingDownload {
    if (!this.numbers.size) throw new RecordingDownloadError("undecodable", "no video frame of the recording decoded");
    const ordered = [...this.numbers];
    const received = [...this.receivedNumbers];
    let missingFrames = this.receivedNumbers.size - this.numbers.size;
    for (let i = 1; i < received.length; i++) {
      const step = (received[i]! - received[i - 1]!) & 0xffff;
      if (step > 1 && step < 0x8000) missingFrames += step - 1;
    }
    const span = ordered.length > 1 ? (ordered[ordered.length - 1]! - ordered[0]!) & 0xffff : 0;
    const durationMs = (this.lastStamp ?? 0) - (this.firstStamp ?? 0);
    return {
      video: Buffer.concat(this.video),
      ...(this.codec ? { codec: this.codec } : {}),
      ...(this.audio.length ? { audio: Buffer.concat(this.audio) } : {}),
      frames: ordered.length,
      missingFrames,
      durationMs,
      fps: durationMs > 0 && span > 0 ? Math.round((span * 100_000) / durationMs) / 100 : 0,
    };
  }
}

/**
 * Decode a recording's frames, in arrival order, into elementary streams, as {@link RecordingDecoder} does. Rejects
 * with {@link RecordingDownloadError} `undecodable` when no video frame decodes, and on a sealed station whose key
 * is absent or not a P-256 key.
 */
export function decodeRecording(
  frames: readonly RecordingFrame[],
  station: Pick<RecordingStation, "sealed" | "chunkBytes" | "keyframeHead" | "unnumbered">,
  eccPrivateKeyHex?: string,
  keyframeKey?: Buffer,
): RecordingDownload {
  const decoder = new RecordingDecoder(station, eccPrivateKeyHex, keyframeKey);
  for (const frame of frames) decoder.push(frame);
  return decoder.finish();
}
