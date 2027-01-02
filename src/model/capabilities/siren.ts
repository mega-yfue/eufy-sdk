import { asBool, coerceEnumValue, enumLabels, isStationSerial } from "../../core/util.js";
import { HOMEBASE_TYPES, isHomeBase } from "../device-family.js";
import { BATTERY_PARAM } from "./battery.js";
import { coercePercent, isCameraCodec, percentToLevel, setJson, setPayload, setStationScalar } from "./access.js";
import { bundled, thingRead, thingWrite } from "./bundle.js";
import { method, propertiesOf, type Members, type Surface } from "./members.js";
import type { AvailabilityContext, CapabilityModule, CommandContext } from "./types.js";
import { reflectCommand, type Command } from "../../core/contracts.js";

/**
 * The siren's **state-backed param ids** — each is a param the device reports (and some are also
 * writable). {@link SIREN_CMD} holds the HomeBase's own.
 */
export const SIREN_PARAM = {
  /** Whether the siren is sounding (app `APP_CMD_DEV_RING_STATUS`). 1 = sounding, 0 = silent. */
  RING_STATUS: 61008,
  /** Alarm volume as a device level (app `APP_CMD_SIREN_SENSOR_SET_ALARM_VOL`). See {@link SirenVolume}. */
  ALARM_VOLUME: 1825,
  /** Seconds an alarm sounds before stopping itself (app `APP_CMD_DEV_ALARM_TIMEOUT`). */
  ALARM_TIMEOUT: 61006,
  /** Do-not-disturb (app `APP_CMD_SENSOR_NOT_DISTURB`). */
  NOT_DISTURB: 1828,
} as const;

/** The HomeBase alarm-output ids, each written as a command and reported as a param; installed on reported evidence. */
export const SIREN_CMD = {
  /** HomeBase alarm volume percentage (app `CMD_SET_HUB_SPK_VOLUME`). */
  HUB_SPK_VOLUME: 1235,
  /** HomeBase alarm-tone selection (app `APP_CMD_HUB_ALARM_TONE`). */
  HUB_ALARM_TONE: 1281,
  /** Alarm volume of a wall light, a level 1-3 (app `AUDIO_VOLUME_VALUE`). */
  WALL_LIGHT_ALERT_VOLUME: 6347,
} as const;

/** The station broadcast channel the HomeBase alarm volume rides. */
const STATION_CHANNEL = 255;

/**
 * Siren alarm volume, a device level, NOT a percentage: the set `setVolume` takes where the product's
 * description names no wire values (`audio_alert_volume`).
 */
export const SirenVolume = { Low: 1, Mid: 2, High: 3 } as const;
/** A siren volume level — the value side of {@link SirenVolume}. */
export type SirenVolumeValue = (typeof SirenVolume)[keyof typeof SirenVolume];

/** `sensor_alarm_timeout` as each product's settings bundle writes and reads it. */
const ALARM_TIMEOUT = bundled(["sensor_alarm_timeout"], SIREN_PARAM.ALARM_TIMEOUT, true);

/** HomeBase alarm tone options, 1-indexed. */
export const HubAlarmTone = { Tone1: 1, Tone2: 2 } as const;
/** A HomeBase alarm tone option. */
export type HubAlarmToneValue = (typeof HubAlarmTone)[keyof typeof HubAlarmTone];

/**
 * Bound siren controls — the object returned by `dev.siren()`.
 *
 * Everything is derived from `SIREN_MEMBERS`. Each optional member is installed only for the exact
 * standalone-siren, HomeBase, or camera evidence that proves its wire contract.
 */
export type SirenActions = Surface<typeof SIREN_MEMBERS>;

/** Reported HomeBase alarm params that prove the alarm-output configuration surface. */
const HUB_ALARM_EVIDENCE = [SIREN_CMD.HUB_ALARM_TONE, 1282] as const;

/** Whether a model-side record or bound context reports a specific parameter. */
function reportsParam(
  source: { params?: Record<number, string>; paramIds?: ReadonlySet<number> },
  param: number,
): boolean {
  return source.paramIds?.has(param) === true || Object.hasOwn(source.params ?? {}, param);
}

