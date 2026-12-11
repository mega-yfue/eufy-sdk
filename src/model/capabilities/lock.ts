import { isBluetoothLock, isClassicWifiLock, isSmartDrop, isVideoSmartLock } from "../device-family.js";
import { DeviceType } from "../device-types.js";
import { asBool } from "../../core/util.js";
import { LockPushEvent } from "../push-events.js";
import { describeDevice } from "./access.js";
import { method, propertiesOf, provided, type Members, type Surface } from "./members.js";
import type { AvailabilityContext, CapabilityModule, CommandContext, InboundSignal } from "./types.js";
import type {
  Command,
  CommandSink,
  AutoLockSnapshot,
  DeviceUserDirectory,
  Ff09SettingsReader,
  MediaProvider,
} from "../../core/contracts.js";

/**
 * Setting-id selectors for the compact `ff09-setting-toggle` write — this capability's OWN wire
 * vocabulary, named not inlined per the capability wire-id convention, so `setRainMode`
 * below references `LOCK_SETTING_ID.RAIN_MODE` and this module's own spec can import it too, instead
 * of a bare `7` at either call site.
 *
 * Unlike a normal capability id (owned by exactly one layer, crossing into `transport/` only as an
 * opaque number), this value is a GENUINE duplicate of `transport/ff09.ts`'s `FF09_SETTING_ID.RAIN_MODE`
 * — the capability↔transport decorrelation rule (`model/` never imports `transport/`) leaves no way to
 * share one source of truth across the boundary, and no test can cross-check them without violating
 * that same rule (`guard:decorrelation` forbids any `transport/` import under `src/model`, including
 * tests). If a future capture revises this id, BOTH copies must be updated by hand.
 */
export const LOCK_SETTING_ID = {
  /** One-touch lock toggle. Structurally confirmed via the app's own JS (2026-07-18) — see the module doc. */
  ONE_TOUCH_LOCK: 1,
  /** Scramble-passcode toggle. Structurally confirmed via the app's own JS (2026-07-18) — see the module doc. */
  SCRAMBLE_PASSCODE: 3,
  /** Wifi-status toggle. Structurally confirmed via the app's own JS (2026-07-18) — see the module doc. */
  WIFI_STATUS: 5,
  /** Event-log-enable toggle. Structurally confirmed via the app's own JS (2026-07-18) — see the module doc. */
  ENABLE_LOG: 6,
  /** Rain Mode toggle on the T8531 video lock. Verified live 2026-07-18. */
  RAIN_MODE: 7,
  /** Privacy-mode toggle. Structurally confirmed via the app's own JS (2026-07-18) — see the module doc. */
  PRIVACY_MODE: 9,
  /** One-touch rear-lock toggle. Structurally confirmed via the app's own JS (2026-07-18) — see the module doc. */
  ONE_TOUCH_REAR_LOCK: 11,
} as const;

/**
 * Bound lock controls — the object returned by `dev.lock()`.
 *
 * Everything is DERIVED from `LOCK_MEMBERS`. `lock`/`unlock` drive every lock-family actuator over the
 * wire its family takes: the shared `ff09` frame on the T8531 video smart lock and the T85D0 garage door,
 * the T8530 video lock's own `set-payload`, the keyed-payload envelope on the classic Wi-Fi lock (the
 * `T8520`-range unit that never negotiates a session key), and the station's door-lock pass-through on the
 * Bluetooth lock. The setting toggles ride `ff09` only. Actuation and the toggles emit ONE transport-neutral
 * intent per wire (identity fields only, no wire bytes, no cipher, no routing key): the command sink routes P2P
 * vs MQTT by the device's topology, and the chosen transport's command router builds the frame + envelope and
 * re-resolves its own routing tail. `addPasscode` encodes its `ff09` field values itself and hands them to the
 * injected `Ff09SettingsReader.exchange`, which builds the frame, cipher and envelope around them and answers
 * the reply; the cloud's records go through the injected `DeviceUserDirectory`. The module names no transport.
 * Which pipe it is does not reach `dev.lock()` — its surface is identical either way, the same way
 * P2P-vs-cloud is hidden for live media.
 *
 * Classic Wi-Fi lock: `lock()` and `unlock()` are both confirmed on hardware — the bolt moved each way, the
 * device answered result code 0, and the cloud status followed. That device answers every command, so on it
 * the two reject on a refusal or an unanswered command as well as on missing identity.
 */
