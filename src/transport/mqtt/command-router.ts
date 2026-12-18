/**
 * MQTT command router — the transport-side owner of the secure-MQTT command path: maps a
 * transport-neutral {@link Command} to its MQTT wire + envelope.
 * The MQTT sibling of `transport/p2p/command-router.ts`'s `P2PCommandRouter`.
 *
 * The MQTT-bound kinds are `ff09-*` (`ff09-actuate` — a single fire-and-forget frame; `ff09-autolock`
 * — a GET-then-SET read-modify-write) and `mqtt-dp`/`mqtt-dp-color`/`mqtt-dp-preset` (the `eufy_life` DP TLV writes
 * behind the T8L0x smart lights), routed here when a device's stack is MQTT (see {@link claimsDevice}).
 * A future command family (another frame, another protocol) is one more {@link dispatchCommand} branch
 * — nothing here is ff09-only by design.
 *
 * Layering: this module knows MQTT bytes; it does NOT know capabilities. Capability modules emit a
 * transport-neutral {@link Command}; the facade fans it out by `kind` + topology to this router or the
 * P2P one. This keeps transport free of any `model/` import — the capability↔transport decorrelation
 * invariant.
 *
 * Every security-device command (ff09) rides the facade's long-lived `eufy_security` stack
 * ({@link MqttRouterDeps.secureTransport}), as the app's one session; `eufy_life` DP and `aiot-dp` writes ride
 * their device's own stack.
 */
import { randomBytes } from "node:crypto";
import type { EufyDevice } from "../../core/types.js";
import type { Command, AutoLockSnapshot, DpInboundFrame, Ff09Reply } from "../../core/contracts.js";
import { noopLogger, type Logger } from "../../core/logger.js";
import { adminUserIdOf } from "../../core/member.js";
import type { MegaHttpClient } from "../http/mega-client.js";
import {
  buildFf09Frame,
  buildFf09QueryFrame,
  buildFf09AutolockSetFrame,
  buildFf09TlvFrame,
  buildFf09CommandFrame,
  decryptFf09Frame,
  parseFf09SettingsResponse,
  decodeFf09AutoLockSnapshot,
  ff09ReplyKeyTime,
  ff09TransferPayload,
  CMD_TRANSFER_PAYLOAD,
  type Ff09CommandFrameInput,
  type Ff09Frame,
  type Ff09FrameInput,
  type Ff09TransferPayload,
} from "../ff09.js";
import type { SecureMqtt } from "./secure-mqtt.js";
import { mqttScopeFor, secureTopic, type MqttScope } from "./topics.js";
import { buildDpFrame, buildDpEnvelope, nextMsgSeq, parseDpMessage } from "./dp-codec.js";
import { dpPresetFields, dpLevelFields, type DpPresetSpec } from "../dp-preset.js";
import { dpColorFields } from "./dp-color.js";
import { buildCleanDpEnvelope } from "./clean-codec.js";

/**
 * The ff09 command topic — always the `eufy_security` scope, regardless of the device's own category
 * (garage/standalone lock records aren't necessarily `eufy_security`-categorized, but this is the one
 * topic that accepts `head.cmd:9` commands).
 */
export function ff09MqttTopic(pn: string, sn: string): string {
  return `cmd/eufy_security/${pn}/${sn}/req`;
}

/**
 * The MQTT `ff09-actuate` builder input — the same fields as {@link Ff09FrameInput} minus `omitUserFields`
 * (the actuate path always carries full user attribution), with `username`/`shortUserId` made **required**
 * (the frame builder allows omitting them only under `omitUserFields`, which this path never sets).
 * Derived from `Ff09FrameInput` so the shared fields (`engage`/`adminUserId`/`deviceSn`/`unixTime`/
 * `nonce`/`seqNum`) can't drift.
 */
export type Ff09TransInput = Omit<Ff09FrameInput, "omitUserFields" | "username" | "shortUserId"> & {
  username: string;
  shortUserId: string;
};

/** `sendRequestWithJson`'s `SecurityMqttPayloadInfo`: the descriptor's `cmd` and its JSON `payload`. */
export interface MqttJsonTrans {
  cmd: number;
  account_id: "";
  payload: unknown;
  mValue3: 0;
  mChannel: 0;
}

/** The inner `trans` object (before base64) — `{cmd:1940, account_id:"", payload:{apiCommand:1940,…}, …}`. */
export interface Ff09Trans {
  cmd: number;
  account_id: string;
  mChannel: number;
  mValue3: number;
  payload: Ff09TransferPayload;
}

/** The envelope's `account_id`, as esiotkit's `doPublish` sets it: the record's `member.admin_user_id`, else `""`. */
const publishAccountId = (dev: EufyDevice): string => adminUserIdOf(dev.raw) ?? "";

/**
 * Wrap a built ff09 frame in the MQTT `trans` envelope as the app's MQTT channel builds it: `cmd` and the
 * payload's `apiCommand` both `TRANSFER_PAYLOAD` (1940), `account_id` empty, `mValue3`/`mChannel` 0.
 */
function toFf09Trans(frame: Ff09Frame, apiCommand: number = CMD_TRANSFER_PAYLOAD): Ff09Trans {
  const payload = { ...ff09TransferPayload(frame), apiCommand };
  return { cmd: CMD_TRANSFER_PAYLOAD, account_id: "", payload, mValue3: 0, mChannel: 0 };
}

/**
 * Build the ff09 actuate command as the inner `trans` object. `engage` only flips the ff09 frame's
 * internal `A3` byte; the `apiCommand` comes from the frame builder (see `transport/ff09.ts`).
 */
export function buildFf09Trans(input: Ff09TransInput): Ff09Trans {
  return toFf09Trans(
    buildFf09Frame({
      engage: input.engage,
      adminUserId: input.adminUserId,
      deviceSn: input.deviceSn,
      username: input.username,
      shortUserId: input.shortUserId,
      unixTime: input.unixTime,
      nonce: input.nonce,
      seqNum: input.seqNum,
    }),
  );
}

/**
 * Build the settings **GET** command as the inner `trans` object. Same `{cmd:1940,…}` envelope shape as
 * {@link buildFf09Trans}, a narrower ff09 frame (no user-attribution fields — see `transport/ff09.ts`).
 */
function buildFf09QueryTrans(input: {
  adminUserId: string;
  deviceSn: string;
  unixTime?: number;
  nonce?: number;
  seqNum?: number;
}): Ff09Trans {
  return toFf09Trans(buildFf09QueryFrame(input));
}

/**
 * The shape of a GET-settings `/res` reply — NOT the normal command-ack envelope
 * ({@link buildFf09Trans}'s `{cmd,mChannel,mValue3,payload:{apiCommand,lock_payload,seq_num,time}}}`).
 * The device replies with just `{cmd:1940, payload:{dev_sn, lock_payload, time}}`, where `time` is a
 * **hex string** (not decimal) equal to the keyTime of the GET that triggered it — matched back to the
 * query's `time` to survive interleaved traffic. See `transport/ff09.ts`'s module doc. `time`'s
 * type is `string | number`: a hex string on the wire, but a decimal is also accepted in case a
 * future firmware / a different lock family sends it that way (the P2P sibling `sendFf09Autolock` is
 * defensive the same way), rather than silently discarding a numeric reply as "not a match".
 */