/** Whether reported volume plus state or timeout proves a standalone siren command surface. */
function hasStandaloneSirenEvidence(source: {
  params?: Record<number, string>;
  paramIds?: ReadonlySet<number>;
}): boolean {
  return (
    reportsParam(source, SIREN_PARAM.ALARM_VOLUME) &&
    (reportsParam(source, SIREN_PARAM.RING_STATUS) || reportsParam(source, SIREN_PARAM.ALARM_TIMEOUT))
  );
}

/** Whether this context belongs to the sensor codec used by standalone sirens. */
function isSensorCodec(ctx: AvailabilityContext): boolean {
  return ctx.codec === "sensor";
}

/**
 * `set_alarm_type` written with `payload` as the product's settings bundle sends it, the frame the one it answered
 * `key` with; `undefined` where the description lists no `set_alarm_type` or the bundle frames none.
 */
function alarmWrite(payload: string, ctx: CommandContext, key = payload): Command | undefined {
  return ctx.things?.properties.set_alarm_type ? thingWrite("set_alarm_type", payload, ctx, key) : undefined;
}

/**
 * The device levels a standalone siren's description lists (`audio_alert_volume`), each option's own wire value
 * with its label; `undefined` where the description names no wire values.
 */
function listedVolumes(ctx: AvailabilityContext): Record<number, string> | undefined {
  const listed = ctx.things?.properties.audio_alert_volume?.members.filter((m) => /^\d+$/.test(m.wireValue ?? ""));
  return listed?.length ? Object.fromEntries(listed.map((m) => [Number(m.wireValue), m.desc.trim()])) : undefined;
}

/** The live view's alarm types: 0 sound, 1 light, 2 sound and light, 3 HomeBase sound. */
const alarmTypes = (ctx: AvailabilityContext) =>
  ctx.things?.properties.set_alarm_type?.members.map((m) => Number(m.value)) ?? [];

/** The live view's alarm types as an argument: one, or a list `kind` cannot state. */
const ALARM_TYPES_ARG = {
  name: "types",
  kind: "enum",
  description:
    "One alarm type the device lists, or a list of them: 0 sound, 1 light, 2 sound and light, 3 HomeBase sound.",
} as const;

/**
 * The live view's alarm: one `{open, type}` per type on this device's own `set_alarm_type`, sound (0) with light
 * (1) sent as one 2. A station whose description lists the HomeBase sound (3) sends only that; a station that lists
 * no 3 sends the types it lists, as its bundle frames them. None on a sensor-codec siren, which has no live view.
 */
function liveAlarm(open: boolean, types: readonly number[], ctx: CommandContext): (Command | undefined)[] {
  if (isSensorCodec(ctx)) return [];
  const homeBaseSound = isStationSerial(ctx.serial ?? "") && alarmTypes(ctx).includes(3);
  const set = new Set(types.filter((t) => t === 3 || !homeBaseSound));
  const final = set.has(0) && set.has(1) ? new Set([2, ...[...set].filter((t) => t > 1)]) : set;
  return [...final].map((type) => alarmWrite(JSON.stringify({ open, type }), ctx));
}

/** Whether `identifier` reads on: an undescribed one counts as on, a described one with no value as off. */
function readsOn(identifier: string, ctx: CommandContext): boolean {
  return !ctx.things?.properties[identifier] || asBool(thingRead(identifier, ctx, (p) => ctx.paramValue?.(p)));
}

/** The description's `player_model_config` `config.low_battery_threshold`, 6 where it states none. */
function lowBatteryThreshold(ctx: CommandContext): number {
  try {
    const config = JSON.parse(thingRead("player_model_config", ctx, () => undefined) ?? "{}").config;
    const n = Number.parseInt(String(config?.low_battery_threshold), 10);
    return Number.isNaN(n) ? 6 : n;
  } catch {
    return 6;
  }
}

/**
 * Whether a battery device describing `battery_value` has its level (1101) under its low-battery threshold; a level
 * it does not report counts as 0.
 */
function lowBattery(ctx: CommandContext): boolean {
  const raw = (p: number) => ctx.paramValue?.(p);
  if (!asBool(thingRead("device_is_battery_device", ctx, raw)) || !ctx.things?.properties.battery_value) return false;
  return Number(raw(BATTERY_PARAM.BATTERY) ?? 0) < lowBatteryThreshold(ctx);
}

