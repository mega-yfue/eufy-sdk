import { asBool, clamp } from "../../core/util.js";
import { DeviceType } from "../device-types.js";
import { setScalar, setPayload } from "./access.js";
import { bundleEntry, thingWrite } from "./bundle.js";
import type { CapabilityModule, CapabilityActions, CommandContext, AvailabilityContext } from "./types.js";
import { memberWrite, propertiesOf, type Members, type Surface, type MemberDeps } from "./members.js";
import type { Command } from "../../core/contracts.js";

/**
 * The P2P **feature-command ids** this light capability drives. Capability-owned wire vocabulary —
 * the transport forwards `cmd.param` opaquely and never names them (full id→name catalog in the
 * generated `transport/p2p/commands.ts`).
 */
export const LIGHT_CMD = {
  /** Spotlight momentary on/off; `{time,type,value}` under 1700. */
  FLOODLIGHT_SWITCH: 1400,
  /**
   * Spotlight brightness 1..100: direct-binary command,
   * 136-byte struct `[u32 ch][u32 value][account_id pad→128]` (value = raw 1..100), NOT a JSON wrapper.
   */
  SPOTLIGHT_BRIGHTNESS: 1401,
  /** Spotlight master enable — distinct from the on/off switch. Same 136-byte direct-binary struct as brightness. */
  SPOTLIGHT_ENABLE: 1403,
  /** Spotlight color temperature 0=warm..100=cool. Only tunable-white spotlights respond. */
  SPOTLIGHT_COLOR_TEMP: 1410,
  /**
   * Auto-spotlight = "motion-activated light" — light up when motion fires. The command
   * is **cmd 1422**, carried in a `1350` SET_PAYLOAD envelope on the DEVICE channel (mChannel = device
   * channel, mValue3 0), with a COMPOSITE payload — NOT a bare bool. The fields are the ones the product's
   * settings bundle sends for `motion_activated_light_setting` (`{enable, time, mode, sunset2rise}` or
   * `{enable}`); where the bundle has no frame it is
   *   `{brightness:0..100, enable:0|1, latitude:"", longtitude:"" (sic), mode:1, schedule:[], sunset2rise:0, time}`
   * `enable` is the on/off; `time` = auto-off seconds; `mode`/`schedule`/`sunset2rise` are the scheduling
   * knobs. See {@link AutoSpotlightOptions}.
   * NB: the app-JS constant `APP_CMD_SET_LIGHT_CTRL_PIR_SWITCH` (1408) is not this wire. No `1408` constant
   * is defined; do not add one.
   */
  MOTION_ACTIVATE_LIGHT: 1422,
} as const;

/**
 * Tunables for the "motion-activated light" (auto-spotlight): the spotlight lights up when the camera
 * detects motion. The device takes the WHOLE config on every write — there's no isolated on/off — so
 * these carry the scheduling knobs alongside the enable flag. Defaults mirror the app's; the current
 * values can't be read back, so any field left unset is written as its default rather than preserved.
 */
export type AutoSpotlightOptions = {
  /**
   * Spotlight brightness 1..100 when it triggers (default 50). Sent only where the product's bundle frame for the
   * setting carries `brightness`, or where the product has no such frame.
   */
  brightness?: number;
  /** Auto-off timer in seconds after the light triggers (default 30). */
  time?: number;
  /** Scheduling mode (default 1). */
  mode?: number;
};

/**
 * Bound spotlight / floodlight controls — the object returned by `dev.light()`.
 *
 * The reads and their setters are DERIVED from `LIGHT_MEMBERS`: one declaration per feature gives
 * the getter, the setter, its argument type and its description. Only what a member table cannot state
 * is written out below.
 */