export type LockActions = Surface<typeof LOCK_MEMBERS>;

/** Native video-lock command vocabulary verified on T8530 attached to HomeBase 3; `ACTUATE` also behind a T8021. */
const VIDEO_LOCK_CMD = { ACTUATE: 1961, STATUS: 1955, NOTIFY: 1351 } as const;

/**
 * Opens a SmartDrop lid with `SET_PAYLOAD` 2100 at level 2, the only direction its wire has; the lid does not
 * open on the same frame at level 1.
 */
function openLid(ctx: CommandContext, sink: CommandSink): Promise<void> {
  return sink.dispatch({
    kind: "set-payload",
    cmd: 2100,
    payload: { isOpen: 1, userIndex: 0 },
    channel: ctx.channel,
    mValue3: 0,
    level2Sender: "set-payload",
  });
}

/**
 * The actuation intent, or a refusal naming what is missing. Identity is a genuine precondition — the
 * frame carries the member fields — and a generated "not a valid value" message would misreport it.
 *
 * The video lock's set-payload names the set-payload sender: a T8021 negotiates only its RSA cipher's
 * AES-128-ECB key and moves the bolt on the envelope sealed under it, while a HomeBase 3 seals it under the
 * AES-256-GCM key as before.
 */
function actuate(engage: boolean, ctx: CommandContext, sink: CommandSink): Promise<void> {
  if (!ctx.adminUserId || !ctx.shortUserId || (isVideoSmartLock(ctx) && !ctx.accountName)) {
    return Promise.reject(
      new Error(
        `lock: missing member identity (admin_user_id/short_user_id, and user name on video locks) [${describeDevice(ctx)}]`,
      ),
    );
  }
  if (isVideoSmartLock(ctx)) {
    return sink.dispatch({
      kind: "set-payload",
      cmd: VIDEO_LOCK_CMD.ACTUATE,
      channel: ctx.channel,
      mValue3: 0,
      payload: {
        shortUserId: ctx.shortUserId,
        slOperation: engage ? 1 : 0,
        userId: ctx.adminUserId,
        userName: ctx.accountName,
      },
      level2Sender: "set-payload",
    });
  }
  return sink.dispatch({
    kind: isClassicWifiLock(ctx)
      ? "keyed-payload-actuate"
      : isBluetoothLock(ctx)
        ? "doorlock-pass-through-actuate"
        : "ff09-actuate",
    engage,
    adminUserId: ctx.adminUserId,
    username: ctx.accountName ?? "",
    shortUserId: ctx.shortUserId,
    deviceSn: ctx.serial ?? "",
  });
}

/** The compact single-setting write (`ff09-setting-toggle`), or a refusal naming the missing identity. */
function settingToggle(settingId: number, name: string, enabled: boolean, ctx: CommandContext, sink: CommandSink) {
  if (!ctx.adminUserId) {
    return Promise.reject(new Error(`lock.${name}: missing member identity (admin_user_id) [${describeDevice(ctx)}]`));
  }
  return sink.dispatch({
    kind: "ff09-setting-toggle",
    adminUserId: ctx.adminUserId,
    deviceSn: ctx.serial ?? "",
    settingId,
    value: enabled,
  });
}

/**
 * Whether the device is reachable over P2P — the topology fact that decides which lock settings exist.
 * The compact toggles are only known on the P2P video lock; the MQTT garage door does not expose them in
 * the app, so offering them there would guess a frame shape that likely does not exist.
 */
const overP2p = (ctx: AvailabilityContext): boolean =>
  ctx.hasP2p === true && !isVideoSmartLock(ctx) && !isSmartDrop(ctx);