/**
 * The live view's alarm for `types`, each one the description's `set_alarm_type` lists; starting refuses a low battery,
 * sound (0, 2) needs `speaker_on_off` on and light (1, 2) `spotlight_status`, as the app refuses otherwise.
 */
function liveAlarmFor(open: boolean, type: number | readonly number[], ctx: CommandContext): Command[] {
  const types = typeof type === "number" ? [type] : type;
  const listed = alarmTypes(ctx);
  if (!types.length || types.some((t) => !listed.includes(t)))
    throw new Error(`siren: alarm types must be some of ${listed.join("/")}`);
  if (open && lowBattery(ctx)) throw new Error("siren: the battery is low");
  if (open && types.some((t) => t === 0 || t === 2) && !readsOn("speaker_on_off", ctx))
    throw new Error("siren: the speaker is off");
  if (open && types.some((t) => t === 1 || t === 2) && !readsOn("spotlight_status", ctx))
    throw new Error("siren: the light is off");
  const cmds = liveAlarm(open, types, ctx);
  if (!cmds.length || cmds.some((c) => c === undefined))
    throw new Error(`siren: this device's bundle sends no alarm of type ${types.join("/")}`);
  return cmds as Command[];
}

/** The hubs the app's `isHBDevice` counts by serial, less its `isHB3` (T8030), which plays no preview. */
const PREVIEW_HUBS = ["T8010", "T8002", "T8001", "T8025", "T9000", "T8N00", "T7000", "T8040"];

/**
 * The app's alarm test. A sensor siren's settings test (`AlarmVolumeSettingScreen`, `IndoorSensorTestScreen`, the
 * add-device test) sounds `{open: true, forTest: true}` and ends it with `{open: false, forTest: true}`. A HomeBase
 * other than a HomeBase 3 (`AudioSettingsScreen`'s volume preview) sounds 2 s of its type-0 alarm under the raw login
 * `nick_name`: `''` as is, the key dropped when the login had none (Gson omits the null, so RN's `UserInfo.nickName`
 * is undefined); the preview has no end. No other family has one.
 */
function testAlarm(ctx: CommandContext, open = true): Command | undefined {
  if (isSensorCodec(ctx)) return alarmWrite(JSON.stringify({ open, forTest: true }), ctx);
  if (!open || !PREVIEW_HUBS.some((p) => ctx.serial?.startsWith(p))) return undefined;
  const preview = { type: 0, time: 2, open: true, nick_name: ctx.nickName };
  return alarmWrite(JSON.stringify(preview), ctx, JSON.stringify({ ...preview, nick_name: "$input.nick_name" }));
}

/** A sensor siren's ringing stop, the unquoted text the app sends. */
function stopAlarm(ctx: CommandContext): Command | undefined {
  return isSensorCodec(ctx) ? alarmWrite("{open:false,forTest:false}", ctx) : undefined;
}

/**
 * A siren write: `1350` SET_PAYLOAD on the device channel with `mValue3` 0, the app's frame.
 * The `transaction` stamp is part of that frame; the sink injects `account_id`.
 */
function sirenPayload(cmd: number, body: Record<string, number>, ctx: CommandContext): Command {
  return setPayload(cmd, { ...body, transaction: String(Date.now()) }, ctx, 0);
}

/**
 * Every audible alarm-output feature, declared once. Standalone sirens expose observed state and
 * configuration; evidenced HomeBases expose alarm configuration; a device whose description lists
 * `set_alarm_type` exposes the app's test, trigger and stop where its bundle frames them.
 *
 * Exported but NOT published: each entry states its wire id and its gate,
 * which the reference site does not carry.
 * @internal
 */