interface Ff09SettingsResponseTrans {
  cmd: number;
  payload: { dev_sn: string; lock_payload: string; time: string | number };
}

/**
 * Parse a `SecureMqtt` `"message"` event's `raw` field as a {@link Ff09SettingsResponseTrans}, or
 * `undefined` if it doesn't match (e.g. some other message on the same subscription).
 *
 * `raw` is only ONE unwrap deep — `SecureMqtt` JSON-parses the outer MQTT payload bytes into
 * `{head, payload}`, where `payload` is itself a JSON **string** (`'{"trans":"<base64>"}'`, per a live
 * capture of a real GET-settings reply). Reaching the actual `{cmd, payload:{dev_sn,...}}` object needs
 * TWO more steps this function does internally: `JSON.parse(raw.payload)` to reach `{trans}`, then
 * base64-decode + `JSON.parse` that `trans` string. Deliberately defensive throughout — `raw` is
 * unstructured by construction, and a malformed/unrelated message must resolve to `undefined`, never
 * throw, so the caller's message-listener loop keeps waiting instead of crashing.
 */
function parseFf09SettingsResponseTrans(
  t: { cmd?: unknown; payload?: unknown } | undefined,
): Ff09SettingsResponseTrans | undefined {
  const p = t?.payload as Record<string, unknown> | undefined;
  if (
    !t ||
    typeof t.cmd !== "number" ||
    !p ||
    typeof p.dev_sn !== "string" ||
    typeof p.lock_payload !== "string" ||
    (typeof p.time !== "string" && typeof p.time !== "number")
  )
    return undefined;
  return { cmd: t.cmd, payload: { dev_sn: p.dev_sn, lock_payload: p.lock_payload, time: p.time } };
}

/** A lock's `ff09` frame on its `/res` topic as a {@link DpInboundFrame}, `head.cmd` its envelope: see {@link decodeFf09Notify}. */
export function parseFf09Notify(raw: unknown, dev: EufyDevice): DpInboundFrame | undefined {
  return decodeFf09Notify(transOf(raw), Number((raw as { head?: { cmd?: unknown } }).head?.cmd), dev);
}

/**
 * A 1940 trans as a {@link DpInboundFrame}: the MQTT `/res` trans, or the JSON of a P2P frame, which carries the same
 * `{dev_sn, lock_payload, time}`. Decrypted with its own `time` as the key time, `cmd` its opcode
 * (`lock_payload[14:18] & 0x7ff`), then its status byte and TLVs. `undefined` on any other message, or a frame that
 * fails to decrypt under `dev`'s admin id.
 */
export function decodeFf09Notify(
  trans: { cmd?: unknown; payload?: unknown } | undefined,
  envelopeCmd: number,
  dev: EufyDevice,
): DpInboundFrame | undefined {
  const reply = parseFf09SettingsResponseTrans(trans);
  const keyTime = reply && ff09ReplyKeyTime(reply.payload.time);
  if (reply?.cmd !== CMD_TRANSFER_PAYLOAD || keyTime === undefined) return undefined;
  const lockPayload = reply.payload.lock_payload;
  let frame: Ff09Reply;
  try {
    const plain = decryptFf09Frame({
      lockPayload,
      keyTime,
      adminUserId: adminUserIdOf(dev.raw) ?? "",
      deviceSn: dev.sn,
    });
    frame = parseFf09SettingsResponse(plain);
  } catch {
    return undefined;
  }
  const { status, fields } = frame;
  return {
    envelopeCmd,
    cmd: parseInt(lockPayload.slice(14, 18), 16) & 0x7ff,
    status,
    fields: [...fields].map(([tag, value]) => ({ tag, value })),
  };
}

/** A message's decoded `trans` (`raw.payload` JSON → base64 `trans` → JSON) with a numeric `cmd`, else `undefined`. */
function transOf(raw: unknown): { cmd: number; payload?: Record<string, unknown> } | undefined {
  const outerPayload = (raw as Record<string, unknown> | undefined)?.payload;
  if (typeof outerPayload !== "string") return undefined;
  try {
    const transB64 = (JSON.parse(outerPayload) as Record<string, unknown>).trans;
    if (typeof transB64 !== "string") return undefined;
    const obj = JSON.parse(Buffer.from(transB64, "base64").toString("utf-8")) as Record<string, unknown> | null;
    if (typeof obj?.cmd !== "number") return undefined;
    const payload =
      obj.payload && typeof obj.payload === "object" ? (obj.payload as Record<string, unknown>) : undefined;
    return { cmd: obj.cmd, payload };
  } catch {
    return undefined;
  }
}

/**
 * Build the `{head, payload}` envelope a ff09 command publishes to {@link ff09MqttTopic} — `head.cmd:9`,
 * `payload` = `{account_id, device_sn, trans: base64(trans), data:"", update_data:"", method:""}`. `timestamp`/`sessId`/`seed` are
 * injectable for deterministic tests; default to fresh/random.
 */
export function buildFf09MqttEnvelope(input: {
  trans: Ff09Trans | MqttJsonTrans;
  clientId: string;
  accountId: string;
  deviceSn: string;
  timestamp?: number;
  sessId?: string;
  seed?: string;
  /** `head.cmd`, the descriptor's `mqttCmdCode`; 9 by default. */
  cmd?: number;
  /** The descriptor's `needAck`: `cmd_status` 1, or 2 when false. */
  needAck?: boolean;
  /** `sendRequestWithJson`'s two passes on the serialised trans: `\\"` → `"`, then `\\\\"` → `"`. */
  unescape?: boolean;
}): string {
  const json = JSON.stringify(input.trans);
  const trans = input.unescape ? json.replaceAll('\\"', '"').replaceAll('\\\\"', '"') : json;
  const transB64 = Buffer.from(trans, "utf-8").toString("base64");
  const payload = JSON.stringify({
    account_id: input.accountId,
    device_sn: input.deviceSn,
    trans: transB64,
    data: "",
    update_data: "",
    method: "",
  });
  const head = {
    version: "1.0.0.1",
    client_id: input.clientId,
    sess_id: input.sessId ?? randomBytes(2).toString("hex"),
    msg_seq: nextMsgSeq(),
    seed: input.seed ?? randomBytes(16).toString("hex"),
    timestamp: input.timestamp ?? Math.floor(Date.now() / 1000),
    // `needAck ? 1 : 2`, and a lock descriptor states no `needAck`: the app's default, 1 (`MqttRequest`).
    cmd_status: input.needAck === false ? 2 : 1,
    cmd: input.cmd ?? 9,
    sign_code: 0,
  };
  return JSON.stringify({ head, payload });
}