export type LightActions = Surface<typeof LIGHT_MEMBERS> & {
  /** Turn the light on. Absent where the bundle sends no switch frame. */
  on?(): Promise<void>;
  /** Turn the light off. Absent where the bundle sends no switch frame. */
  off?(): Promise<void>;
  /**
   * Enable/disable the **motion-activated light** (auto-spotlight): the spotlight lights up when the
   * camera detects motion.
   *
   * This is a COMPOSITE write, and it is WRITE-ONLY: the setting is not reported back in the device's
   * params, so the current config cannot be read and merged. Calling it with just `on` re-sends the
   * DEFAULT brightness/auto-off/mode ({@link AutoSpotlightOptions}), overwriting whatever the user set.
   * To preserve their config, pass the current values in `opts`. That is why this is a method and not a
   * member — the caller must own the composite.
   *
   * The fields sent follow the frame the product's settings bundle sends for `motion_activated_light_setting`:
   * only that frame's payload keys, with values from `on` and `opts`. `brightness` is sent only where that frame
   * carries it. A product with no such frame gets the full composite.
   */
  setAutoSpotlight(on: boolean, opts?: AutoSpotlightOptions): Promise<void>;
};

/**
 * Manual spotlight brightness range. `0` would read as "off", so the device wants a positive level.
 * Every clamp and the published argument range read from here — a second copy of a range stays
 * individually valid while drifting from the one actually enforced.
 */
const BRIGHTNESS_MIN = 1;
const BRIGHTNESS_MAX = 100;

/**
 * Build the SET_PAYLOAD command for the motion-activated light (1422). The device wants the FULL composite
 * config every time (see {@link AutoSpotlightOptions}); `enable` is the on/off. The frame sends
 * mChannel = device channel + mValue3 0 with no channel inside the payload — so `setPayload(..., 0)` leaves
 * `channel` at ctx.channel. Vendor's key `longtitude` is misspelled on the wire; we match it exactly.
 *
 * Where the product's bundle sends a 1422 frame for `motion_activated_light_setting`, the payload is that frame's
 * keys with the values below, and its `transaction` as the send time; the frame's own values are the app's sample values, not
 * the setting. A product with no such frame gets every field.
 */
function autoSpotlightCommand(on: boolean, ctx: CommandContext, opts: AutoSpotlightOptions = {}): Command {
  const fields: Record<string, unknown> = {
    brightness: clamp(Number(opts.brightness ?? 50), BRIGHTNESS_MIN, BRIGHTNESS_MAX),
    enable: on ? 1 : 0,
    latitude: "",
    longtitude: "",
    mode: opts.mode ?? 1,
    schedule: [],
    sunset2rise: 0,
    time: opts.time ?? 30,
  };
  const frame = Object.values(bundleEntry("motion_activated_light_setting", ctx)?.write ?? {}).find(
    (f) => f.subCmd === LIGHT_CMD.MOTION_ACTIVATE_LIGHT,
  )?.payload;
  const keys = frame && typeof frame === "object" ? Object.keys(frame).filter((k) => Object.hasOwn(fields, k)) : [];
  const stamp = frame && typeof frame === "object" && Object.hasOwn(frame, "transaction");
  const payload = keys.length
    ? { ...Object.fromEntries(keys.map((k) => [k, fields[k]])), ...(stamp ? { transaction: String(Date.now()) } : {}) }
    : fields;
  return setPayload(LIGHT_CMD.MOTION_ACTIVATE_LIGHT, payload, ctx, 0);
}

/**
 * `light` — floodlight / spotlight / status LED. Brightness is param 1401.
 *
 * The switch frame is the one the product's settings bundle sends for `spotlight_switch` on the device's
 * topology, installed wherever it builds and reads back ({@link switchWritable}).
 */

/** Whether this device's bundle reads `spotlight_switch` off `param`; 1400 where it reads it nowhere. */
const switchReadsOn = (param: number) => (ctx: AvailabilityContext) =>
  (bundleEntry("spotlight_switch", ctx)?.read?.order ?? "1400").split(/[>+]/).map(Number).includes(param);

/** A param a bundle reads `spotlight_switch` off as is, in place of 1400. */
const SWITCH_6083 = 6083;