/**
 * Native actuation is verified only on the HomeBase 3 and T8021 routes; a SmartDrop lid opens only standalone
 * and never engages. Other lock families retain their controls.
 */
function actuationAvailable(ctx: CommandContext, engage: boolean): boolean {
  if (isSmartDrop(ctx)) return !engage && ctx.stationSerial === undefined;
  return (
    !isVideoSmartLock(ctx) ||
    ctx.stationSerial?.startsWith("T8030") === true ||
    ctx.stationSerial?.startsWith("T8021") === true
  );
}

/** Live status read; unknown states remain unknown and device refusals reject. */
async function refreshStatus(
  query: NonNullable<MediaProvider["p2pQuery"]>,
  timezone: string,
): Promise<boolean | undefined> {
  const payload = await query(VIDEO_LOCK_CMD.STATUS, {
    payload: { timezone },
  });
  if (payload.code !== 0) throw new Error(`lock.refreshStatus: device result ${String(payload.code)}`);
  return nativeState(payload.slState);
}

/** Only the two observed settled states carry a boolean. */
function nativeState(raw: unknown): boolean | undefined {
  if (raw === "3") return false;
  if (raw === "4") return true;
  return undefined;
}

/** Successful video-lock status reports, attributed by the resolved device type. */
function nativeReport(signal: InboundSignal): Record<string, unknown> | undefined {
  if (
    signal.source !== "p2p-frame" ||
    !isVideoSmartLock(signal) ||
    signal.commandId !== VIDEO_LOCK_CMD.NOTIFY ||
    signal.json?.cmd !== VIDEO_LOCK_CMD.STATUS
  )
    return undefined;
  const report = signal.json.payload as Record<string, unknown> | undefined;
  return report?.code === 0 ? report : undefined;
}

/**
 * The `ff09` opcodes that add a keypad code and read one back by its password id (QUERY_PW, the code in `a1`), and
 * the envelope `apiCommand` the app sends a C33's commands under.
 */
const ADD_PASSCODE = { code: 0x24, readBack: 0x27, apiCommand: 6012 } as const;

/** The cloud schedule the app records for a permanent code. */
const PERMANENT_SCHEDULE = JSON.stringify({
  startDate: 0,
  endDate: -1,
  timePeriodNum: 1,
  timePeriods: [{ periodic: 127, startTime: "0:0", endTime: "-1:-1" }],
});

/**
 * Add a permanent keypad code as the app does: the cloud creates the user and assigns its short id, the lock
 * stores the code under it and answers the code's password id in `a1`, and the cloud records that id in
 * upper-case hex. The frame's fields are the code in ASCII, user type `4`, start date `00000000`, end date
 * `ffffffff`, every weekday `7f`, `00:00` to no end time `ffff`, `0`, the name, the short id and validity `0`.
 * An add the lock does not answer in time is read back under the short id, the password id the lock answers an
 * add with: the code there completes the add. A failure after the user is created names it, and what the lock may
 * hold; a lock refusal leaves it holding no code, as the app does.
 */
