/**
 * Transport boundary contract — the shared vocabulary between the capability layer (which emits
 * intent) and the transport layer (which puts bytes on a wire). It belongs to NEITHER: capabilities
 * (`model/`) produce these, transports (`transport/`) consume them. Housing it in `core/` — the leaf
 * both layers may import — is what lets the capability↔transport decorrelation be enforced with NO
 * exceptions: `model/` never imports `transport/`, `transport/` never imports `model/`.
 *
 * Self-contained on purpose (no model/ or transport/ import). `LiveStreamHandle` is a STRUCTURAL
 * subset of the concrete `transport/p2p/LiveStream` (which is assignable to it), so the media
 * contract doesn't drag a transport type into core.
 */

/** Why {@link MediaProvider.snapshotStored} has no retained push thumbnail to return. */
export type StoredSnapshotUnavailableReason = "not-observed" | "pending" | "download-failed" | "invalid-image";

/**
 * Thrown by {@link MediaProvider.snapshotStored} when no validated push thumbnail is retained. The
 * reason distinguishes absence, acquisition still in progress, and the latest terminal failure; the
 * SDK returns only observed JPEG bytes and never substitutes live media or presentation bytes.
 */
export class StoredSnapshotUnavailableError extends Error {
  constructor(
    readonly reason: StoredSnapshotUnavailableReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "StoredSnapshotUnavailableError";
  }
}

/**
 * Why {@link MediaProvider.snapshotLive} could not return a still.
 *
 * - `no-keyframe` — no clean keyframe arrived within the acquisition window, and the live source never
 *   reported a failure of its own. The source may simply be slower than the window allowed.
 * - `source-failed` — the live source reported a failure, so the burst will not arrive at all. Distinct
 *   from `no-keyframe` because it is known rather than merely elapsed, and it is known EARLY: a caller
 *   gets it instead of waiting out the window on a source that has already given up.
 * - `undecodable-burst` — a burst was collected but the decoder refused it. Per-attempt framing, not a
 *   property of the camera.
 * - `decoder-unavailable` — the decoder could not be run at all.
 */
export type LiveSnapshotUnavailableReason =
  "no-keyframe" | "source-failed" | "undecodable-burst" | "decoder-unavailable";

/**
 * The reasons another attempt could plausibly succeed against an unchanged configuration.
 *
 * All three acquisition failures qualify, because each is a property of the attempt rather than of the
 * camera: a window can elapse, a source can fail to start and then start, and a burst's framing is luck.
 * An unrunnable decoder is the one that is not — it is host configuration, and no number of retries
 * changes it.
 */
const RETRYABLE_LIVE_SNAPSHOT_REASONS: readonly LiveSnapshotUnavailableReason[] = [
  "no-keyframe",
  "source-failed",
  "undecodable-burst",
];

/**
 * Thrown by {@link MediaProvider.snapshotLive} when no still could be produced.
 *
 * {@link retryable} is the distinction the reason exists for: a burst the decoder refused is per-attempt
 * framing and another try is worthwhile, while an unrunnable decoder is host configuration that no number
 * of retries will change. Without it every failure looks alike.
 *
 * It is derived from {@link reason} rather than passed in, so the two can never disagree, and every
 * caller reads one answer instead of re-deriving the mapping and drifting from it.
 *
 * The underlying diagnostics are preserved in the error's `message` and, where there is one, its `cause` — so
 * classifying the failure never costs the detail needed to explain it.
 */
export class LiveSnapshotUnavailableError extends Error {
  /** Whether another attempt could plausibly succeed without the host changing anything. */
  readonly retryable: boolean;

  constructor(
    readonly reason: LiveSnapshotUnavailableReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "LiveSnapshotUnavailableError";
    this.retryable = RETRYABLE_LIVE_SNAPSHOT_REASONS.includes(reason);
  }
}

/**
 * A media pull was refused: the camera is switched off.
 *
 * A disabled camera serves no live media, video or audio.
 *
 * Raised by every media pull on the camera surface. The pulls that answer with a promise REJECT with it;
 * fragment recording answers with a handle and therefore THROWS it at the call site rather than reporting
 * it on the handle. A retained push thumbnail is exempt — it is not a pull.
 */
export class CameraDisabledError extends Error {
  constructor(
    /** How the camera identifies itself to a reader — its name where the record carries one. */
    readonly camera: string | undefined,
    options?: { cause?: unknown },
  ) {
    super(`camera${camera ? ` ${camera}` : ""} is disabled — no live stream possible`, options);
    this.name = "CameraDisabledError";
  }
}

/**
 * Work on a station was refused: its session did not connect within the wait it was given.
 *
 * A station is reached over its own session, and nothing addressed to it — a media start, a property read, a
 * still — can be attempted before that session is up. Naming this apart from every other failure is what tells
 * a station that could not be reached at all from one that answered and then refused, or one that served media
 * a caller could not use: those call for opposite next steps, and a caller cannot infer which it had from a
 * message.
 *
 * `waitedMs` is how long was actually waited, which a caller compares against its own deadline to know whether
 * this SDK concluded or its own bound expired first. `stationSn` is the station that could not be reached —
 * the parent for an attached camera, so it is not derivable from the serial the call was made about.
 */
export class StationUnreachableError extends Error {
  /** Always true: a station unreachable now may answer on a later attempt. */
  readonly retryable = true;

  constructor(
    /** The station whose session did not connect. */
    readonly stationSn: string,
    /** How long the session was waited on before this was raised. */
    readonly waitedMs: number,
    options?: { cause?: unknown },
  ) {
    super(
      `station ${stationSn}'s session did not connect within ${waitedMs}ms, so nothing could be sent to it`,
      options,
    );
    this.name = "StationUnreachableError";
  }
}

/**
 * Work on a device was refused: its channel within its station cannot be established from the device records.
 *
 * A device attached to a HomeBase is addressed by a channel within that station: a media start and every
 * per-channel command name it. When its record states no channel, or another device attached to the same station
 * states the same one, any channel chosen would address whichever device actually holds it (streaming another
 * camera's video under this serial), so nothing is sent. The `station-channel-unresolved` trace says which.
 */
export class DeviceChannelUnresolvedError extends Error {
  constructor(
    /** The device that could not be addressed. */
    readonly sn: string,
    /** The station it is attached to. */
    readonly stationSn: string,
    options?: { cause?: unknown },
  ) {
    super(`${sn} has no usable channel on station ${stationSn}, so nothing was sent to it`, options);
    this.name = "DeviceChannelUnresolvedError";
  }
}

/**
 * A command the device did not apply: it answered with a result code other than success (`0`), or it did not
 * answer within `timeoutMs`.
 *
 * `code` is the device's answer carried unmapped (negative codes such as `-104` and `-108` are refusals); it
 * is absent when no answer came, which says nothing about whether the command landed.
 */
export class CommandResultError extends Error {
  constructor(
    /** The device the command addressed. */
    readonly sn: string,
    /** The wire command the answer was awaited for. */
    readonly commandId: number,
    /** The device's result code, absent when it never answered. */
    readonly code: number | undefined,
    /** How long the answer was awaited. */
    readonly timeoutMs: number,
  ) {
    super(
      code === undefined
        ? `${sn} did not answer command ${commandId} within ${timeoutMs}ms`
        : `${sn} refused command ${commandId} with code ${code}`,
    );
    this.name = "CommandResultError";
  }
}

/** One recorded event, optionally starting at an absolute seek time. */
export interface PlayRecordingOptions {
  /** The recorder's history_record_info record_id. */
  recordId: number;
  /** Unix milliseconds within the recording, defaulting to its start. */
  startMs?: number;
  /** Aborts a pending open or stops the resulting stream. */
  signal?: AbortSignal;
}