/**
 * The envelope the lock's own MQTT settings service publishes: `{head, payload}`, `payload` = `{account_id,
 * device_sn, trans: base64(trans)}` and nothing else, `cmd_status` 2 (no ack asked).
 */
function lockServiceEnvelope(
  clientId: string,
  accountId: string,
  deviceSn: string,
  cmd: number,
  trans: unknown,
): string {
  const head = {
    version: "1.0.0.1",
    client_id: clientId,
    sess_id: randomBytes(2).toString("hex"),
    msg_seq: nextMsgSeq(),
    seed: randomBytes(16).toString("hex"),
    timestamp: Math.floor(Date.now() / 1000),
    cmd_status: 2,
    cmd,
    sign_code: 0,
  };
  const transB64 = Buffer.from(JSON.stringify(trans), "utf-8").toString("base64");
  return JSON.stringify({
    head,
    payload: JSON.stringify({ account_id: accountId, device_sn: deviceSn, trans: transB64 }),
  });
}

/** The lock device types the app puts on its ZX broker rather than on the security certificate's. */
const ZX_MQTT_DEVICE_TYPES = [51, 53, 54, 58, 180, 184];

/**
 * The facade-side dependencies the router needs. It owns the command wire logic, but defers device-list access + lifecycle event fan-out to the client (which owns
 * the typed EventEmitter).
 */
export interface MqttRouterDeps {
  mega: MegaHttpClient;
  /** Diagnostics sink. Omit for silence. */
  logger?: Logger;
  /** Current (already-loaded) device list. */
  listDevices: () => EufyDevice[];
  /** Load the device list if it isn't loaded yet (delegates to the client's getDevices). */
  ensureDevices: () => Promise<void>;
  /** A command delivery/actuation ack — the client re-emits it as the `commandAck` event. */
  onCommandAck: (info: Record<string, unknown>) => void;
  onError: (err: Error) => void;
  /**
   * The user id a lock's `mqtt-dp` frame embeds for `dev` — the owning member's `admin_user_id` (or the
   * session user id). Injected because it needs session state the transport doesn't hold; the router
   * treats it opaquely.
   */
  resolveAccountId?: (dev: EufyDevice) => string;
  /**
   * Resolve a gallery `lightId` to its serializable effect definition — a thin wrapper over the HTTP
   * effect catalog the client owns (so the transport never imports HTTP). Injected; required to route
   * `mqtt-dp-preset`.
   */
  resolvePreset?: (lightId: number) => Promise<DpPresetSpec>;
  /**
   * The facade's persistent stack for one credential scope: `eufy_security` for every ff09 command, as the app's one
   * session, and a light's or clean-line device's own scope for its DP writes.
   */
  secureTransport?: (scope: MqttScope) => Promise<SecureMqtt>;
}

/**
 * A settings field the lock's read leaves out, as the app's read parser yields it and its settings write then sends
 * it: a time empty, `a2`/`aa` (u16) and any other byte zero. The C33 reports no `b4` door-state check, for one.
 */
const absentSettingsField = (tag: number): Buffer =>
  Buffer.alloc(
    [0xa4, 0xa5, 0xb0, 0xb1, 0xb6, 0xb7, 0xbe, 0xbf].includes(tag) ? 0 : tag === 0xa2 || tag === 0xaa ? 2 : 1,
  );

export class MqttCommandRouter {
  private readonly deps: MqttRouterDeps;
  private readonly logger: Logger;
  /**
   * The last `seq_num` sent per serial, as the app's `SecuritySeqNumManager` and `ESLSeqNumManager` keep it: a serial
   * with none sent counts from the current unix seconds.
   */
  private readonly seqNums = new Map<string, number>();
  constructor(deps: MqttRouterDeps) {
    this.deps = deps;
    this.logger = deps.logger ?? noopLogger;
  }

  /** `trans` carrying this device's next `seq_num`. */
  private sequenced(sn: string, trans: Ff09Trans): Ff09Trans {
    const seq = (this.seqNums.get(sn) ?? Math.floor(Date.now() / 1000)) + 1;
    this.seqNums.set(sn, seq);
    return { ...trans, payload: { ...trans.payload, seq_num: seq } };
  }

  /**
   * Whether this transport stack drives `dev`'s `ff09-*` commands — a **eufy-cloud device**
   * (`api === "mega"`) with NO usable P2P endpoint (empty `p2p_did`): a standalone lock/garage (T85D0),
   * an appliance, and so on. A standalone video lock also takes its `ff09` frames on this stack, although its
   * P2P endpoint keeps it unclaimed here. Named positively by the plane it drives rather than "anything without a
   * P2P id", so a device on another cloud (a printer, `api === "ankermake"`) is claimed by NEITHER this
   * stack nor {@link P2PCommandRouter.claimsDevice} instead of falling onto the eufy MQTT plane. (See
   * P2P's `claimsDevice` for why the endpoint, not the `realtime` tag, is the routing fact.)
   */
  static claimsDevice(dev: EufyDevice): boolean {
    return dev.api === "mega" && !(typeof dev.p2pDid === "string" && dev.p2pDid.length > 0);
  }

  /**
   * Route a transport-neutral {@link Command} to the secure-MQTT wire — the MQTT half of the command
   * sink. The `ff09-actuate`/`ff09-autolock` (a lock/garage without a P2P endpoint, or a standalone video lock)
   * and `mqtt-dp`/`mqtt-dp-color`/`mqtt-dp-preset` (`eufy_life` lights) kinds reach here (the facade fans everything else to the P2P router); any
   * other kind is a routing bug, so fail loud rather than resolve as a silent success. Answers `true` where the app
   * counts the write done: an answer that is not a failure ({@link MqttCommandRouter.answer}), or a publish that asks
   * no ack; `false` for a timeout, a failure, or a publish whose ack is not read.
   */
  async dispatchCommand(sn: string, cmd: Command): Promise<boolean> {
    switch (cmd.kind) {
      case "ff09-actuate":
        return this.dispatchFf09Actuate(sn, cmd);
      case "ff09-autolock":
        return this.dispatchFf09Autolock(sn, cmd);
      case "mqtt-dp":
        return this.dispatchMqttDp(sn, cmd);
      case "mqtt-json":
        return this.dispatchMqttJson(sn, cmd);
      case "mqtt-dp-preset":
        return this.dispatchDpPreset(sn, cmd);
      case "mqtt-dp-color":
        return this.dispatchDpColor(sn, cmd);
      case "aiot-dp":
        return this.dispatchAiotDp(sn, cmd);
      default:
        // Any other kind is a routing bug (the facade routes those to P2P): fail loud.
        throw new Error(
          `MqttCommandRouter received an unroutable command (${cmd.kind}) for ${sn} — the facade sink should ` +
            `only route ff09-actuate/ff09-autolock/aiot-dp here`,
        );
    }
  }