async function addPasscode(
  users: DeviceUserDirectory,
  exchange: NonNullable<Ff09SettingsReader["exchange"]>,
  name: string,
  passcode: string,
): Promise<{ shortUserId: string; passwordId: string }> {
  if (!/^\d+$/.test(passcode)) throw new Error("lock.addPasscode: a passcode is digits only");
  const shortUserId = await users.addUser(name);
  const remains = `cloud user ${shortUserId} remains`;
  const passwordId = await exchange(ADD_PASSCODE.code, ADD_PASSCODE.apiCommand, [
    Buffer.from(passcode, "ascii"),
    Buffer.from([4]),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    Buffer.from([0x7f]),
    Buffer.from([0, 0]),
    Buffer.from([0xff, 0xff]),
    Buffer.from([0]),
    Buffer.from(name, "utf8"),
    Buffer.from(shortUserId, "hex"),
    Buffer.from([0]),
  ]).then(
    (reply) => {
      if (reply.status !== 0) throw new Error(`lock.addPasscode: device result ${reply.status} (${remains})`);
      const id = reply.fields.get(0xa1);
      if (id?.length !== 2) throw new Error(`lock.addPasscode: the reply carries no password id (${remains})`);
      return id.toString("hex").toUpperCase();
    },
    async (e: Error) => {
      const held = await exchange(ADD_PASSCODE.readBack, ADD_PASSCODE.apiCommand, [
        Buffer.from(shortUserId, "hex"),
      ]).catch(() => undefined);
      if (held?.status === 0 && held.fields.get(0xa1)?.toString("ascii") === passcode) return shortUserId.toUpperCase();
      const lock = held
        ? `holds no such code under ${shortUserId}`
        : `may hold it under ${shortUserId}, answering no read-back`;
      throw new Error(`lock.addPasscode: ${e.message}; the lock ${lock} (${remains})`, { cause: e });
    },
  );
  await users.savePassword(shortUserId, passwordId, PERMANENT_SCHEDULE).catch((e: Error) => {
    throw new Error(
      `lock.addPasscode: code ${passwordId} of user ${shortUserId} is on the lock, not in the cloud: ${e.message}`,
      { cause: e },
    );
  });
  return { shortUserId, passwordId };
}

/**
 * Whether the device speaks the `ff09` settings frames at all. The classic Wi-Fi lock actuates over its
 * own keyed envelope and never negotiates the session key those frames ride on, so a settings write
 * aimed at it can only time out — the members are withheld there rather than offered and failing. The
 * Bluetooth lock is withheld too: on the one unit tried, its T8021 bridge's session held only the set-payload
 * key, so the SDK refused the settings frame before sending it. Whether the lock would accept a settings frame
 * at all is untested.
 */
const speaksFf09Settings = (ctx: CommandContext): boolean =>
  !isClassicWifiLock(ctx) && !isBluetoothLock(ctx) && !isSmartDrop(ctx);

/**
 * Rain Mode's gate: the P2P video lock, and only a device that takes the `ff09` settings frame. Not the
 * LOCK_85V0: its description lists the switch, but the app's bundle builds no command for it.
 */
const rainModeAvailable = (ctx: CommandContext): boolean =>
  overP2p(ctx) && speaksFf09Settings(ctx) && ctx.deviceType !== DeviceType.LOCK_85V0;

/**
 * Every `lock` feature, declared once.
 *
 * The six toggles after `setRainMode` share its confirmed frame SHAPE and are grounded in the app's own
 * JS, but none has been captured against a real device — so each is `unverified`: DECLARED, so the
 * capability documents what the lock has, and NOT installed, because a fire-and-forget write that is
 * wrong looks exactly like success. A caller sees them as optional and learns at compile time that they
 * are not settable yet; promoting one is a single edit once a capture lands.
 *
 * They carry no `param`: a setting id is not a param id, nothing reports these back, and declaring one
 * would put a wire number where the schema expects a reported value.
 *
 * Exported but NOT published: each entry states its wire id and the evidence it was confirmed on,
 * which the reference site does not carry.
 * @internal
 */