/**
 * Why {@link MediaProvider.downloadRecording} returned no recording.
 *
 * - `invalid-recording` — the recording name is not one the camera's station could hold.
 * - `key-unavailable` — the station stores the recording sealed and the key it was sealed under could not be
 *   obtained.
 * - `no-data` — the station sent no recording: it answered that it holds none, or sent nothing within the wait.
 * - `incomplete` — the transfer ended before the station's finish frame.
 * - `undecodable` — data arrived but no video frame could be decoded from it.
 */
export type RecordingDownloadFailureReason =
  "invalid-recording" | "key-unavailable" | "no-data" | "incomplete" | "undecodable";

/** Thrown by {@link MediaProvider.downloadRecording} when no recording could be returned. */
export class RecordingDownloadError extends Error {
  constructor(
    readonly reason: RecordingDownloadFailureReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RecordingDownloadError";
  }
}

/**
 * A recording downloaded from the station, as elementary streams.
 *
 * `video` is Annex-B H.264 or H.265 in decode order, `audio` AAC-LC 16 kHz mono in ADTS framing (absent
 * when the recording carried none that could be decoded). `codec` is the codec of `video`, read off the parameter
 * sets of its first keyframe that carries them, and is absent when no keyframe does. `frames` counts the pictures
 * emitted, numbered by the camera's frame numbers counted on across a change of frame size, or in arrival order on a
 * camera that numbers none. `missingFrames` counts gaps in that numbering and numbered frames that yielded no usable
 * picture, including at either end; arrival order has no gaps to count. `durationMs`
 * spans the first to the last emitted picture by the camera's own timestamps; `fps` is derived from those stamps.
 * A download given a {@link RecordingSink} answers an empty `video` and no `audio`: the streams went to the sink.
 */
export interface RecordingDownload {
  video: Buffer;
  codec?: VideoCodec;
  audio?: Buffer;
  frames: number;
  missingFrames: number;
  durationMs: number;
  fps: number;
}

/**
 * Where a recording download hands its streams as they decode, in place of collecting them: `video` takes each
 * Annex-B access unit in decode order, `audio` each AAC-LC frame in ADTS framing. Both are called synchronously,
 * once per unit, and a call that throws ends the download with that error. A download that rejects has already
 * handed the units decoded before it to the sink.
 */
export interface RecordingSink {
  video(unit: Buffer): void;
  audio(aac: Buffer): void;
}

/**
 * How a live stream ended before its first video keyframe: the warm-up deadline elapsed, the source
 * reported an error, or the source ended on its own.
 */
export type LiveStreamStartFailureReason = "warm-timeout" | "source-error" | "source-ended";

/**
 * Why a P2P session closed, as the app's CS2 layer tells them apart: `peer-closed` when the device sent END
 * (PPCS `-12`), `timed-out` when six ALIVEs in a row went unanswered (PPCS `-13`), `local` for a close this
 * side made.
 */
export type P2PCloseReason = "peer-closed" | "timed-out" | "local";

/**
 * How far the media source got before it failed.
 *
 * `awaiting-first-frame` means the source delivered nothing at all; `audio-only` means it delivered audio
 * and never a video frame; `awaiting-keyframe` means video units arrived but none of them was a keyframe, so
 * nothing was decodable. The three need different answers — a source that is not answering, one that is
 * answering with sound and no picture, and one producing media a decoder cannot start from — and this states
 * which without a caller reading transport logs.
 *
 * Each names only what the source did, never why. `audio-only` in particular is an observation and not a
 * diagnosis: a device that is streaming but has no picture to send and one whose video this build cannot read
 * both reach it.
 */
export type LiveStreamStartStage = "awaiting-first-frame" | "audio-only" | "awaiting-keyframe";

/** The bounded facts a live start failure reports. */
export interface LiveStreamStartFailure {
  reason: LiveStreamStartFailureReason;
  stage: LiveStreamStartStage;
  /** The warm-up deadline the source was bounded by, in milliseconds. */
  timeoutMs: number;
  cause?: unknown;
}

/** Emitted by {@link LiveStreamHandle} when its bounded warm-up policy ends without a video keyframe. */
export class LiveStreamStartError extends Error {
  readonly reason: LiveStreamStartFailureReason;
  readonly stage: LiveStreamStartStage;
  readonly timeoutMs: number;

  constructor(failure: LiveStreamStartFailure) {
    super(
      `live stream failed to start (${failure.reason} at ${failure.stage}; ${failure.timeoutMs}ms deadline)`,
      failure.cause === undefined ? undefined : { cause: failure.cause },
    );
    this.name = "LiveStreamStartError";
    this.reason = failure.reason;
    this.stage = failure.stage;
    this.timeoutMs = failure.timeoutMs;
  }
}

/**
 * The identity fields an actuation frame is built from — for `ff09`, the AES key/IV inputs
 * (`adminUserId`/`deviceSn`) plus the frame's own direction bit and user-attribution fields
 * (`A3`/`A4`/`A5`); for the keyed-payload envelope, the same five fields, sealed into its inner JSON.
 * Shared by both actuate intents; the `ff09` settings intents carry a narrower subset (the GET/SET frames
 * omit the user-attribution fields).
 */
export interface Ff09Identity {
  /** Actuation direction: `true` = engage (lock / close), `false` = release (unlock / open) — the frame's `A3` byte. */
  engage: boolean;
  adminUserId: string;
  username: string;
  shortUserId: string;
  deviceSn: string;
}

/** @internal The semantic event a write announces once the device answered it with success. */
export interface CommandObservation {
  event: string;
}

const COMMAND_OBSERVATION = Symbol("command-observation");

/**
 * A transport-neutral outbound **command intent**. Capability modules emit one of these; they never
 * call the network directly, never name a transport, and never carry a routing key. The
 * {@link CommandSink} routes each by `kind`; kinds are named after the WIRE MECHANISM (the frame or
 * protocol), never the capability that happens to be the first caller. Most carry an opaque param/id +
 * value; a `kind` whose wire interaction is a bespoke sequence (a burst, a read-modify-write) earns its
 * own variant. The `ff09-*` kinds share ONE frame that rides BOTH P2P and secure-MQTT, so the sink
 * routes them by the device's runtime topology and the chosen router re-resolves its own routing tail
 * from the device record — nothing transport- or route-specific lives in the intent.
 *
 * `next` is a command sent after this one, as the app's `multipleRequest` follows a frame with another.
 */