  /**
   * Resolve a serial to its loaded device record (loading the device list if needed). A lock of a device type the
   * app drives on its separate ZX broker (`ssl://security-mqtt[-eu].eufylife.com:8789`, user/password login) is
   * refused: that broker is not this one, and the app never puts those locks on the security certificate.
   */
  private async deviceFor(sn: string): Promise<EufyDevice> {
    if (!this.deps.listDevices().length) await this.deps.ensureDevices();
    const dev = this.deps.listDevices().find((d) => d.sn === sn);
    if (!dev) throw new Error(`device ${sn} not found`);
    const type = (dev.raw as { device_type?: number } | undefined)?.device_type;
    if (type !== undefined && ZX_MQTT_DEVICE_TYPES.includes(type)) {
      throw new Error(
        `device ${sn} (device type ${type}) rides the app's ZX MQTT broker, which this SDK does not speak`,
      );
    }
    return dev;
  }

  /**
   * The record with `model` set to the product number its topics name, as the app's `snToPn`: `device_new_pn`,
   * else the serial ({@link pnFromSerial}), never `device_model` (a C30 reports `T85D0C` and answers only on `T85D0`).
   */
  private async pnDeviceFor(sn: string): Promise<EufyDevice> {
    return await this.withPn(await this.deviceFor(sn));
  }

  /** `dev` with `model` set to the product number its topics name ({@link pnDeviceFor}). */
  async withPn(dev: EufyDevice): Promise<EufyDevice> {
    const sn = dev.sn;
    const pn = (dev.raw as { device_new_pn?: unknown } | undefined)?.device_new_pn;
    return { ...dev, model: typeof pn === "string" && pn ? pn : await this.pnFromSerial(sn) };
  }

  /**
   * `get_pn_by_sn` answers per serial, kept like the app's `DevicePnCache`: a failed or empty answer is not kept, so
   * the next command asks again. The promise is kept, so commands racing on a serial share one call.
   */
  private readonly cloudPn = new Map<string, Promise<string>>();

  /**
   * The app's `snToPn` past `device_new_pn` (`CoreSnKtxKt.snToPn`): a serial of 6 characters or fewer is its own
   * product number; else the app's prefix rules, a product number already given as is, then the cloud's
   * `get_pn_by_sn`, and an empty answer takes the serial's first five characters.
   */
  private async pnFromSerial(sn: string): Promise<string> {
    if (sn.length <= 6) return sn;
    const ruled = serialPn(sn);
    if (ruled !== undefined) return ruled;
    let pn = this.cloudPn.get(sn);
    if (!pn) {
      pn = this.deps.mega.getPnBySn(sn).catch(() => "");
      this.cloudPn.set(sn, pn);
    }
    const answer = await pn;
    if (!answer) this.cloudPn.delete(sn);
    return answer || sn.slice(0, 5);
  }

  /** The facade's stack for `scope` ({@link MqttRouterDeps.secureTransport}). Throws if it isn't wired. */
  private async secureMqtt(scope: MqttScope): Promise<SecureMqtt> {
    if (!this.deps.secureTransport) throw new Error(`${scope} over MQTT: secureTransport dependency not wired`);
    return await this.deps.secureTransport(scope);
  }

  /**
   * How long {@link dispatchFf09Actuate} waits for the device's `/res` **delivery ack** before giving up: the
   * `timeout` every lock bundle's MQTT descriptor states, 15 s.
   */
  private static readonly FF09_ACK_TIMEOUT_MS = 15_000;