export const SIREN_MEMBERS = {
  /**
   * Authoritative sounding state reported by a standalone siren. HomeBase and camera command
   * acknowledgements do not install or update this read.
   */
  active: {
    param: SIREN_PARAM.RING_STATUS,
    property: "siren",
    type: "bool",
    kind: "boolean",
    available: isSensorCodec,
    description: "Whether the siren is sounding (61008 APP_CMD_DEV_RING_STATUS): 1 = sounding, 0 = silent.",
  },
  /**
   * The levels the product's description lists (`audio_alert_volume`), else 1-3. Rejected, not clamped,
   * outside them: the write is fire-and-forget, so an out-of-range level would look like it worked.
   */
  volume: {
    param: SIREN_PARAM.ALARM_VOLUME,
    property: "sirenVolume",
    type: "number",
    kind: "scalar",
    available: isSensorCodec,
    requires: [SIREN_PARAM.ALARM_VOLUME],
    enumValues: enumLabels(SirenVolume),
    enumValuesFor: listedVolumes,
    thing: ["audio_alert_volume"],
    args: [{ name: "level", kind: "scalar", description: "A device level the product lists, not a percentage." }],
    description:
      "Alarm volume (1825 APP_CMD_SIREN_SENSOR_SET_ALARM_VOL), a device level the product lists, NOT a " +
      "percentage. Write: 1350 SET_PAYLOAD {volume}.",
    write: (v, ctx) => {
      const level = Number(v);
      return !(level in (listedVolumes(ctx) ?? enumLabels(SirenVolume)))
        ? undefined
        : sirenPayload(SIREN_PARAM.ALARM_VOLUME, { volume: level }, ctx);
    },
  },
  /** The app's UI value for `sensor_alarm_timeout` (the description names each); absent where it lists none. */
  alarmDuration: {
    type: "enum",
    kind: "scalar",
    ...ALARM_TIMEOUT,
    description:
      "How long an alarm sounds before stopping itself, as the app's own value for the product (its " +
      "description names each), written and read as the product's settings bundle does.",
  },
  /**
   * Read-only: the id comes from the app, which fixes neither the polarity nor a write frame. Typed
   * `bool` on the app's own naming; do not add a setter until a toggle is captured.
   */
  doNotDisturb: {
    param: SIREN_PARAM.NOT_DISTURB,
    type: "bool",
    kind: "boolean",
    available: isSensorCodec,
    description: "Do-not-disturb (1828 APP_CMD_SENSOR_NOT_DISTURB).",
  },

  /**
   * HomeBase alarm volume: a percentage of the range its description lists (`alarm_volume_value`). The bundles
   * write and read 1235 as the level itself, so both directions convert.
   */
  alarmVolume: {
    param: SIREN_CMD.HUB_SPK_VOLUME,
    type: "number",
    unit: "%",
    kind: "percent",
    available: isHomeBase,
    requires: HUB_ALARM_EVIDENCE,
    min: 0,
    max: 100,
    description: "HomeBase alarm volume 0..100 (1235 CMD_SET_HUB_SPK_VOLUME).",
    coerceFor: coercePercent("alarm_volume_value"),
    write: (v, ctx) => {
      const level = percentToLevel("alarm_volume_value", Number(v), ctx);
      return reflectCommand(setStationScalar(SIREN_CMD.HUB_SPK_VOLUME, level, STATION_CHANNEL), {
        param: SIREN_CMD.HUB_SPK_VOLUME,
        raw: String(level),
      });
    },
  },
  /**
   * The alarm volume of a wall light, in the levels its description lists. The T84A1's lists none: the app's own wall
   * light screen offers it there, on a standalone light only.
   */
  alarmVolumeLevel: {
    param: SIREN_CMD.WALL_LIGHT_ALERT_VOLUME,
    type: "number",
    kind: "enum",
    enumValues: enumLabels(SirenVolume),
    enumValuesFor: listedVolumes,
    available: (ctx: AvailabilityContext) =>
      isCameraCodec(ctx) &&
      (!!listedVolumes(ctx) || (ctx.model === "T84A1" && !(ctx.homeBaseAttached ?? ctx.stationSerial !== undefined))),
    requires: [SIREN_CMD.WALL_LIGHT_ALERT_VOLUME],
    description: "Alarm volume as a level: 1 low, 2 medium, 3 high (6347 AUDIO_VOLUME_VALUE).",
    write: (v, ctx) =>
      Number(v) in (listedVolumes(ctx) ?? enumLabels(SirenVolume))
        ? setJson(SIREN_CMD.WALL_LIGHT_ALERT_VOLUME, Number(v), ctx)
        : undefined,
  },
  /** HomeBase alarm tones, the ones the product's description lists (`alarm_tones_mode`), else both. */
  alarmTone: {
    param: SIREN_CMD.HUB_ALARM_TONE,
    property: "hubAlarmTone",
    type: "number",
    kind: "enum",
    enumValues: enumLabels(HubAlarmTone),
    thing: ["alarm_tones_mode"],
    available: isHomeBase,
    requires: HUB_ALARM_EVIDENCE,
    args: [{ name: "tone", kind: "enum", description: "One of the app's alarm tones (1-indexed)." }],
    description: "HomeBase alarm tone selection (1281 APP_CMD_HUB_ALARM_TONE; 1350 SET_PAYLOAD {type}, mValue3 0).",
    write: (v, ctx) => {
      const tone = coerceEnumValue(HubAlarmTone, v);
      return tone === undefined ? undefined : setPayload(SIREN_CMD.HUB_ALARM_TONE, { type: tone }, ctx, 0);
    },
  },

  /** The app's alarm test: a sensor siren's settings test and its end, a HomeBase's 2 s volume preview. */
  test: {
    ...method(
      ({ ctx, sink }) =>
        (open = true) => {
          const cmd = testAlarm(ctx, open);
          if (!cmd) throw new Error("siren: this device's test has no end");
          return sink.dispatch(cmd);
        },
      "Sound the alarm briefly as the app's settings test does; false ends a sensor siren's test.",
      (ctx) => testAlarm(ctx) !== undefined,
    ),
    args: [{ name: "open", kind: "boolean", optional: true, description: "False ends a sensor siren's test." }],
  },
  /** Sound the alarm as the live view does: the bundle's `time_out` (30 s), no duration of the host's. */
  trigger: {
    ...method(
      ({ ctx, sink }) =>
        async (types: number | readonly number[]) => {
          for (const cmd of liveAlarmFor(true, types, ctx)) await sink.dispatch(cmd);
        },
      "Sound the alarm types given (0 sound, 1 light, 2 both, 3 HomeBase sound; the ones the device lists) as the " +
        "app's live view does; it stops itself after the device's time-out.",
      (ctx) => liveAlarm(true, alarmTypes(ctx), ctx).some(Boolean),
    ),
    args: [ALARM_TYPES_ARG],
    writeDomainFor: alarmTypes,
  },
  /** Stop a sounding alarm as the app does: a sensor siren's ringing stop, else the live view's `types` closed. */
  stop: {
    ...method(
      ({ ctx, sink }) =>
        async (types: number | readonly number[] = []) => {
          const sensor = stopAlarm(ctx);
          for (const cmd of sensor ? [sensor] : liveAlarmFor(false, types, ctx)) await sink.dispatch(cmd);
        },
      "Manually stop a sounding alarm; a live-view alarm takes the types its trigger sounded.",
      (ctx) => stopAlarm(ctx) !== undefined || liveAlarm(false, alarmTypes(ctx), ctx).some(Boolean),
    ),
    args: [{ ...ALARM_TYPES_ARG, optional: true }],
    writeDomainFor: alarmTypes,
  },
} as const satisfies Members;

/**
 * `siren` — audible alarm output across independently verified standalone siren, HomeBase, and camera
 * families. Member installation preserves each family's state evidence, units, and wire contract.
 */
export const SIREN: CapabilityModule = {
  capability: "siren",
  description: "Audible alarm output with evidence-bounded state, configuration, test, trigger, and stop members.",
  members: SIREN_MEMBERS,
  properties: propertiesOf(SIREN_MEMBERS),
  /** Detection uses reported evidence and the description; no model string or device type admits a wire. */
  detection: {
    detect: (record, codec) => {
      const homeBase = record.deviceType !== undefined && HOMEBASE_TYPES.has(record.deviceType);
      const homeBaseAlarm = homeBase && HUB_ALARM_EVIDENCE.some((param) => Object.hasOwn(record.params ?? {}, param));
      const liveViewAlarm = codec !== "sensor" && !!record.things?.properties.set_alarm_type;
      const standaloneSiren = codec === "sensor" && hasStandaloneSirenEvidence(record);
      return homeBaseAlarm || liveViewAlarm || standaloneSiren;
    },
  },
};