export type Command =
  /**
   * The app's group-A scalar body `[u32 channel][u32 value][account_id → 128]`, or with `"int-pair"` the bare
   * `[u32 channel][u32 value]`; the transport injects the account id and the session seals it. On this, `set-json-raw`,
   * `set-payload` and `p2p-string`, `stationAccount` sends the station record's member account id, the one the app's
   * legacy direct senders send, in place of the device record's `admin_user_id`.
   */
  (
    | { kind: "set-param"; param: number; value: number; form?: "int-pair"; channel: number; stationAccount?: true }
    /** `data` is a number where the bundle sends `param_data`. */
    | { kind: "set-json"; param: number; data: Record<string, unknown> | number; channel: number }
    // `set-json-raw` differs from `set-json` in ONE way: the wire's outer P2P command IS `cmd` itself
    // (no `1700` CONTROL_PAYLOAD wrapper, no `{commandType,data}` nesting) — the plaintext is exactly
    // `data` (a `"$userId"` in it the account id, and for 1255 an `account_id` after it).
    | {
        kind: "set-json-raw";
        cmd: number;
        data: Record<string, unknown>;
        channel: number;
        stationAccount?: true;
      }
    | {
        kind: "set-payload";
        cmd: number;
        /** A list where the bundle sends `param_list` (and for 1308). */
        payload: Record<string, unknown> | readonly unknown[];
        channel: number;
        mValue3?: number;
        /** The payload's keys at the top level of the envelope, in place of `payload` (`unzipParams`). */
        unzip?: true;
        /** Header byte 14: the session's counter bumped, or as it stands, as the app writes it for 1025. */
        counter?: "bump" | "current";
        /** How long the device's answer is awaited, never resent, where the app bounds the request itself. */
        answerMs?: number;
        stationAccount?: true;
        /**
         * The notify that confirms a `0` answer, the bundle descriptor's `notifyCmd`/`notifySubCmd` under
         * `resultFrom` Notify: such an answer is provisional, and the write succeeds on that notify alone.
         */
        notify?: { cmd: number; subCmd: number };
        /** The payload over these fields of the device's answer to 1350 query `query`, each its default where it lacks one. */
        base?: { query: number; fields: Readonly<Record<string, number | string>> };
        /**
         * A lock setting over its station (v2): the transport builds the params as the app's `handleV2Payload`,
         * `{lock_payload, seq_num, apiCommand, time}`, the `ff09` frame of these fields for the lock.
         */
        lock?:
          | {
              version?: 2;
              cmdCode: number;
              apiCommand: number;
              fields: ReadonlyArray<{ tag: number; value: Buffer }>;
              subVersion: number;
              functionType: number;
              encrypt: boolean;
            }
          | {
              /** v4 (`createPayloadForZhixingStationBle`): the TLV, sealed by the transport under the station key. */
              version: 4;
              bleCommand: number;
              payload: Buffer;
            };
      }
    | {
        kind: "p2p-station-scalar";
        cmd: number;
        value: number;
        channel: number;
        /** How long the device's answer is awaited, never resent, where the app bounds the request itself. */
        answerMs?: number;
        /** The station record's member account id in place of the admin's, as on `set-param`. */
        stationAccount?: true;
      }
    /**
     * The app's native string body (`[u16 int][u16 0][u8 channel][value][account_id]`) on the station channel 255,
     * `channel` the device's own, `int` 0 unless given: a rename (1216, 1217), a time zone (1215) or a sunrise
     * switch (1414). The transport injects the account id and the session seals it.
     */
    | { kind: "p2p-string"; cmd: number; value: string; channel: number; int?: number; stationAccount?: true }
    /** P2P int-plus-string frame; the transport injects the authenticated account id string. */
    | {
        kind: "p2p-int-string";
        cmd: number;
        value: number;
        valueSub: number;
        channel: number;
        /** `"int-pair"`: the bare `[u32 valueSub][u32 value]`, no account id string (1201). */
        form?: "int-pair";
      }
    | ({ kind: "ff09-actuate" } & Ff09Identity)
    /**
     * `keyed-payload-actuate` — a `SET_PAYLOAD` envelope whose inner JSON is sealed with a fresh AES key
     * that the envelope itself carries, wrapped for the device's own public key. P2P-only; the router
     * resolves the device key. `adminUserId` is the inner `userId`, left out as the app's Gson does on a member
     * stating none. `lockV12` seals the T8501/T8503's on/off TLV in its `ff09` frame instead, sent as
     * `CMD_SET_PAYLOAD_LOCKV12` (1930).
     */
    | ({ kind: "keyed-payload-actuate" } & Omit<Ff09Identity, "adminUserId"> & { adminUserId?: string; lockV12?: true })
    /**
     * `doorlock-pass-through-actuate` — a lock/unlock the device's station relays to the lock it is paired to,
     * sealed under a key derived from the lock's member and the station serial. P2P-only; the router resolves
     * the station, its owner's account id, the key's member and the lock's channel from the device records.
     */
    | ({ kind: "doorlock-pass-through-actuate" } & Omit<Ff09Identity, "adminUserId">)
    | { kind: "ff09-autolock"; adminUserId: string; deviceSn: string; enabled: boolean; delaySeconds?: number }
    // `mqtt-dp` — an `eufy_life` secure-MQTT "DP" TLV write (smart lights + kin). The capability supplies
    // its own opaque `mqttCmdCode` (the outer envelope's dispatch id) + `cmdCode` (the feature id whose
    // low byte is the frame subtype) + already-tagged scalar `fields`; the router does ONLY the generic
    // ff09-TLV framing + envelope (it names none of these ids). See `transport/mqtt/dp-codec.ts`.
    | {
        kind: "mqtt-dp";
        mqttCmdCode: number;
        cmdCode: number;
        fields: ReadonlyArray<{ tag: number; value: Buffer }>;
        /**
         * The `ff09` header a settings bundle states, for a lock: its version byte, function type and whether
         * the frame is sealed. A lock's frame is sealed and wrapped as its MQTT channel does; a light's never.
         */
        subVersion?: number;
        functionType?: number;
        encrypt?: boolean;
        /**
         * Sent as the lock's own MQTT settings service does: no ack asked, no broker fields, sent once, done on the
         * lock's result code 0 (the first byte of its answer, matched on opcode and `time`).
         */
        lockService?: boolean;
        /** The `trans` payload's `apiCommand` (1940 when it states none). */
        apiCommand?: number;
        /** Read tags whose bytes follow `fields`, read off the lock first, or bytes as given (lock service). */
        preserve?: readonly (number | Buffer)[];
        /** The descriptor's `timeout`, seconds: how long the app waits for the reply (5 s when it states none). */
        timeoutS?: number;
        /** The descriptor's `retryCount`: sends again while no reply comes (none when it states none). */
        retryCount?: number;
      }
    // `mqtt-json` — a `type: "json"` secure-MQTT write: the descriptor's `cmd` and JSON `payload` in the security envelope.
    | {
        kind: "mqtt-json";
        mqttCmdCode: number;
        cmd: number;
        payload: unknown;
        /** The descriptor's `needAck`; the reply is waited for unless it is `false`. */
        needAck?: boolean;
        /** Sent as the lock's own MQTT settings service does, done on its answer's `payload.result` 0. */
        lockService?: boolean;
        timeoutS?: number;
        retryCount?: number;
      }
    // `mqtt-dp-preset` — a DP write whose payload is too large to pass inline, named by a **cloud catalog
    // id** the router resolves through an injected lookup and serializes. Named for that wire shape, not
    // for the feature that uses it (as `ff09-actuate` is named for the action, not for locks): any
    // `eufy_life` device with a catalog-defined payload rides this kind. The capability supplies the
    // feature ids it owns — `cmdCode` for the preset frame and `companionCmdCode` for the follow-up frame
    // a resolved preset may need — and the router forwards both opaquely, naming neither.
    | { kind: "mqtt-dp-preset"; mqttCmdCode: number; cmdCode: number; companionCmdCode: number; presetId: number }
    /**
     * A DP custom-colour write; the transport owns RGB-to-wire conversion and field serialization. When
     * `warmWhite`/`coldWhite` are present the five channels go to the wire as given, with no RGBCW mixing.
     */
    | {
        kind: "mqtt-dp-color";
        mqttCmdCode: number;
        cmdCode: number;
        red: number;
        green: number;
        blue: number;
        warmWhite?: number;
        coldWhite?: number;
        segmentCount: number;
      }
    | { kind: "aiot-dp"; dp: number; value: boolean | number | string }
    /**
     * A cloud call as a settings bundle sends one (a rename): the client resolves `domain` (a category such
     * as `eufy_security`, or a cloud module name) to its host.
     */
    | {
        kind: "cloud-request";
        method: "GET" | "POST" | "PUT" | "DELETE";
        domain: string;
        path: string;
        body?: Record<string, unknown>;
        query?: Record<string, unknown>;
        headers?: Record<string, string>;
      }
  ) & { next?: Command };

/** Attach non-wire observation policy to a command without changing its enumerable transport intent. @internal */
export function observeCommand(command: Command, observation: CommandObservation): Command {
  return Object.defineProperty(command, COMMAND_OBSERVATION, { configurable: true, value: observation });
}