export const LOCK_MEMBERS = {
  /**
   * The lock's own state, verified on param 6000: "4" = locked, "3" = unlocked.
   * `writtenElsewhere` points at the `lock`/`unlock` methods — a single `write` cannot express two
   * verbs that carry no value.
   */
  locked: {
    param: 6000,
    type: "bool",
    kind: "boolean",
    provenance: "verified",
    writtenElsewhere: true,
    coerce: (raw) => String(raw).trim() === "4",
    description: "Lock state, true=locked (verified: param 6000, 4=locked, 3=unlocked).",
  },
  /**
   * Cell charge as a percentage, on param 1101 or smart-lock param 6001. Named `battery`
   * within this capability rather than deferring to the `battery` capability: a lock resolves as a lock,
   * so the accessor is `dev.lock().battery`.
   */
  battery: {
    param: 1101,
    readAliases: [{ paramType: 6001 }],
    type: "number",
    unit: "%",
    kind: "percent",
    provenance: "verified",
    description: "Lock battery level 0-100 (verified: param 1101, alias 6001).",
  },

  /**
   * Lock the deadbolt/door. Resolves after sending, without confirming physical state — except on the
   * classic Wi-Fi lock, which answers: there it rejects on a device refusal or no reply as well.
   */
  lock: method(
    ({ ctx, sink }) =>
      (): Promise<void> =>
        actuate(true, ctx, sink),
    "Lock the deadbolt/door.",
    (ctx) => actuationAvailable(ctx, true),
  ),
  /**
   * Unlock the deadbolt/door, or open a SmartDrop lid. Resolves after sending, without confirming physical
   * state — except on the classic Wi-Fi lock, which answers: there it rejects on a device refusal or no
   * reply as well.
   */
  unlock: method(
    ({ ctx, sink }) =>
      (): Promise<void> =>
        isSmartDrop(ctx) ? openLid(ctx, sink) : actuate(false, ctx, sink),
    "Unlock the deadbolt/door.",
    (ctx) => actuationAvailable(ctx, false),
  ),

  /**
   * Read-modify-write the auto-lock setting: the transport GETs the device's current settings, changes
   * only `enabled` (+ `delaySeconds` if given — otherwise the current delay is preserved), and writes the
   * rest back verbatim. Works on both the T8531 video lock and the T85D0 garage/lock, which share the
   * identical settings frame; confirmed on-device in both directions on both families.
   *
   * **Unlike `lock`/`unlock` this can reject on a device TIMEOUT**, not just missing identity — the GET
   * step is a genuine precondition, so this one is not fire-and-forget.
   */
  setAutoLock: method(
    ({ ctx, sink }) =>
      (enabled: boolean, delaySeconds?: number): Promise<void> => {
        if (!ctx.adminUserId) {
          return Promise.reject(
            new Error(`lock.setAutoLock: missing member identity (admin_user_id) [${describeDevice(ctx)}]`),
          );
        }
        return sink.dispatch({
          kind: "ff09-autolock",
          adminUserId: ctx.adminUserId,
          deviceSn: ctx.serial ?? "",
          enabled,
          delaySeconds,
        });
      },
    "Read-modify-write the auto-lock setting, preserving the fields it does not change.",
    (ctx) => !isVideoSmartLock(ctx) && speaksFf09Settings(ctx),
  ),

  /**
   * Toggle Rain Mode — a pure blind write, unlike `setAutoLock`: the compact frame carries only this one
   * field, so there is no GET pass and it is fire-and-forget. Confirmed on-device end-to-end in both
   * directions, with the app UI reflecting the new state afterward. P2P video lock only.
   */
  setRainMode: method(
    ({ ctx, sink }) =>
      (enabled: boolean): Promise<void> =>
        settingToggle(LOCK_SETTING_ID.RAIN_MODE, "setRainMode", enabled, ctx, sink),
    "Toggle Rain Mode.",
    rainModeAvailable,
  ),

  /**
   * Lock the door by a single touch on the pad, with no code. First of the six compact toggles: all
   * `unverified` (frame shape read out of the app's JS, never captured), so no setter is installed and
   * `setOneTouchLock` lands optional on the surface — a caller learns at compile time. `writeOnly` too:
   * nothing reports the setting back, so there is no getter either.
   */
  oneTouchLock: {
    type: "bool",
    kind: "boolean",
    writeOnly: true,
    unverified: true,
    available: overP2p,
    provenance: "apk",
    description: "One-touch locking (setting-id 1). Wire shape confirmed in the app's own JS, NOT captured.",
    write: (v, ctx) => settingToggleCommand(LOCK_SETTING_ID.ONE_TOUCH_LOCK, v, ctx),
  },
  /**
   * Pad anti-shoulder-surfing: the lock asks for extra random digits around the real code so a watcher
   * cannot read it off worn keys. Same `unverified` + `writeOnly` + P2P-only standing as its five
   * siblings — declared so the capability documents the lock, not installed.
   */
  scramblePasscode: {
    type: "bool",
    kind: "boolean",
    writeOnly: true,
    unverified: true,
    available: overP2p,
    provenance: "apk",
    description:
      "Scramble the passcode entry pad (setting-id 3). Wire shape confirmed in the app's own JS, NOT captured.",
    write: (v, ctx) => settingToggleCommand(LOCK_SETTING_ID.SCRAMBLE_PASSCODE, v, ctx),
  },
  /**
   * Whether the lock reports its Wi-Fi status — a reporting toggle, not the radio itself, on the app's
   * own naming. Same `unverified` + `writeOnly` + P2P-only standing as its five siblings; treat the
   * meaning as the app's label until a capture pins the behaviour.
   */
  wifiStatus: {
    type: "bool",
    kind: "boolean",
    writeOnly: true,
    unverified: true,
    available: overP2p,
    provenance: "apk",
    description: "Wi-Fi status reporting (setting-id 5). Wire shape confirmed in the app's own JS, NOT captured.",
    write: (v, ctx) => settingToggleCommand(LOCK_SETTING_ID.WIFI_STATUS, v, ctx),
  },
  /**
   * Whether the lock records its own event history on-device. Same `unverified` + `writeOnly` +
   * P2P-only standing as its five siblings — the frame shape comes from the app's JS and has never been
   * driven against hardware.
   */
  logEnabled: {
    type: "bool",
    kind: "boolean",
    writeOnly: true,
    unverified: true,
    available: overP2p,
    provenance: "apk",
    description: "Event-log recording (setting-id 6). Wire shape confirmed in the app's own JS, NOT captured.",
    write: (v, ctx) => settingToggleCommand(LOCK_SETTING_ID.ENABLE_LOG, v, ctx),
  },
  /**
   * The lock's own privacy mode — unrelated to the camera capability's privacy burst, which is a
   * different device, a different wire and a different meaning. Same `unverified` + `writeOnly` +
   * P2P-only standing as its five siblings.
   */
  privacyMode: {
    type: "bool",
    kind: "boolean",
    writeOnly: true,
    unverified: true,
    available: overP2p,
    provenance: "apk",
    description: "Lock privacy mode (setting-id 9). Wire shape confirmed in the app's own JS, NOT captured.",
    write: (v, ctx) => settingToggleCommand(LOCK_SETTING_ID.PRIVACY_MODE, v, ctx),
  },
  /**
   * The rear-deadbolt counterpart to `oneTouchLock`, on a lock that has a second bolt — so a model with
   * one bolt has nothing for it to drive. Last of the six compact toggles and shares their standing
   * exactly: `unverified`, `writeOnly`, P2P-only, no setter installed.
   */
  oneTouchRearLock: {
    type: "bool",
    kind: "boolean",
    writeOnly: true,
    unverified: true,
    available: overP2p,
    provenance: "apk",
    description: "One-touch rear locking (setting-id 11). Wire shape confirmed in the app's own JS, NOT captured.",
    write: (v, ctx) => settingToggleCommand(LOCK_SETTING_ID.ONE_TOUCH_REAR_LOCK, v, ctx),
  },

  /** Add a permanent keypad code for a new user on a Smart Lock C33; answers its short id and password id. */
  addPasscode: provided(
    "deviceUsers",
    (users, { ctx, ff09Settings }) => {
      const exchange = ff09Settings?.exchange?.bind(ff09Settings);
      return ctx.deviceType === DeviceType.LOCK_85L0 && exchange
        ? (name: string, passcode: string) => addPasscode(users, exchange, name, passcode)
        : undefined;
    },
    "Add a permanent keypad passcode for a new user.",
  ),

  /** Read the current device-reported state; undefined means no settled locked/unlocked state. */
  refreshStatus: {
    ...provided(
      "media",
      (media, { ctx }) => {
        const query = media.p2pQuery?.bind(media);
        const timezone = ctx.timezone;
        return isVideoSmartLock(ctx) && timezone && query ? () => refreshStatus(query, timezone) : undefined;
      },
      "Read the current lock state from the device.",
    ),
    answers: true,
  },

  /**
   * Read the device's current auto-lock settings via a live `GET_SETTINGS` round-trip — the SAME read
   * `setAutoLock` does internally, exposed standalone with no write attached. Works over BOTH transports.
   * A genuine request/reply query, not a passive property, so it always talks to the device.
   *
   * `answers` for that reason: the returned snapshot IS the point, so it is not a control to offer even
   * though it takes no arguments — offering it as one would run a round-trip and discard the answer.
   */
  getAutoLockState: {
    ...provided(
      "ff09Settings",
      (f, { ctx }) =>
        isVideoSmartLock(ctx) || isSmartDrop(ctx) || isBluetoothLock(ctx)
          ? undefined
          : (): Promise<AutoLockSnapshot> => f.getAutoLockState(),
      "Read the current auto-lock settings via a live round-trip.",
    ),
    answers: true,
  },
} as const satisfies Members;