  /**
   * Publish `envelope()` to `topic` and wait `timeoutMs` for the answer `match` picks, sending again up to `retries`
   * times while none comes, as the app's `MqttDelegate.sendForRawResponse` does with the descriptor's `retryCount`
   * (none stated: sent once). The wait is armed before each publish.
   */
  private async request<T>(
    mqtt: SecureMqtt,
    topic: string,
    envelope: () => string,
    match: (m: { topic?: string; raw?: unknown }) => T | undefined,
    timeoutMs: number,
    retries = 0,
  ): Promise<T | undefined> {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const answer = this.waitForMqttMessage(mqtt, match, timeoutMs);
      await mqtt.publish(topic, envelope(), { qos: 1 });
      const got = await answer;
      if (got !== undefined) return got;
    }
    return undefined;
  }

  /**
   * Whether `m` is `sn`'s answer to a `head.cmd` of `mqttCmdCode`: on its `leg` topic (`res`, a light's `app/res`),
   * `head.cmd` one below, as the app matches.
   */
  private static isReply(m: { topic?: string; raw?: unknown }, sn: string, mqttCmdCode: number, leg = "res"): boolean {
    return (
      !!m.topic?.endsWith(`/${sn}/${leg}`) && (m.raw as { head?: { cmd?: unknown } })?.head?.cmd === mqttCmdCode - 1
    );
  }

  /**
   * `sn`'s answer to `mqttCmdCode` as the app's raw MQTT response reads it: `true` for success, `false` for a
   * `head.cmd_status` from 4 to 9 (a failure), `undefined` for a message that is not the answer.
   */
  private static answer(
    m: { topic?: string; raw?: unknown },
    sn: string,
    mqttCmdCode: number,
    leg = "res",
  ): boolean | undefined {
    if (!MqttCommandRouter.isReply(m, sn, mqttCmdCode, leg)) return undefined;
    const status = (m.raw as { head?: { cmd_status?: unknown } }).head?.cmd_status;
    return !(typeof status === "number" && status >= 4 && status <= 9);
  }

  /**
   * Shared "arm a listener, resolve on the first matching message, else time out" scaffold —
   * {@link dispatchFf09Actuate}'s ack wait and {@link dispatchFf09Autolock}'s GET-reply/SET-ack waits
   * are all one instance of this pattern (differing only in `match`), so it's factored here instead of
   * three near-identical inline `new Promise(...)` blocks. `match` returns the extracted value once a
   * message satisfies it, or `undefined` to keep waiting; the returned promise resolves `undefined` on
   * timeout with no unhandled listener left behind either way.
   */
  private waitForMqttMessage<T>(
    mqtt: SecureMqtt,
    match: (m: { topic?: string; raw?: unknown }) => T | undefined,
    timeoutMs: number,
  ): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve) => {
      const onMessage = (m: { topic?: string; raw?: unknown }): void => {
        const result = match(m);
        if (result === undefined) return;
        cleanup();
        resolve(result);
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        mqtt.off("message", onMessage);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(undefined);
      }, timeoutMs);
      timer.unref?.();
      mqtt.on("message", onMessage);
    });
  }

  /**
   * The `ff09-actuate` intent handler over MQTT: sends one lock or unlock frame to the device.
   * Builds the same `ff09` frame the P2P lock uses (`transport/ff09.ts`), wraps it in the MQTT `trans`
   * envelope (`buildFf09Trans`/`buildFf09MqttEnvelope`, this module), and publishes to `cmd/eufy_security/{pn}/{sn}/req`
   * on the security stack.
   * `cmd.engage` maps straight to the frame's direction byte (`true`=lock/close, `false`=unlock/open) — no inversion.
   *
   * **What the `/res` reply actually means — a delivery ack, NOT "motion complete".** It answers within
   * seconds, well before a garage door finishes its travel — so this is the device saying "I received the command", not "I finished moving". That's
   * why {@link FF09_ACK_TIMEOUT_MS} is one fixed, short window shared by every ff09 device regardless of
   * its actuator's physical speed: it's timing a network round-trip, not a door. (There is currently no
   * signal at all for actuation completion — that would need a different source, e.g. the device's own
   * state push — so this method never throws on a missing ack: it reports the delivery via the `commandAck`
   * event and answers whether the device answered with success.)
   *
   * Subscribes to the reply topic BEFORE publishing and waits for the actual message event (or the
   * timeout) rather than a blind sleep, so a reply arriving anywhere in that window is never missed —
   * unlike a fixed-sleep-then-teardown, where a late reply arrives after the subscription is already gone.
   */
  private async dispatchFf09Actuate(sn: string, cmd: Extract<Command, { kind: "ff09-actuate" }>): Promise<boolean> {
    const dev = await this.pnDeviceFor(sn);
    const trans = this.sequenced(
      sn,
      buildFf09Trans({
        engage: cmd.engage,
        adminUserId: cmd.adminUserId,
        deviceSn: cmd.deviceSn,
        username: cmd.username,
        shortUserId: cmd.shortUserId,
      }),
    );

    const mqtt = await this.secureMqtt("eufy_security");
    const reply = await this.request(
      mqtt,
      ff09MqttTopic(dev.model, sn),
      () => buildFf09MqttEnvelope({ trans, clientId: mqtt.id, accountId: cmd.adminUserId, deviceSn: sn }),
      (m) => MqttCommandRouter.answer(m, sn, 9),
      MqttCommandRouter.FF09_ACK_TIMEOUT_MS,
    );
    const acked = reply !== undefined;
    this.deps.onCommandAck({ sn, kind: "ff09-actuate", acked });
    if (!acked) {
      this.logger.debug(
        `dispatchFf09Actuate(${sn}): no /res within ${MqttCommandRouter.FF09_ACK_TIMEOUT_MS}ms — ` +
          `the broker accepted the publish (QoS 1 PUBACK), but that's delivery-to-broker, not ` +
          `delivery-to-device; unclear whether the device ever saw it`,
      );
    }
    return reply === true;
  }

  /**
   * The `ff09-autolock` intent handler over MQTT — read-modify-write a lock's auto-lock setting.
   * Unlike {@link dispatchFf09Actuate} (one
   * fire-and-forget frame), this is a GET then a SET:
   *
   *  1. Publish a settings GET query ({@link buildFf09QueryTrans}), then wait for the device's `/res`
   *     reply — NOT the generic "any /res" ack {@link dispatchFf09Actuate} accepts, but specifically a
   *     message matching {@link parseFf09SettingsResponseTrans}'s shape whose `time` (hex string,
   *     parsed as the keyTime) equals the GET's own `time`, so unrelated traffic on the same
   *     subscription can't be mistaken for the reply. **No reply within the timeout throws** — unlike
   *     lock/unlock, this is a genuine precondition (we need the device's live `A7`/`A8`/delay values
   *     to preserve them), not a fire-and-forget actuation, so silently guess-writing would be worse
   *     than failing loud.
   *  2+3. Decrypt the reply, preserve the current delay (`a2`) + `A7`/`A8` passthrough values (`a4`/
   *     `a5`), and build the SET frame that changes only `A4`=`cmd.enabled` / `A5`=`cmd.delaySeconds`
   *     (or the just-read delay if omitted) — the decrypt→read→rebuild is shared with the P2P sibling in
   *     `transport/ff09.ts`'s {@link buildFf09AutolockSetFrame}; here it's wrapped in the MQTT `trans`
   *     envelope and published. Its ack follows the same fire-and-forget device-scoped `/res` convention
   *     as {@link dispatchFf09Actuate} —
   *     there's no captured evidence of a distinct SET-ack shape to match more strictly against. This
   *     listener is armed fresh (topic-only match, no keyTime correlation like step 1's), so in theory a
   *     REDELIVERED copy of the already-consumed GET reply (QoS-1 retransmit) could latch it early —
   *     telemetry-only (the call resolves either way; `setAcked` only affects a debug log line), so left
   *     as-is rather than adding keyTime correlation this ack doesn't otherwise need.
   */
  private async dispatchFf09Autolock(sn: string, cmd: Extract<Command, { kind: "ff09-autolock" }>): Promise<boolean> {
    const dev = await this.pnDeviceFor(sn);

    const mqtt = await this.secureMqtt("eufy_security");
    const topic = ff09MqttTopic(dev.model, sn);

    // ── 1. GET current settings, matched back by keyTime (shared with getAutoLockState — see helper). ──
    const getReply = await this.awaitFf09Reply(mqtt, topic, sn, cmd);

    // ── 2+3. Decrypt the reply, preserve A7/A8 + delay, build the SET frame (shared with the P2P
    //         sibling — see buildFf09AutolockSetFrame), then wrap it in the MQTT trans envelope. ──
    const setTrans = this.sequenced(
      sn,
      toFf09Trans(
        buildFf09AutolockSetFrame({
          lockPayload: getReply.lockPayload,
          keyTime: getReply.keyTime,
          adminUserId: cmd.adminUserId,
          deviceSn: cmd.deviceSn,
          enabled: cmd.enabled,
          delaySeconds: cmd.delaySeconds,
        }),
      ),
    );
    const setReply = await this.request(
      mqtt,
      topic,
      () => buildFf09MqttEnvelope({ trans: setTrans, clientId: mqtt.id, accountId: cmd.adminUserId, deviceSn: sn }),
      (m) => MqttCommandRouter.answer(m, sn, 9),
      MqttCommandRouter.FF09_ACK_TIMEOUT_MS,
    );
    const setAcked = setReply !== undefined;
    this.deps.onCommandAck({ sn, kind: "ff09-autolock", getAcked: true, acked: setAcked });
    if (!setAcked) {
      this.logger.debug(
        `dispatchFf09Autolock(${sn}): settings GET succeeded but no SET /res within ` +
          `${MqttCommandRouter.FF09_ACK_TIMEOUT_MS}ms — broker accepted the publish, device receipt unclear`,
      );
    }
    return setReply === true;
  }

  /**
   * Shared publish-and-wait step behind {@link dispatchFf09Autolock} (which reads to preserve A7/A8
   * across a write), {@link getAutoLockState} (which reads for its own sake) and {@link exchangeFf09} —
   * extracted so they don't drift on the keyTime matching. Publishes `queryTrans`, the settings GET unless
   * given another frame, named `what` in the timeout error. Takes an already-connected+subscribed
   * `mqtt`/`topic`; connection lifecycle stays the caller's concern (the write path keeps the
   * connection open for a following SET, the read path closes right after). Throws if no matching
   * reply arrives within {@link FF09_ACK_TIMEOUT_MS}.
   */
  private async awaitFf09Reply(
    mqtt: SecureMqtt,
    topic: string,
    sn: string,
    cmd: { adminUserId: string; deviceSn: string },
    queryTrans = buildFf09QueryTrans({ adminUserId: cmd.adminUserId, deviceSn: cmd.deviceSn }),
    what = "settings GET",
  ): Promise<{ lockPayload: string; keyTime: number }> {
    queryTrans = this.sequenced(sn, queryTrans);
    const getReply = await this.request(
      mqtt,
      topic,
      () => buildFf09MqttEnvelope({ trans: queryTrans, clientId: mqtt.id, accountId: cmd.adminUserId, deviceSn: sn }),
      (m) => {
        if (!MqttCommandRouter.isReply(m, sn, 9)) return undefined;
        const reply = parseFf09SettingsResponseTrans(transOf(m.raw));
        if (!reply || reply.cmd !== CMD_TRANSFER_PAYLOAD) return undefined;
        const keyTime = ff09ReplyKeyTime(reply.payload.time);
        if (keyTime === undefined || keyTime !== queryTrans.payload.time) return undefined; // other traffic — keep waiting
        return { lockPayload: reply.payload.lock_payload, keyTime };
      },
      MqttCommandRouter.FF09_ACK_TIMEOUT_MS,
    );
    if (!getReply) {
      throw new Error(
        `awaitFf09Reply(${sn}): no ${what} reply within ${MqttCommandRouter.FF09_ACK_TIMEOUT_MS}ms on ` +
          `the eufy_security stack.`,
      );
    }
    return getReply;
  }

  /**
   * **Read a lock's current auto-lock settings over MQTT** — the `Ff09SettingsReader` implementation.
   * A pure GET, no SET: reuses {@link awaitFf09Reply}, then decrypts
   * + decodes fields `a1`-`a5` per `transport/ff09.ts`'s response tag map.
   */
  async getAutoLockState(
    sn: string,
    cmd: { adminUserId: string; deviceSn: string; lockService?: boolean },
  ): Promise<AutoLockSnapshot> {
    const dev = await this.pnDeviceFor(sn);
    if (cmd.lockService) return decodeFf09AutoLockSnapshot(parseFf09SettingsResponse(await this.lockServiceRead(dev)));
    const mqtt = await this.secureMqtt("eufy_security");
    const topic = ff09MqttTopic(dev.model, sn);
    const getReply = await this.awaitFf09Reply(mqtt, topic, sn, cmd);
    return decodeFf09AutoLockSnapshot(
      parseFf09SettingsResponse(
        decryptFf09Frame({
          lockPayload: getReply.lockPayload,
          keyTime: getReply.keyTime,
          adminUserId: cmd.adminUserId,
          deviceSn: cmd.deviceSn,
        }),
      ),
    );
  }

  /**
   * The `Ff09SettingsReader.exchange` implementation: one {@link buildFf09CommandFrame} frame, its reply matched by
   * keyTime ({@link awaitFf09Reply}) and answered decrypted.
   */
  async exchangeFf09(sn: string, req: Ff09CommandFrameInput): Promise<Ff09Reply> {
    const dev = await this.pnDeviceFor(sn);
    const mqtt = await this.secureMqtt("eufy_security");
    const trans = toFf09Trans(buildFf09CommandFrame(req), req.apiCommand);
    const what = `ff09 0x${req.commandCode.toString(16)}`;
    const reply = await this.awaitFf09Reply(mqtt, ff09MqttTopic(dev.model, sn), sn, req, trans, what);
    return parseFf09SettingsResponse(
      decryptFf09Frame({ ...reply, adminUserId: req.adminUserId, deviceSn: req.deviceSn }),
    );
  }

  /**
   * The user id a lock's `mqtt-dp` frame embeds, resolved by the injected {@link MqttRouterDeps.resolveAccountId};
   * `""` goes out as the app sends it. Throws if the resolver isn't wired.
   */
  private requireAccountId(dev: EufyDevice): string {
    if (!this.deps.resolveAccountId) throw new Error(`mqtt-dp for ${dev.sn}: resolveAccountId dependency not wired`);
    return this.deps.resolveAccountId(dev);
  }

  /** How long the app's light commands wait for the light's answer (their `timeout`, 15 s); none is resent. */
  private static readonly LIGHT_REPLY_TIMEOUT_MS = 15_000;

  /**
   * Send one `eufy_life` DP frame as the app's light commands do and wait for the light's answer. The frame's `a2`
   * is the signed-in user's own id, never the member's admin id. The answer arrives on `.../app/res` under
   * `head.cmd` one below, not a failure, carrying a frame whose command matches `cmdCode` in its low 11 bits
   * (`0x0A01` answers `0x0201`); its status byte fails nothing. A frame with the command's top bit set is one
   * package of a split answer, and only the last package (its first payload byte's two nibbles equal, the package
   * index reaching the count) ends the wait. `true` for that answer, `false` for a failure, `undefined` when none
   * comes.
   */
  private async publishDp(
    dev: EufyDevice,
    mqttCmdCode: number,
    cmdCode: number,
    fields: ReadonlyArray<{ tag: number; value: Buffer }>,
  ): Promise<boolean | undefined> {
    const frame = buildDpFrame(cmdCode, this.deps.mega.auth?.userId ?? "", fields);
    const mqtt = await this.secureMqtt(mqttScopeFor(dev));
    return this.request(
      mqtt,
      secureTopic(dev, "req"),
      () =>
        buildDpEnvelope({ clientId: mqtt.id, accountId: publishAccountId(dev), deviceSn: dev.sn, mqttCmdCode, frame }),
      (m) => {
        const answered = MqttCommandRouter.answer(m, dev.sn, mqttCmdCode, "app/res");
        if (answered === false) return false;
        const reply = answered ? parseDpMessage(m.raw) : undefined;
        if (!reply || (reply.cmd & 0x7ff) !== cmdCode) return undefined;
        const part = reply.fields[0]?.tag ?? 0;
        return !(reply.cmd & 0x8000) || (part < 0x80 && part >> 4 === (part & 15)) ? true : undefined;
      },
      MqttCommandRouter.LIGHT_REPLY_TIMEOUT_MS,
    );
  }

  /**
   * The `mqtt-dp` handler — a single `eufy_life` DP TLV write (on/off, brightness). The capability
   * supplies the opaque `mqttCmdCode`/`cmdCode` + already-tagged scalar `fields`; {@link publishDp} frames and sends it.
   */
  private async dispatchMqttDp(sn: string, cmd: Extract<Command, { kind: "mqtt-dp" }>): Promise<boolean> {
    const dev = await this.pnDeviceFor(sn);
    if (dev.category !== "eufy_life") return this.dispatchLockDp(sn, cmd);
    const reply = await this.publishDp(dev, cmd.mqttCmdCode, cmd.cmdCode, cmd.fields);
    this.deps.onCommandAck({ sn, kind: "mqtt-dp", cmdCode: cmd.cmdCode, acked: reply !== undefined });
    return reply === true;
  }

  /**
   * An `mqtt-dp` write to a security device (a lock), as the app's MQTT channel sends it: the bundle's TLV
   * in an `ff09` frame sealed with the lock key (unless the descriptor says otherwise), in the lock `trans`
   * envelope under `head.cmd = mqttCmdCode`, on the device's `eufy_security` topic.
   */
  private async dispatchLockDp(sn: string, cmd: Extract<Command, { kind: "mqtt-dp" }>): Promise<boolean> {
    const dev = await this.pnDeviceFor(sn);
    if (cmd.lockService) return this.lockServiceWrite(dev, cmd);
    const frame = buildFf09TlvFrame({
      cmdCode: cmd.cmdCode,
      fields: cmd.fields,
      userId: this.requireAccountId(dev),
      adminUserId: adminUserIdOf(dev.raw) ?? "",
      deviceSn: sn,
      encrypt: cmd.encrypt ?? true,
      subVersion: cmd.subVersion ?? 3,
      functionType: cmd.functionType ?? 2,
    });
    const trans = this.sequenced(sn, toFf09Trans(frame));
    const mqtt = await this.secureMqtt("eufy_security");
    const reply = await this.request(
      mqtt,
      ff09MqttTopic(dev.model, sn),
      () =>
        buildFf09MqttEnvelope({
          trans,
          clientId: mqtt.id,
          accountId: publishAccountId(dev),
          deviceSn: sn,
          cmd: cmd.mqttCmdCode,
        }),
      (m) => MqttCommandRouter.answer(m, sn, cmd.mqttCmdCode),
      (cmd.timeoutS ?? 5) * 1000,
      cmd.retryCount,
    );
    this.deps.onCommandAck({ sn, kind: "mqtt-dp", cmdCode: cmd.cmdCode, acked: reply !== undefined });
    return reply === true;
  }

  /**
   * A settings write as the lock's own MQTT settings service sends it: where `preserve` asks, a settings read first
   * (opcode 53 under apiCommand 6016) whose reply supplies those tags' bytes as the next fields (one it leaves out
   * as {@link absentSettingsField}), then the write under the command's `apiCommand`; each once, its answer awaited `timeoutS` ({@link lockServiceRequest}). Done on a
   * result code 0, the first byte of the answer.
   */
  private async lockServiceWrite(dev: EufyDevice, cmd: Extract<Command, { kind: "mqtt-dp" }>): Promise<boolean> {
    const timeoutMs = (cmd.timeoutS ?? 5) * 1000;
    let fields = cmd.fields;
    if (cmd.preserve) {
      const reply = parseFf09SettingsResponse(await this.lockServiceRead(dev, timeoutMs));
      const next = (fields.at(-1)?.tag ?? 0xa2) + 1;
      fields = [
        ...fields,
        ...cmd.preserve.map((t, i) => {
          const value = typeof t === "number" ? (reply.fields.get(t) ?? absentSettingsField(t)) : t;
          return { tag: next + i, value };
        }),
      ];
    }
    const answer = await this.lockServiceRequest(
      dev,
      { ...cmd, fields },
      cmd.apiCommand ?? CMD_TRANSFER_PAYLOAD,
      timeoutMs,
    );
    this.deps.onCommandAck({ sn: dev.sn, kind: "mqtt-dp", cmdCode: cmd.cmdCode, acked: answer !== undefined });
    return answer?.[0] === 0;
  }

  /** The lock's settings read through its own MQTT settings service: opcode 53 under apiCommand 6016; throws on no answer. */
  private async lockServiceRead(dev: EufyDevice, timeoutMs = 20_000): Promise<Buffer> {
    const read = { kind: "mqtt-dp", mqttCmdCode: 9, cmdCode: 53, fields: [] } as const;
    const answer = await this.lockServiceRequest(dev, read, 6016, timeoutMs);
    if (!answer) throw new Error(`lock service for ${dev.sn}: no settings read answer within ${timeoutMs}ms`);
    return answer;
  }

  /**
   * One `ff09` frame through the lock's own MQTT settings service: `{account_id, device_sn, trans}`, the trans
   * `{cmd 1940, mChannel 0, mValue3 0, payload {apiCommand, lock_payload, seq_num, time}}`, no ack asked, sent once.
   * The answer is `sn`'s `head.cmd` 8 trans of the same `cmd` whose frame carries the request's opcode and whose `time`
   * is the request's (a reply stating none is taken); its decrypted bytes, `undefined` when none comes.
   */
  private async lockServiceRequest(
    dev: EufyDevice,
    cmd: Extract<Command, { kind: "mqtt-dp" }>,
    apiCommand: number,
    timeoutMs: number,
  ): Promise<Buffer | undefined> {
    const sn = dev.sn;
    const adminUserId = adminUserIdOf(dev.raw) ?? "";
    const frame = buildFf09TlvFrame({
      cmdCode: cmd.cmdCode,
      fields: cmd.fields,
      userId: this.requireAccountId(dev),
      adminUserId,
      deviceSn: sn,
      encrypt: cmd.encrypt ?? true,
      subVersion: cmd.subVersion ?? 3,
      functionType: cmd.functionType ?? 2,
    });
    const { payload } = this.sequenced(sn, toFf09Trans(frame, apiCommand));
    const trans = { cmd: CMD_TRANSFER_PAYLOAD, mChannel: 0, mValue3: 0, payload };
    const mqtt = await this.secureMqtt("eufy_security");
    const envelope = () => lockServiceEnvelope(mqtt.id, publishAccountId(dev), sn, cmd.mqttCmdCode, trans);
    return this.request(
      mqtt,
      ff09MqttTopic(dev.model, sn),
      envelope,
      (m) => {
        if (!MqttCommandRouter.isReply(m, sn, cmd.mqttCmdCode)) return undefined;
        const reply = parseFf09SettingsResponseTrans(transOf(m.raw));
        if (reply?.cmd !== CMD_TRANSFER_PAYLOAD) return undefined;
        const keyTime = ff09ReplyKeyTime(reply.payload.time);
        const op = parseInt(reply.payload.lock_payload.slice(14, 18), 16) & 0x7ff;
        if (keyTime === undefined || op !== cmd.cmdCode || (keyTime > 0 && keyTime !== payload.time)) return undefined;
        try {
          return decryptFf09Frame({ lockPayload: reply.payload.lock_payload, keyTime, adminUserId, deviceSn: sn });
        } catch {
          return undefined;
        }
      },
      timeoutMs,
    );
  }

  /**
   * A `type: "json"` MQTT write, as the app's `sendRequestWithJson`: `{cmd, account_id: "", payload, mValue3: 0,
   * mChannel: 0}`, its escaped quotes undone, base64 in the security envelope under `head.cmd = mqttCmdCode` on the
   * device's `eufy_security` topic; no `ff09`, no seal. A reply is waited for (and the request sent again) when the
   * descriptor asks an ack.
   */
  private async dispatchMqttJson(sn: string, cmd: Extract<Command, { kind: "mqtt-json" }>): Promise<boolean> {
    const dev = await this.pnDeviceFor(sn);
    const mqtt = await this.secureMqtt("eufy_security");
    const topic = ff09MqttTopic(dev.model, sn);
    if (cmd.lockService) {
      const trans = { cmd: cmd.cmd, mChannel: 0, mValue3: 0, payload: cmd.payload };
      const result = await this.request(
        mqtt,
        topic,
        () => lockServiceEnvelope(mqtt.id, publishAccountId(dev), sn, cmd.mqttCmdCode, trans),
        (m) => {
          const t = MqttCommandRouter.isReply(m, sn, cmd.mqttCmdCode) ? transOf(m.raw) : undefined;
          return t?.cmd === cmd.cmd && typeof t.payload?.result === "number" ? t.payload.result : undefined;
        },
        (cmd.timeoutS ?? 5) * 1000,
      );
      this.deps.onCommandAck({ sn, kind: "mqtt-json", cmd: cmd.cmd, acked: result !== undefined });
      return result === 0;
    }
    const trans: MqttJsonTrans = { cmd: cmd.cmd, account_id: "", payload: cmd.payload, mValue3: 0, mChannel: 0 };
    const envelope = () =>
      buildFf09MqttEnvelope({
        trans,
        clientId: mqtt.id,
        accountId: publishAccountId(dev),
        deviceSn: sn,
        cmd: cmd.mqttCmdCode,
        needAck: cmd.needAck,
        unescape: true,
      });
    if (cmd.needAck === false) {
      await mqtt.publish(topic, envelope(), { qos: 1 });
      this.deps.onCommandAck({ sn, kind: "mqtt-json", cmd: cmd.cmd, acked: true });
      return true;
    }
    const reply = await this.request(
      mqtt,
      topic,
      envelope,
      (m) => MqttCommandRouter.answer(m, sn, cmd.mqttCmdCode),
      (cmd.timeoutS ?? 5) * 1000,
      cmd.retryCount,
    );
    this.deps.onCommandAck({ sn, kind: "mqtt-json", cmd: cmd.cmd, acked: reply !== undefined });
    return reply === true;
  }

  /** Serialize and send one semantic RGB DP action without changing configured brightness. */
  private async dispatchDpColor(sn: string, cmd: Extract<Command, { kind: "mqtt-dp-color" }>): Promise<boolean> {
    const dev = await this.pnDeviceFor(sn);
    const reply = await this.publishDp(dev, cmd.mqttCmdCode, cmd.cmdCode, dpColorFields(cmd));
    this.deps.onCommandAck({ sn, kind: "mqtt-dp-color", cmdCode: cmd.cmdCode, acked: reply !== undefined });
    return reply === true;
  }

  /**
   * The `aiot-dp` handler — a single DP write to a clean-line device (vacuum/mower): the AIoT envelope
   * ({@link buildCleanDpEnvelope}) published to the device's `cmd/eufy_home/{pn}/{sn}/req` topic over its own
   * stack. The app reads no reply: the write is done once the publish is delivered.
   */
  private async dispatchAiotDp(sn: string, cmd: Extract<Command, { kind: "aiot-dp" }>): Promise<boolean> {
    const dev = await this.pnDeviceFor(sn);
    // The clean line's account id: the record's admin id when it states one, else the signed-in user's own id.
    const uid = this.deps.mega.auth?.userId ?? "";
    const accountId = adminUserIdOf(dev.raw) || uid;
    const mqtt = await this.secureMqtt(mqttScopeFor(dev));
    const clientId = `android-${mqtt.appName ?? ""}-${uid}-eufy_android_${this.deps.mega.phoneModel}_${uid}`;
    const envelope = buildCleanDpEnvelope(accountId, sn, cmd.dp, cmd.value, { clientId });
    await mqtt.publish(secureTopic(dev, "req"), envelope, { qos: 1 });
    this.deps.onCommandAck({ sn, kind: "aiot-dp", dp: cmd.dp, acked: true });
    return true;
  }

  /**
   * The `mqtt-dp-preset` handler — select a gallery effect by catalog id. Resolves the effect's
   * layer definition via the injected {@link MqttRouterDeps.resolvePreset} (HTTP catalog, client-
   * owned), serializes it to the `0x020D` effect frame ({@link dpPresetFields}), and sends it;
   * if the catalog entry carries an overall brightness, sends the companion `0x0201` brightness frame
   * ({@link dpLevelFields}) right after, matching the app's two-frame effect apply. Done when both are answered.
   */
  private async dispatchDpPreset(sn: string, cmd: Extract<Command, { kind: "mqtt-dp-preset" }>): Promise<boolean> {
    if (!this.deps.resolvePreset) {
      throw new Error(`mqtt-dp-preset for ${sn}: resolvePreset dependency not wired`);
    }
    const dev = await this.pnDeviceFor(sn);
    const spec = await this.deps.resolvePreset(cmd.presetId);
    const replies = [await this.publishDp(dev, cmd.mqttCmdCode, cmd.cmdCode, dpPresetFields(spec))];
    if (typeof spec.brightness === "number") {
      replies.push(await this.publishDp(dev, cmd.mqttCmdCode, cmd.companionCmdCode, dpLevelFields(spec.brightness)));
    }
    this.deps.onCommandAck({ sn, kind: "mqtt-dp-preset", presetId: cmd.presetId, acked: !replies.includes(undefined) });
    return replies.every((r) => r === true);
  }
}