/** Read capability-owned observation policy at the client boundary. @internal */
export function commandObservation(command: Command): CommandObservation | undefined {
  return (command as Command & { [COMMAND_OBSERVATION]?: CommandObservation })[COMMAND_OBSERVATION];
}

const COMMAND_COMPLETION = Symbol("command-completion");

/**
 * The cloud read the app makes before it sends a write: given the client's cloud call (answering the reply's data,
 * rejecting on any failure), answers the command sent in its place, the command itself where the read gives nothing
 * usable. @internal
 */
export type CommandCompletion = (
  cloud: (req: Extract<Command, { kind: "cloud-request" }>) => Promise<unknown>,
) => Promise<Command>;

/** Attach the cloud completion a write needs, without changing its enumerable transport intent. @internal */
export function completeCommand(command: Command, complete: CommandCompletion): Command {
  return Object.defineProperty(command, COMMAND_COMPLETION, { configurable: true, value: complete });
}

/** Read the cloud completion a write carries at the client boundary. @internal */
export function commandCompletion(command: Command): CommandCompletion | undefined {
  return (command as Command & { [COMMAND_COMPLETION]?: CommandCompletion })[COMMAND_COMPLETION];
}

/**
 * The raw value a write leaves under the param its member reads, which is what that param holds once the
 * device answers the write with success. @internal
 */
export interface CommandReflection {
  param: number;
  raw: string;
}

const COMMAND_REFLECTION = Symbol("command-reflection");

/** Attach the readback a write leaves on success, without changing its enumerable transport intent. @internal */
export function reflectCommand(command: Command, reflection: CommandReflection): Command {
  return Object.defineProperty(command, COMMAND_REFLECTION, { configurable: true, value: reflection });
}

/** Read the readback a write leaves on success at the client boundary. @internal */
export function commandReflection(command: Command): CommandReflection | undefined {
  return (command as Command & { [COMMAND_REFLECTION]?: CommandReflection })[COMMAND_REFLECTION];
}

/**
 * The command transport boundary. The client implements it (routing each {@link Command} `kind` to
 * P2P / Tuya). Capability modules receive a sink to emit intent through, staying transport-agnostic.
 */
/**
 * A decoded inbound "DP" TLV frame — the transport's parse of a device→app message, handed to the
 * capability layer so it can attribute MEANING to the tags without knowing the framing.
 *
 * The split follows the outbound direction, mirrored: a capability supplies opaque `cmdCode` + tagged
 * fields and the transport frames them; inbound, the transport unwraps the envelope and validates the
 * frame, and the capability decides what each tag means. Neither side needs the other's half — which is
 * the whole reason this type sits on the shared floor rather than in either layer.
 */
export interface DpInboundFrame {
  /** The envelope's dispatch id (`head.cmd`) — capability-owned vocabulary, forwarded verbatim. */
  envelopeCmd: number;
  /** The frame command (`cmdHi`/`cmdLo`), likewise forwarded without interpretation. */
  cmd: number;
  /** The status byte a response frame carries ahead of its TLVs; absent on an unsolicited report. */
  status?: number;
  /** The frame's TLV run, in wire order. */
  fields: ReadonlyArray<{ tag: number; value: Buffer }>;
}

/**
 * One top-level field of a payload decoded by a {@link RawDpCodec}, identified by its numeric position
 * in the message. `kind` reports how the value was encoded, not what it means: a variable- or
 * fixed-width integer arrives as `int`, and a length-delimited run — a string, a byte blob, or a nested
 * message — arrives as `bytes`, for the reader to interpret.
 */
export type RawDpField =
  { field: number; kind: "int"; value: bigint } | { field: number; kind: "bytes"; value: Buffer };

/**
 * Reader for the structured, base64-encoded values some device data points carry in place of a plain
 * scalar. Such a value is a length-prefixed field-and-value tree; this walks the tree and reports the
 * fields it finds, with no schema and no notion of which data point the value came from.
 *
 * The split mirrors {@link DpInboundFrame}: decoding a container is a technical job, naming its
 * contents is a semantic one. A capability receives a codec and asks for the field positions whose
 * meaning it knows, so neither half has to carry the other's knowledge.
 */
export interface RawDpCodec {
  /**
   * Decode a base64 payload to its top-level fields, or `undefined` when the value is not a
   * well-formed payload — a length prefix disagreeing with the body, an encoding this does not
   * recognise, or a string that is not base64 at all. The result is a whole field list or nothing,
   * never a partial read.
   */
  decode(value: string): readonly RawDpField[] | undefined;
  /** Read a length-delimited field's bytes as a nested field list, on the same terms as {@link decode}. */
  nested(value: Buffer): readonly RawDpField[] | undefined;
}

export interface CommandSink {
  dispatch(cmd: Command): Promise<void>;
}

/**
 * Inbound Tuya DP event contract — the transport parses the Tuya cloud DP read
 * (string-keyed object → numeric-keyed record) and delivers it through this interface. The
 * transport owns the parse; a capability owns the semantics (which DP id means what). Mirrors
 * {@link DpInboundFrame} for the AIoT MQTT path; the capability layer never names the Tuya framing.
 *
 * Routing note: outbound Tuya writes use the same `aiot-dp` {@link Command} kind as AIoT MQTT;
 * the facade distinguishes them by `dev.category === "eufy_home_tuya"` and routes to
 * `TuyaCommandRouter` accordingly — the capability layer stays transport-agnostic.
 */
export interface TuyaDpInbound {
  /**
   * Deliver a parsed DP event for `sn`. `dps` is numeric-keyed (converted from the wire's
   * string-keyed map). The client receives this, converts to `dpParams` strings, and delivers
   * via `decodeState({ source: "mqtt", dpParams })` so capability modules read Tuya values
   * through the same typed getters as AIoT reports.
   */
  onDps(sn: string, dps: Record<number, boolean | number | string>): void;
}

/** Elementary-stream video codec — eufy cameras stream H.264 or H.265. */
export type VideoCodec = "h264" | "h265" | "av1";

/**
 * One decoded video access unit, as Annex-B (H.264 or H.265).
 *
 * A WHOLE access unit, always: a station serves a unit larger than its chunk size as several frames, and
 * those are reassembled before delivery — so deciding anything per access unit (begin at a keyframe,
 * switch codec at a keyframe, count frames) operates on what it says it does. A unit the transport could
 * not complete is dropped rather than delivered short, because an access unit shorter than its own slice
 * headers promise decodes to no picture at all.
 */
export interface LiveVideoFrame {
  /**
   * The device's clock in Unix ms (u64), as it stamped the unit and unchecked; absent when the transport carries none.
   */
  sourceTimestamp?: number;
  /** True on an IDR — a unit a consumer may begin decoding at, never a continuation of an earlier one. */
  keyframe: boolean;
  /**
   * Frame geometry as the station's own frame header states it — {@link height} is the same field.
   *
   * A camera reconfigures its live source WITHIN one session, so these change between frames of one
   * stream, up to several times a minute, oscillating up and down a ladder rather than only climbing it;
   * others hold one geometry throughout. A change usually, but not always, arrives on a keyframe carrying
   * fresh parameter sets, so that is not a property to rely on.
   *
   * This is what the station REPORTED. The size a decoder will actually produce is stated by the
   * parameter sets, and a consumer is told it through {@link LiveStreamConsumer} rather than having to
   * retain these and diff every frame against them.
   */
  width: number;
  /** See {@link width} — the same field, and it moves with it. */
  height: number;
  /**
   * Codec of the elementary stream this access unit belongs to. Sniffed off the parameter sets on a
   * keyframe and carried on the delta frames that follow (a delta frame has no config to sniff).
   */
  codec: VideoCodec;
  /** Annex-B bytes (one or more NAL units, start-code prefixed). */
  data: Buffer;
}