/**
 * The compact toggle as a `Command` for the member `write` path, which supplies no sink. Identity is
 * re-checked by the transport; a member write cannot carry a bespoke refusal, and these are all
 * `unverified` so none is installed today.
 */
function settingToggleCommand(settingId: number, enabled: boolean | number | string, ctx: CommandContext): Command {
  return {
    kind: "ff09-setting-toggle",
    adminUserId: ctx.adminUserId ?? "",
    deviceSn: ctx.serial ?? "",
    settingId,
    value: asBool(enabled),
  };
}
/**
 * The `locked` boolean a `lockState` push carries, derived from which `LockPushEvent` fired: the seven
 * `*_LOCK` actions (262..268) → `true`, the six `*_UNLOCK` actions (257..261 + 269) → `false`. The rest
 * of the 257..771 range — alarms, low-power, offline/online, OTA/status — is not a lock transition and
 * contributes no `locked` field, so a consumer reads state only from an event that actually carries one.
 */
function decodeLockTransition(signal: InboundSignal): Record<string, unknown> {
  if (signal.source !== "push" || signal.eventType === undefined) return {};
  const e = signal.eventType;
  if (e >= LockPushEvent.MANUAL_LOCK && e <= LockPushEvent.TEMPORARY_PW_LOCK) return { locked: true };
  const unlocked =
    (e >= LockPushEvent.MANUAL_UNLOCK && e <= LockPushEvent.APP_UNLOCK) || e === LockPushEvent.TEMPORARY_PW_UNLOCK;
  return unlocked ? { locked: false } : {};
}