/** The product numbers `snToPn` returns as given. */
const PN_AS_IS = new Set([
  "T2276T",
  "T2080A",
  "T2261EV",
  "T2261A",
  "T2261B",
  "T2262A",
  "T2262EV",
  "T2262_77",
  "T2262B",
  "T2255D",
  "T2256D",
  "T2272D",
  "T2273D",
  "T2270D",
  "T2270",
  "T2254D",
  "T2272DS",
  "T2273DS",
  "T2253DS",
  "T2253D",
  "T2250DS",
  "T2250D",
  "T2292B",
  "T2880B",
  "T2801B",
]);

/** `snToPn`'s serial rules for a serial over 6 characters, `undefined` where it asks the cloud. */
export function serialPn(sn: string): string | undefined {
  const c7 = sn.charAt(6);
  if (sn.startsWith("T8W11P")) return "T8W11C";
  if (sn.startsWith("T8420")) return c7 === "6" ? "T8420X" : "T8420";
  if (sn.startsWith("T8520")) return c7 === "8" ? "T8510P" : c7 === "9" ? "T8520P" : "T8520";
  if (sn.startsWith("T2276T")) return "T2276T";
  if (sn.startsWith("T2080A")) return "T2080A";
  if (sn.startsWith("T8210")) return c7 === "8" ? "T8210C" : "T8210";
  if (sn.startsWith("T8410")) return c7 === "5" ? "T8410C" : "T8410";
  return PN_AS_IS.has(sn) ? sn : undefined;
}