/**
 * Whether this device's bundle sends a `spotlight_switch` frame the SDK builds for both values, read back on
 * 1400 or {@link SWITCH_6083}. A bundle reading it off the 1398 `light_manual_switch_list`, which no read here
 * decodes, gives no setter.
 */
const switchWritable = (ctx: AvailabilityContext) =>
  (switchReadsOn(LIGHT_CMD.FLOODLIGHT_SWITCH)(ctx) || switchReadsOn(SWITCH_6083)(ctx)) &&
  ["0", "1"].every((v) => thingWrite("spotlight_switch", v, ctx as CommandContext) !== undefined);

/** A brightness/color-temp/master-enable intent: the group-A scalar body. */
function directBinary(param: number, value: number, ctx: CommandContext): Command {
  return setScalar(param, value, ctx);
}

/**
 * Every `light` feature, declared once. The property schema, the typed getters, the derived setters,
 * the intent routes and the descriptions all come out of this table.
 *
 * Auto-spotlight (1422) is deliberately absent: it is a COMPOSITE write — auto-off, mode, enable and, by
 * product, brightness sent together — and WRITE-ONLY, so a plain toggle would re-send hardcoded defaults and
 * clobber whatever the user set. It stays the explicit `setAutoSpotlight(on, opts)` method, where the
 * composite is visible at the call site.
 *
 * Exported but NOT published: each entry states its wire id and its gate,
 * which the reference site does not carry.
 * @internal
 */
export const LIGHT_MEMBERS = {
  /**
   * Whether the lamp is lit RIGHT NOW — the momentary switch, not a setting. 1400
   * goes to `1` when a client lights the spotlight and back to `0` when that client stops, so the value
   * tracks whoever is streaming rather than a preference anyone set. The vendor app lights the lamp for a
   * live view and drops it on quitting.
   *
   * So it reads on whenever any client is watching. The setting a user changes and expects to persist
   * is {@link spotlightEnabled}.
   *
   * The write is the bundle's `spotlight_switch` frame, `unverifiedFor` a device without one
   * ({@link switchWritable}). The read is 1400, or 6083 where the bundle reads it there.
   */
  isOn: {
    param: LIGHT_CMD.FLOODLIGHT_SWITCH,
    property: "light",
    type: "bool",
    kind: "boolean",
    description: "Light on/off — lit right now, not a setting: it follows whichever client is streaming.",
    readAvailable: switchReadsOn(LIGHT_CMD.FLOODLIGHT_SWITCH),
    readAliases: [{ paramType: SWITCH_6083, available: switchReadsOn(SWITCH_6083) }],
    write: (v, ctx) => thingWrite("spotlight_switch", asBool(v) ? "1" : "0", ctx),
    unverifiedFor: (ctx) => !switchWritable(ctx),
    writeAs: "set",
    aliases: { on: true, off: false },
  },
  /**
   * Manual level for the spotlight, 1-100 — the floor is 1 rather than 0 because a 0 reads as "off" and
   * that is `isOn`'s job. The write is the group-A scalar body (`directBinary`).
   */
  brightness: {
    param: LIGHT_CMD.SPOTLIGHT_BRIGHTNESS,
    type: "number",
    unit: "%",
    kind: "percent",
    min: BRIGHTNESS_MIN,
    max: BRIGHTNESS_MAX,
    description: "Manual brightness, range 1-100 (1401).",
    write: (v, ctx) => directBinary(LIGHT_CMD.SPOTLIGHT_BRIGHTNESS, Number(v), ctx),
  },
  /**
   * Warm-to-cool on a 0-100 scale — a `scalar`, not a percentage or a mired value, since 0 is one end
   * of a range rather than "none". `writeOnly`, so there is a setter and no getter at all: the device
   * accepts the setting and never reports it back.
   * Only tunable-white spotlights respond; a white-only model accepts the frame and does nothing.
   */
  colorTemp: {
    param: LIGHT_CMD.SPOTLIGHT_COLOR_TEMP,
    type: "number",
    kind: "scalar",
    writeOnly: true,
    min: 0,
    max: 100,
    description: "Colour temperature, 0 (warm) to 100 (cool). Not reported back, so it is write-only.",
    write: (v, ctx) => directBinary(LIGHT_CMD.SPOTLIGHT_COLOR_TEMP, Number(v), ctx),
  },
  /**
   * The master enable, one level above {@link isOn}: this decides whether the spotlight may light at all,
   * where `isOn` is the momentary switch. `writeAs` names the setter `setEnabled` rather than the
   * `setSpotlightEnabled` the key would derive, since the capability is already the spotlight.
   *
   * Reported, so it is a read as well as a write: the cloud device list carries 1403, and its value
   * tracks the vendor app's spotlight setting in both directions. The polarity is direct, 1 means
   * enabled. The param dictionary names it `floodlightTotalSwitch` (`app:FLOODLIGHT_TOTAL_SWITCH`).
   *
   * This is the switch a user changes and expects to STAY changed. {@link isOn} is a different fact:
   * the lamp being lit right now, driven by whichever
   * client is streaming — the vendor app lights it for a live view and drops it on quitting.
   */
  spotlightEnabled: {
    param: LIGHT_CMD.SPOTLIGHT_ENABLE,
    type: "bool",
    kind: "boolean",
    description:
      "The spotlight master switch, distinct from the on/off above — whether the spotlight may light at " +
      "all (param 1403, direct polarity: 1 = enabled).",
    write: (v, ctx) => setScalar(LIGHT_CMD.SPOTLIGHT_ENABLE, asBool(v) ? 1 : 0, ctx),
    writeAs: "setEnabled",
  },
} as const satisfies Members;