/**
 * `lock` — smart lock. `locked` reports lock state via verified param 6000 (4=locked, 3=unlocked);
 * a device that reports no stable state param carries its transitions on the `lockState` event instead,
 * whose payload names the decoded `locked`.
 */
export const LOCK: CapabilityModule = {
  capability: "lock",
  description: "Smart-lock locked/unlocked state and battery.",
  members: LOCK_MEMBERS,
  properties: propertiesOf(LOCK_MEMBERS),
  decodeState(signal) {
    const report = nativeReport(signal);
    if (!report) return null;
    const params: Record<number, string> = {};
    if (nativeState(report.slState) !== undefined) params[6000] = String(report.slState);
    if (report.slBattery !== undefined) params[6001] = String(report.slBattery);
    return { params };
  },
  /**
   * The app offers a lock where the product's thing description lists `smart_lock_onoff_status`, video
   * locks and the SmartDrop lid included. Without a description, the lock codec or a reported 6000 is the
   * evidence. Never the device's name: that is what its owner typed.
   */
  detection: {
    detect: (record, codec) =>
      record.things
        ? "smart_lock_onoff_status" in record.things.properties
        : codec === "lock" || Object.hasOwn(record.params ?? {}, 6000),
  },
  // Inbound FCM lock events (LockPushEvent 257..771: (un)lock actions + alarms) → one "lockState", whose
  // payload carries a decoded `locked` boolean for the (un)lock actions (see decodeLockTransition).
  events: [{ source: "push", match: [257, 771], emit: "lockState", derive: decodeLockTransition }],
};