/**
 * The coded video configuration a live source is producing — the codec, and the picture size a decoder
 * will produce from the parameter sets in force.
 *
 * The geometry is the CODED one, read out of the sequence parameter set and cropped by the offsets it
 * declares, not the geometry a frame header reports. The two mostly agree, but only one of them is the size
 * a decoder produces: 1080 is not a multiple of the 16-sample
 * macroblock, so a 1080p H.264 stream codes 1088 rows and crops 8 away, and the frame header is a report
 * about that rather than the definition of it.
 *
 * Where the parameter sets state no readable geometry — before a stream's first keyframe has carried any,
 * or from a set that cannot be parsed — the frame header's report is carried instead, so a configuration is
 * always present. The two are not distinguished in the payload: a configuration is acted on by comparing it
 * with the one already in use, and that comparison answers the same whichever half stated it.
 *
 * The header's report is carried as it reads, so where the header declares no geometry either the width and
 * height are `0`. A caller sizing a decoder from these treats a zero as "not yet stated" and waits for the
 * next announcement, which the first keyframe's parameter sets produce.
 *
 * A consequence worth knowing: the first announcements of a session can move from a header-derived
 * configuration to a parameter-set-derived one without the camera having reconfigured, because the sets
 * arrive with the first keyframe and the frames before it have only their headers.
 */
export interface LiveVideoConfig {
  codec: VideoCodec;
  width: number;
  height: number;
}

/** Video frame paired with its original SDK source-arrival time. */
export interface ReceivedVideoFrame {
  readonly frame: LiveVideoFrame;
  /** Wall-clock milliseconds when the shared source received the frame; preserved on replay. */
  readonly timestampMs: number;
}

/**
 * Elementary-stream audio codec of a {@link LiveAudioFrame}. Over P2P the station declares it per frame, unlike
 * video nothing is sniffed: the P2P frame header picks the frame's layout, and in it either that header or the
 * codec byte of the `CMD_AUDIO_FRAME` header names the codec. These are the three values
 * the v6 app accepts (`AudioReader.setAudioSpecificConfig`: 0 → `mp4a.40.2`, 2 → G.711 A-law,
 * 7 → `mp4a.40.39`); it fails the stream on anything else. Over RTC the app's decoder reads the frame: an ADTS sync
 * is `aac-lc`, anything else `aac-eld`.
 */
export type AudioCodec = "aac-lc" | "aac-eld" | "g711a";

/**
 * The codec a camera's speaker plays: over RTC the codec its live audio carries, else `aac-eld` on a camera whose speaker
 * plays it, `aac-lc` otherwise.
 */
export type TalkbackCodec = Extract<AudioCodec, "aac-lc" | "aac-eld">;

/**
 * One audio access unit, carrying the codec the station declared for it.
 *
 * Sample rate and channel count are absent for `aac-lc` and `g711a`: they are not on the wire, and the v6 app
 * assumes 16 kHz mono for every audio type rather than reading them. An `aac-lc` frame is one ADTS frame and
 * `g711a` is raw A-law. An `aac-eld` frame is one raw access unit with no transport framing, so it carries the
 * AudioSpecificConfig that decodes it.
 */
export type LiveAudioFrame =
  | {
      /** Codec declared in the frame header. */
      codec: "aac-lc" | "g711a";
      /** One ADTS frame for `aac-lc`, raw A-law samples for `g711a`. */
      data: Buffer;
      config?: undefined;
      /** The device's clock in Unix ms, the video's clock, when the transport carries it. */
      sourceTimestamp?: number;
    }
  | {
      /** Codec declared in the frame header. */
      codec: "aac-eld";
      /** One raw AAC-ELD access unit. */
      data: Buffer;
      /** AudioSpecificConfig (ISO/IEC 14496-3) that decodes `data`. */
      config: Buffer;
      /** The device's clock in Unix ms, the video's clock, when the transport carries it. */
      sourceTimestamp?: number;
    };

/**
 * One fragmented-MP4 (CMAF) output unit from the native muxer. `init` (the `ftyp`+`moov` init
 * segment) is present exactly once, on the first fragment; every fragment carries a `moof`+`mdat`
 * media segment in `data`. Structural (plain `Buffer`s) so it stays in core with no transport import.
 */
export interface MediaFragment {
  /** The init segment (`ftyp`+`moov`), present only on the first emitted fragment. */
  init?: Buffer;
  /** A media fragment (`moof`+`mdat`); may be empty on the init-only first emission. */
  data: Buffer;
  /** Whether this fragment opens on a keyframe (a valid CMAF segment boundary). */
  keyframe: boolean;
}

/**
 * A fragmented-MP4 recording owned by the caller. It is an async iterable for direct `for await`
 * consumption, and exposes the shared source's battery budget plus an explicit stop.
 */
export interface FragmentRecordingHandle extends AsyncIterable<MediaFragment> {
  /** Battery budget elapsed; call `notice.extend()` to keep the shared media session alive. */
  on(event: "budget", listener: (notice: StreamBudgetNotice) => void): this;
  /** End this recording and release its shared-source consumer. Idempotent. */
  stop(): void;
}

/**
 * Battery-budget notice for a live stream. Battery/solar cameras drain while streaming, so the source
 * bounds a continuous stream to a budget; when it elapses this fires and the host decides: call
 * {@link extend} to keep streaming (re-pushes the budget), or do nothing and the source auto-stops
 * after a short grace to protect the battery. Wired/mains cameras never emit this — they stream
 * unbounded.
 */
export interface StreamBudgetNotice {
  /** Milliseconds left to call {@link extend} before the source auto-stops. */
  graceMs: number;
  /** Re-push the budget by `ms` (default: another full budget), cancelling the pending auto-stop. */
  extend(ms?: number): void;
}

/**
 * One P2P session frame as a product's settings bundle sends it: the outer `cmd`, its body kind (`json1700`
 * `{commandType: subCmd, data: payload}`, `json1350` the `{account_id, cmd: subCmd, mChannel, mValue3, payload}`
 * envelope, `json` the payload as is, `native` the sender's fixed `layout`), and the header byte-14 `counter`
 * (`bump` or `current`). The payload carries `$channel`, `$userId`, `$now` and `$key` tokens.
 */
export interface SessionFrame {
  cmd?: number;
  subCmd?: number;
  body?: unknown;
  payload?: unknown;
  /** A `native` body's sender layout (`u32-ch`, `0x2db020`, 0x2d9cb4, 0x2da458). */
  layout?: number | string;
  mValue3?: number;
  counter?: string;
  /** The request window its bundle descriptor states (`timeout`, ms), within which the app's request must succeed. */
  timeoutMs?: number;
}

/**
 * The frames the app starts and stops a device's live view and talkback with, picked by its product and its
 * parent's connect type, and the device ability (cloud param 1103 of its parent, else its own; 0 unstated) the
 * app reads the media key form from: ECC from 128 up, or once the station's gateway info came as version 8.
 * No talkback frames where the product has none.
 */
export interface LiveFrames {
  start: SessionFrame;
  stop: SessionFrame;
  talkStart?: SessionFrame;
  talkStop?: SessionFrame;
  ability: number;
}

/**
 * The consumer-facing surface of a live stream — a STRUCTURAL subset of the concrete
 * `transport/p2p/LiveStream` (an EventEmitter), so the media contract can live in core without
 * importing transport. The concrete `LiveStream` is assignable to this.
 */