export const LIGHT: CapabilityModule = {
  capability: "light",
  description: "Floodlight / spotlight manual switch and brightness.",
  members: LIGHT_MEMBERS,
  properties: propertiesOf(LIGHT_MEMBERS),
  /**
   * The app offers a spotlight only where the product's thing description lists `spotlight_switch`; a
   * T8171, T8416 and T8213 report 1400/1401/1403 and list none. Without a description, a spotlight param is
   * the evidence; the camera status LED (1045) never is. Never the device's name: its owner typed it.
   */
  detection: {
    detect: (record) =>
      record.things
        ? "spotlight_switch" in record.things.properties
        : [1400, 1401, 1403, 6080, 6082, 1413].some((param) => Object.hasOwn(record.params ?? {}, param)),
  },
  /** Type-3 floodlight report 1400: a little-endian uint32 switch (0 or 1), then a zero uint32. */
  decodeState(signal) {
    if (
      signal.source === "p2p-frame" &&
      signal.deviceType === DeviceType.FLOODLIGHT &&
      signal.commandId === LIGHT_CMD.FLOODLIGHT_SWITCH &&
      signal.data?.length === 8
    ) {
      const value = signal.data.readUInt32LE(0);
      if (value <= 1 && signal.data.readUInt32LE(4) === 0) return { params: { [signal.commandId]: String(value) } };
    }
    return null;
  },
  /**
   * Only what the member table cannot express: `on`/`off` as no-argument verbs over the same wire as the
   * derived `set`, and the write-only auto-spotlight composite. The verbs stay UNDESCRIBED on purpose —
   * `set` is the method that takes the value, and describing all three would offer one state as three
   * controls. Like `set`, the verbs are absent on a device whose bundle sends no switch frame.
   */
  actions({ ctx, sink }: MemberDeps): CapabilityActions {
    return {
      ...(switchWritable(ctx) && {
        on: () => sink.dispatch(memberWrite("isOn", LIGHT_MEMBERS.isOn, true, ctx)),
        off: () => sink.dispatch(memberWrite("isOn", LIGHT_MEMBERS.isOn, false, ctx)),
      }),
      setAutoSpotlight: (on: boolean, opts?: AutoSpotlightOptions) =>
        sink.dispatch(autoSpotlightCommand(asBool(on), ctx, opts)),
    };
  },
};