export interface LiveStreamHandle {
  start(): this;
  stop(): void;
  on(event: "video", listener: (frame: LiveVideoFrame) => void): this;
  on(event: "audio", listener: (frame: LiveAudioFrame) => void): this;
  on(event: "start" | "stop", listener: () => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  /** Battery-budget elapsed — extend to keep streaming or let it auto-stop (battery cameras only). */
  on(event: "budget", listener: (notice: StreamBudgetNotice) => void): this;
}

/**
 * One consumer's view of a live stream, carrying the flow control a sink needs to apply backpressure.
 *
 * A sink that cannot keep up calls {@link pause}, and the frames it would have received queue against a
 * bound instead of accumulating behind the sink. Crossing that bound drops the backlog and resynchronises
 * at the next IDR, so a sink that stays slow resumes on decodable media rather than replaying stale media.
 * {@link resume} stops the moment the sink pauses again, so the bound keeps applying to whatever is left.
 *
 * This is per consumer: pausing never stalls the shared source or any peer consumer.
 */
export interface LiveStreamConsumer extends LiveStreamHandle {
  /** True while this consumer is dropping frames after crossing its bound, waiting for the next IDR. */
  readonly awaitingKeyframe: boolean;
  /** Hold delivery — frames queue against the bound until {@link resume}. */
  pause(): void;
  /** Release delivery and hand over the queued backlog, stopping if the sink pauses again mid-drain. */
  resume(): void;
  /**
   * The coded configuration of the video that follows, announced immediately before the first frame
   * carrying it and again whenever it changes.
   *
   * A camera reconfigures its source repeatedly within one session, and an encoder opened for one geometry
   * cannot accept a frame of another — so a consumer adapting this source to a fixed output has to rebuild
   * on every change. Fires once per change rather than per frame, beginning with the first frame this
   * consumer receives, so a consumer holding media it has not been told the configuration of is not a state
   * it can reach.
   *
   * Per consumer, against what this consumer was last given: a mid-session join begins at its next live
   * keyframe, and a consumer crossing its queue bound resynchronises onto a later IDR. Each receives
   * the configuration of the media it is delivered, even when another consumer has already seen it.
   *
   * Only a consumer announces this, never a bare {@link LiveStreamHandle}: it is read from the parameter
   * sets a shared source watches every frame for, which the raw pull underneath it does not do. That is
   * also why the inherited events are restated here — a subtype may add an overload only by declaring the
   * whole set.
   */
  on(event: "video-config", listener: (config: LiveVideoConfig) => void): this;
  /** One whole video access unit — see {@link LiveVideoFrame}. */
  on(event: "video", listener: (frame: LiveVideoFrame) => void): this;
  /** One audio access unit, in the codec the station declared for it. */
  on(event: "audio", listener: (frame: LiveAudioFrame) => void): this;
  on(event: "start", listener: () => void): this;
  /** The stream is over. Carries the session's {@link P2PCloseReason} when the P2P session closing ended it. */
  on(event: "stop", listener: (reason?: P2PCloseReason) => void): this;
  /** Why this consumer's stream is over, including a warm-up that never produced a keyframe. */
  on(event: "error", listener: (err: Error) => void): this;
  /** Battery-budget elapsed — extend to keep streaming or let it auto-stop (battery cameras only). */
  on(event: "budget", listener: (notice: StreamBudgetNotice) => void): this;
}

/**
 * What a media call tells the shared pull it may be the one to OPEN.
 *
 * Every egress on a device joins ONE shared pull, and whichever asks for it first is the call that builds
 * it — so these are settings any egress may have to supply, and none can change once consumers are
 * attached. An egress that omits one is not opting out of it; it is leaving the choice to whichever call
 * got there first, which is why every egress accepts them rather than only the ones they read like.
 */
/**
 * How a caller abandons ONE media call, without touching the shared pull other callers hold.
 *
 * Acquiring media can wait a long time before it can succeed or fail: a station has to connect, a level-2
 * key has to be negotiated or given up on, and a camera has to produce a keyframe — twenty seconds
 * and more on a battery camera.
 *
 * Aborting settles the call with an `AbortError` and gives back whatever it had taken, so a pull nothing
 * else holds is released rather than left running for a caller that has gone. It never disturbs a pull
 * another consumer is attached to: this abandons a call, not a stream.
 *
 * Separate from {@link SharedSourceHints} on purpose. Those describe the pull a call may open and are
 * fixed for everyone who joins it; this belongs to one call and to nobody else.
 */
export interface AbortableCall {
  signal?: AbortSignal;
}

export interface SharedSourceHints {
  /**
   * Power source, a runtime device fact (`"battery"` incl. solar, or `"wired"`) — never a device-family
   * trait. `"wired"` streams unbounded; `"battery"` bounds a continuous stream to a budget, after which
   * the handle's `budget` notice offers an extension.
   */
  powered?: "wired" | "battery";
  /**
   * Seconds of already-captured media the pull retains for a later drain; `0`, absent, non-finite,
   * negative, and windows longer than 2,147,483,647 ms retain none.
   *
   * Retention costs memory on every frame and only a caller knows whether anything will drain it, so it
   * is never assumed. Media can only be retained while the pull is running, so a window answers "what did
   * the camera capture just before this" only for a pull something already opened.
   */
  preBufferSeconds?: number;
  /**
   * The live start's `entryType`, the app's `LiveTypeAndroid` value: 0 (default) is its plain player; 1-11 its setup
   * screens (1 Hotspot, 2 StandingPosition, 3 CruisePreview, 4 Privacy, 5 PanTiltSpeedSetting, 6 NoPackageAreaSetting,
   * 7 NoPackageThingSetting, 8 LandscapeMode, 9 SignalTest, 10 OutSightDetection, 11 PrivacyPerspective). Only the
   * products whose bundle forwards it send it.
   */
  entryType?: number;
  /**
   * The lens to stream alone, one of the camera's `views()`, as the app's single-lens player does; absent streams every
   * lens, as its live page does. A route with no single-lens start refuses it.
   */
  view?: number;
}

/** A voice clip a device can play, held on the device or in the cloud. */
export interface VoiceClip {
  /** The clip's `voice_id`. */
  voiceId: number;
  /** Human-readable label, e.g. "Please leave it at the door". */
  name: string;
  /**
   * On-device audio path, e.g. `/system/snd//QuickReply_1.snd` or `/user/quick_respone_diy//QuickReply_5.aac`, or the
   * cloud's link for a clip the cloud lists; empty when the source names neither.
   */
  path: string;
  /** `false` = predefined/eufy-shipped (`/system/snd/`, or the cloud's `voice_type` 0); `true` = user-recorded. */
  custom: boolean;
}

/**
 * The **media / device-query boundary** — the second transport, for operations that RETURN data (a
 * still, a live stream, a recording, a P2P request/reply query). The client implements it (P2P media
 * plumbing); capability modules call it without knowing the protocol. Bound to one device serial, so
 * methods take none. `p2pQuery` is a GENERIC request/reply primitive (transport only). Optional
 * because an unbound model has no live client (hence `?.` at the call site).
 */
export interface MediaProvider {
  /**
   * Return the latest validated push thumbnail retained in memory. This passive operation performs no
   * network, storage, P2P, live-media, or transcoding work at call time. It rejects with
   * {@link StoredSnapshotUnavailableError} when no image is retained. Optional because cache ownership
   * and capability binding belong to the client.
   */
  snapshotStored?(): Promise<Buffer>;
  /**
   * A fresh still decoded from a short live burst.
   *
   * `width`/`height` describe the RETURNED IMAGE, read back out of it rather than taken from the stream's
   * frame header: the header states the geometry at capture start, and a camera whose stream reconfigures
   * mid-burst leaves it contradicting the bytes — which a caller sizing a buffer or caching by resolution
   * cannot detect short of parsing the JPEG itself.
   *
   * Rejects with {@link LiveSnapshotUnavailableError}, whose {@link LiveSnapshotUnavailableError.retryable}
   * says whether another attempt could succeed.
   *
   * Carries {@link SharedSourceHints} for the reason stated there: a still polled on an idle camera is
   * routinely the call that OPENS the shared pull, so it decides the power budget and the retained window
   * for every egress that joins later.
   */
  snapshotLive(
    opts?: {
      timeoutMs?: number;
      collectMs?: number;
      skipKeyframes?: number;
    } & SharedSourceHints &
      AbortableCall,
  ): Promise<{
    jpeg: Buffer;
    width: number;
    height: number;
    /**
     * Present and `true` only when these bytes are the RETAINED still rather than a fresh capture.
     *
     * A live still is refused while a sibling camera on the same station is being watched, because one
     * session serves one camera at a time and the live view is the picture someone is looking at. Answering
     * the retained still there answers the call instead of failing it, and this says the bytes are not
     * current. Absent means freshly captured.
     */
    retained?: true;
  }>;
  /**
   * Open a managed live stream.
   *
   * Every camera behind a station streams over the station's one session; each handle receives only the frames
   * the station tagged for ITS camera.
   *
   * @example
   * ```ts
   * const stream = await cam.live?.();
   * stream?.on("video", (frame) => sink.write(frame.data)); // Annex-B
   * stream?.stop(); // detach this consumer
   * ```
   */
  live(opts?: SharedSourceHints & AbortableCall & Record<string, unknown>): Promise<LiveStreamConsumer>;
  /**
   * Record `seconds` of video → an mp4/h264 buffer.
   *
   * Opens its OWN pull rather than joining the shared source, so it costs a second stream on a camera that
   * is already streaming. {@link recordFragments} is a shared consumer like every other egress.
   *
   * Always settles: it resolves once the requested window has elapsed — with the run the camera actually
   * delivered inside it, which a camera that goes quiet mid-clip makes shorter than asked — and rejects when
   * the pull fails or ends before that window is up, or when no keyframe arrives to start the clip at.
   */
  record(seconds: number, opts?: { timeoutMs?: number; skipKeyframes?: number }): Promise<Buffer>;
  /**
   * Open a video-only `node:stream` Readable over a shared source consumer — raw Annex-B bytes
   * (default) or `objectMode` {@link LiveVideoFrame}s. With objectMode and arrivalTime, it yields
   * {@link ReceivedVideoFrame} envelopes whose original source-arrival time survives retained replay.
   * Raw mode ignores arrivalTime. Audio is available separately through {@link live} or muxed through
   * {@link recordFragments}; it is never interleaved into raw video. The caller owns the Readable's
   * lifetime, and destroying it releases the shared pull. On a battery-budgeted source the Readable
   * emits a `budget` event with a {@link StreamBudgetNotice}; unless `extend()` is called within its
   * grace, the Readable ends.
   */
  openReadable?(
    opts?: { objectMode?: boolean; arrivalTime?: boolean } & SharedSourceHints & AbortableCall,
  ): Promise<import("node:stream").Readable>;
  /**
   * Continuously record the live feed as fragmented-MP4 (CMAF). The caller-owned
   * {@link FragmentRecordingHandle} yields an init segment then keyframe-bounded media fragments,
   * emits battery-budget notices, and releases the shared pull on `stop`, `break`, or `return`.
   *
   * {@link SharedSourceHints.preBufferSeconds} does double duty here: it configures the retained window
   * when this call is the one that opens the pull, and it is the length this recording drains from a pull
   * that was already open. The drain opens on the newest keyframe at or before the window starts, so it
   * covers the request and exceeds it by however far back that keyframe sits.
   */
  recordFragments?(opts?: { fragmentSeconds?: number } & SharedSourceHints & AbortableCall): FragmentRecordingHandle;
  /**
   * Open the camera's **talkback** path — audio travelling from the host TO the device, the opposite
   * direction to everything else here. See {@link TalkbackHandle} for the accepted audio. Optional (an
   * unbound model has no client), and absent on a device whose talkback wire is unverified.
   */
  talkback?(opts?: { encoder?: AacEncoder } & SharedSourceHints): Promise<TalkbackHandle>;
  /**
   * Play one recorded event from its first frame or a seek time. The returned stream is started and carries
   * video and recorded audio. It ends on `stop()`, on abort and when the station's session ends.
   */
  playRecording?(opts: PlayRecordingOptions): Promise<LiveStreamHandle>;
  /**
   * Download one recording the camera's station stored, a standalone camera being its own station. `recording`
   * names it: the file name the station stores it under, without the folder or the extension. `cipherId` is the cipher the station names for it, and
   * `cipherUserId` the account its archive row states for it (`account`), without which the camera's own account
   * is asked; neither is read on a station that stores its recordings in the clear. `storagePath` is the full
   * path the station's `history_record_info` row names for it (`storage_path`): a HomeBase 3 with a drive
   * installed stores there rather than on internal storage, under the channel the camera had when it recorded. A
   * path that is not a camera folder's recording named `recording` rejects `invalid-recording`. Without it the
   * station's internal storage is asked. One download runs at a time per station. Without `sink` the recording
   * is collected whole and a transfer past 32 MiB rejects `incomplete`; with `sink` its streams go to the sink as
   * they decode, nothing is collected and no size bound applies, `timeoutMs` still bounding the transfer. Rejects
   * with {@link RecordingDownloadError}. Optional, and absent on a camera whose station's recording download is
   * unverified.
   */
  downloadRecording?(
    opts: {
      recording: string;
      cipherId: number;
      cipherUserId?: string;
      storagePath?: string;
      timeoutMs?: number;
      sink?: RecordingSink;
    } & AbortableCall,
  ): Promise<RecordingDownload>;
  /**
   * The voice clips the cloud keeps for this device. A cloud read: the device is neither reached nor woken.
   * @internal
   */
  voiceClips?(): Promise<VoiceClip[]>;
  /**
   * Generic P2P request/reply query: send a `SET_PAYLOAD` sub-command and resolve with the reply
   * frame's `payload` (the reply whose `cmd` echoes `subCmd`). Transport-only — the caller owns the
   * sub-command id and the reply shape (e.g. the doorbell's 6237 quick-response list).
   * @internal
   */
  p2pQuery?(
    subCmd: number,
    opts?: { timeoutMs?: number; payload?: Record<string, unknown> },
  ): Promise<Record<string, unknown>>;
  /**
   * Generic control-payload request/reply query: send a `CONTROL_PAYLOAD` (1700) `{commandType,data}`
   * and resolve with the correlated notify (`1351`) frame's `payload`. Distinct from {@link p2pQuery}'s
   * `SET_PAYLOAD` (1350) envelope — some queries ride the 1700 wrapper with a 1351 reply instead.
   * Transport-only; the caller owns the command id, request data, and reply shape. `match` narrows which reply
   * answers it, as the app's notify condition does for concurrent reads of one command.
   * @internal
   */
  p2pControlQuery?(
    param: number,
    data: Record<string, unknown>,
    opts?: { timeoutMs?: number; match?: (payload: Record<string, unknown>) => boolean },
  ): Promise<Record<string, unknown>>;
}

/**
 * An encoder that turns raw PCM into AAC-LC frames, supplied by the CALLER. The SDK ships none: an
 * `aac-lc` speaker plays AAC-LC 16 kHz mono, and every plausible encoder is either a native
 * dependency or an external process, both of which belong to the host rather than to a protocol SDK.
 * It is unnecessary where the audio is already AAC — see {@link TalkbackHandle}. A camera whose speaker
 * plays `aac-eld` refuses an encoder: a talkback opened with one is rejected before the speaker path opens.
 *
 * `encode` receives 16-bit little-endian mono PCM at 16 kHz and returns whole ADTS frames at the talkback's
 * {@link TalkbackHandle.channels}, zero or
 * more per call (an encoder buffers until it has a full 1024-sample block). `flush` drains a partial
 * trailing block; `close` releases whatever the encoder holds.
 */
export interface AacEncoder {
  encode(pcm: Buffer): Buffer[] | Promise<Buffer[]>;
  flush?(): Buffer[] | Promise<Buffer[]>;
  close?(): void;
}

/**
 * A live talkback session: audio pushed from the host to a camera's speaker, the mirror of
 * {@link LiveStreamHandle}'s inbound feed.
 *
 * Audio must be in the codec the camera's speaker plays, {@link TalkbackHandle.codec}:
 *
 *  - **`aac-lc`:** AAC-LC, 16 kHz, in ADTS frames of {@link TalkbackHandle.channels}, through `write` / `writable()`. Chunk boundaries are
 *    irrelevant; frames are recovered from the stream. With an {@link AacEncoder}, `write` takes 16-bit
 *    little-endian mono PCM at 16 kHz instead.
 *  - **`aac-eld`:** one raw AAC-ELD access unit with LD-SBR (16 kHz, mono, 512 samples) per `write`, or per
 *    object-mode `writable()` write; over RTC 480 samples. No encoder applies.
 *
 * An `aac-lc` stream at another rate or channel count is rejected rather than resampled. An `aac-eld` unit longer
 * than the device accepts is refused with an `error`.
 *
 * Frames are **paced** at their own playback rate (64 ms for `aac-lc`, 32 ms for `aac-eld`, 30 ms over RTC) rather than flushed as
 * fast as they arrive, so feeding a file plays it at speed instead of overrunning the device. A live source keeps
 * the queue near-empty and is unaffected.
 *
 * @example
 * ```ts
 * const talk = await cam.talkback!();
 * talk.on("error", (err) => console.error(err.message));
 * talk.on("finished", () => void talk.stop());
 * fs.createReadStream("greeting.aac").pipe(talk.writable());
 * ```
 */
export interface TalkbackHandle {
  /**
   * The codec this camera's speaker plays: over RTC the codec its live view's audio carries; else `aac-eld` on a camera
   * whose speaker plays it and whose stream on the same media session carries `aac-eld`; `aac-lc` otherwise, including
   * when that stream carries no audio. It decides what {@link write} and {@link writable} take.
   */
  readonly codec: TalkbackCodec;
  /** The channel count `aac-lc` audio must carry: 2 on a speaker that plays stereo, else 1. */
  readonly channels: 1 | 2;
  /**
   * Queue audio: ADTS frames or PCM for `aac-lc`, one access unit per call for `aac-eld`. Partial ADTS frames are
   * held.
   */
  write(chunk: Buffer): void;
  /**
   * A `node:stream` Writable over {@link write}, for piping a file or an encoder's stdout. Applies
   * backpressure while the pacing queue is full, so a fast source cannot outrun playback.
   */
  writable(): import("node:stream").Writable;
  /**
   * Declare the input finished, so a drained queue can report the clip complete. `writable()` calls
   * this from its `final`, so a piped source needs no explicit call; an imperative {@link write}
   * caller does. Writing after this is an `error`, not more audio — open a new talkback for a new clip.
   */
  end(): void;
  /** How many frames are still queued for the wire — `0` once everything written has reached it. */
  readonly pending: number;
  /** Close the path, dropping anything still queued. Idempotent. */
  stop(): Promise<void>;
  /**
   * The clip is complete: the input has ended (via {@link end} or the writable's `final`) AND every
   * queued frame has reached the wire. Fires once — the natural moment to {@link stop} a finite clip.
   *
   * This deliberately does NOT fire on a merely-empty queue. A realtime source keeps the queue near
   * empty by design, so "queue is empty" arrives after the very first frame and stopping on it would
   * cut the clip to one frame. {@link pending} is the instantaneous depth.
   */
  on(event: "finished", listener: () => void): this;
  /**
   * The path closed — either {@link stop} was called, or the media session it rides inside ended and
   * took it with it. It always fires exactly once, so it is a teardown hook rather than a signal that
   * something went wrong.
   */
  on(event: "stop", listener: () => void): this;
  /**
   * A frame the device would not play (wrong sample rate or channel count, or over its length limit),
   * an encoder failure, or an audio frame the device never acknowledged — the channel is ordered, so
   * an unacknowledged frame can stall playback behind it. Non-fatal: the session stays open.
   */
  on(event: "error", listener: (err: Error) => void): this;
  /**
   * Battery cameras only: the media session talkback rides inside has reached its power budget and
   * will auto-stop after the notice's grace period, taking the audio with it. Call `extend()` to keep
   * talking. Without a listener the session stops on schedule, which protects the battery.
   */
  on(event: "budget", listener: (notice: StreamBudgetNotice) => void): this;
}

/**
 * Decoded auto-lock settings, read off the device's settings reply (the response
 * tag map: `a1`=enabled, `a2`=delaySeconds, `a3`=isSchedule, `a4`/`a5`=schedule start/end). These are
 * the SAME fields `setAutoLock` already reads internally to preserve them on a write — this is that
 * read, exposed standalone with no write attached.
 */
export interface AutoLockSnapshot {
  /** Whether auto-lock is currently enabled. */
  enabled: boolean;
  /** Auto-lock delay, in seconds. */
  delaySeconds: number;
  /** Whether the schedule window is active. */
  isSchedule: boolean;
  /** Schedule start, `[hour, minute]` — read back verbatim, not independently validated. */
  scheduleStartTime: [number, number];
  /** Schedule end, `[hour, minute]` — read back verbatim, not independently validated. */
  scheduleEndTime: [number, number];
}

/**
 * A decrypted `ff09` reply: the device's status byte (`0` accepts a write) and its TLV fields by tag, numbered from
 * `0xa1`. A reply that lists records repeats their tags: `run` is every field in wire order, `fields` the last of
 * each tag.
 */
export interface Ff09Reply {
  status: number;
  fields: ReadonlyMap<number, Buffer>;
  run: DpInboundFrame["fields"];
}

/**
 * The **`ff09` request/reply boundary**: an `ff09` command whose decrypted reply is answered, which the
 * write-only {@link CommandSink} cannot do. `getAutoLockState` reads the settings (`GET_SETTINGS`, a query, not
 * a property the device broadcasts). `exchange` sends one command of any opcode from field values its caller
 * encodes, a write as well as a read, and answers the reply. Named for the frame family, the same way the
 * `ff09-*` {@link Command} kinds and {@link Ff09Identity} are: any device driven by that frame can grow a method
 * here, and what it carries is the frame's, not one capability's.
 *
 * Bound to one device serial (transport picked internally, P2P or MQTT, same as `CommandSink`), so the
 * methods take no identity args. Optional because an unbound model has no live client, and because only
 * `ff09`-family devices have one at all.
 *
 * A further `ff09` request/reply is another method here — not another injected provider.
 */
export interface Ff09SettingsReader {
  /** Read the device's current auto-lock settings via a live `GET_SETTINGS` round-trip. */
  getAutoLockState(): Promise<AutoLockSnapshot>;
  /**
   * Send one `ff09` command, `[A1 time][A2 account id]` then `fields` from `A3`, and answer its decrypted reply;
   * a refusal resolves with its status. Over the device's own transport, P2P under `apiCommand` or secure MQTT
   * under 1940.
   */
  exchange?(commandCode: number, apiCommand: number, fields: readonly Buffer[]): Promise<Ff09Reply>;
}

/** The cloud's record of one device's local users: the people it admits by its own credentials, such as a code. */
export interface DeviceUserDirectory {
  /** Create a local user named `nickName`; answers the 4-hex-digit short id the cloud assigns it. */
  addUser(nickName: string): Promise<string>;
  /** Record the keypad code the device stored as `passwordId` under `shortUserId`, with the cloud's `schedule` JSON. */
  savePassword(shortUserId: string, passwordId: string, schedule: string): Promise<void>;
  /** Remove the local user `shortUserId`'s record, and the passwords recorded under it. */
  deleteUser(shortUserId: string): Promise<void>;
}
