/**
 * Device-family **classification** — the single home for the one question "what product family is
 * this device?" (indoor cam, mini, S350 pan/tilt, outdoor pan/tilt, floodlight, wired doorbell, …),
 * a set of pure predicates over the vendor `DeviceType`.
 *
 * These predicates are PURE and param-agnostic: they answer family membership only. The per-param
 * *semantics* a family implies — 1035 enable-bit vs disable-bit polarity, the 1400 light-switch
 * frame shape — deliberately do NOT live here; each capability composes those from these predicates
 * (see `capabilities/camera.ts` `isEnableBitPolarity`, `capabilities/light.ts` `lightSwitchWire`).
 * And the P2P encryption LEVEL (L1 vs L2) is not a family trait at all: it is a runtime *topology*
 * fact (standalone vs HomeBase-attached) resolved at send time in the transport. Keeping this file
 * classification-only is what lets one predicate be reused across capabilities without dragging a
 * param id or a wire form along with it.
 *
 * ## Detection is mega-only — no legacy fallback
 * The legacy cloud backend is frozen (a stub) and cannot identify equipment. Classification here
 * keys **exclusively** off the mega-resolved record: the vendor `deviceType` that
 * {@link module:model/capabilities.CommandContext} already carries from the mega `algo_ecdh` device
 * list. When `deviceType` is absent/unknown we DO NOT guess: predicates return `false`, so a
 * capability composing on them falls back to its safe default rather than mis-classifying the device.
 *
 * @module model/device-family
 */
import { DeviceType } from "./device-types.js";

/** The evidence a family decision needs — a structural subset of `CommandContext`. */
export interface FamilyContext {
  /** eufy vendor DeviceType, when known (undefined ⇒ unknown ⇒ don't guess). */
  deviceType?: number;
  /** Model / T-code, when known. */
  model?: string;
  /**
   * API category string — e.g. `"eufy_home"`, `"eufy_home_tuya"`, `"eufy_security"`. Supplied by
   * the mega `get_devs_list` response; absent in unit-test contexts that build a minimal context
   * without a real API record. Used as the PRIMARY transport discriminator for the clean line:
   * `"eufy_home_tuya"` devices are on the ThingClips/Tuya Cloud platform, not Anker AIoT MQTT.
   */
  category?: string;
  /**
   * Full device serial, when known. The one family split that no type number expresses: the vendor
   * reuses one DeviceType across generations of a product and distinguishes them by serial.
   */
  serial?: string;
}

// ── DeviceType sets ─────────────────────────────────────────────────────────────────────────────

/** Indoor cams, incl. indoor pan/tilt + S350/E30/C-series + mini. */
export const INDOOR_CAMERA_TYPES: ReadonlySet<number> = new Set<number>([
  DeviceType.INDOOR_CAMERA,
  DeviceType.INDOOR_CAMERA_1080,
  DeviceType.INDOOR_PT_CAMERA,
  DeviceType.INDOOR_PT_CAMERA_1080,
  DeviceType.INDOOR_OUTDOOR_CAMERA_1080P,
  DeviceType.INDOOR_OUTDOOR_CAMERA_1080P_NO_LIGHT,
  DeviceType.INDOOR_OUTDOOR_CAMERA_2K,
  DeviceType.INDOOR_COST_DOWN_CAMERA,
  DeviceType.INDOOR_PT_CAMERA_S350,
  DeviceType.INDOOR_PT_CAMERA_E30,
  DeviceType.INDOOR_PT_CAMERA_C210,
  DeviceType.INDOOR_PT_CAMERA_C220,
  DeviceType.INDOOR_PT_CAMERA_C220_V2,
]);

/** Indoor pan/tilt S350 family. */
export const INDOOR_PT_S350_TYPES: ReadonlySet<number> = new Set<number>([
  DeviceType.INDOOR_PT_CAMERA_S350,
  DeviceType.INDOOR_PT_CAMERA_E30,
  DeviceType.INDOOR_PT_CAMERA_C210,
  DeviceType.INDOOR_PT_CAMERA_C220,
  DeviceType.INDOOR_PT_CAMERA_C220_V2,
]);

/** Outdoor pan/tilt + solo-PT. */
export const OUTDOOR_PT_TYPES: ReadonlySet<number> = new Set<number>([
  DeviceType.OUTDOOR_PT_CAMERA,
  DeviceType.SOLO_CAMERA_E30,
  DeviceType.CAMERA_S4,
  DeviceType.SOLOCAM_E42,
  DeviceType.CAMERA_4G_S330,
]);

/** Floodlight cams. */
export const FLOODLIGHT_TYPES: ReadonlySet<number> = new Set<number>([
  DeviceType.FLOODLIGHT,
  DeviceType.FLOODLIGHT_CAMERA_8422,
  DeviceType.FLOODLIGHT_CAMERA_8423,
  DeviceType.FLOODLIGHT_CAMERA_8424,
  DeviceType.FLOODLIGHT_CAMERA_8425,
  DeviceType.FLOODLIGHT_CAMERA_8426,
]);

/** Wall-light cams. */
export const WALL_LIGHT_TYPES: ReadonlySet<number> = new Set<number>([
  DeviceType.WALL_LIGHT_CAM,
  DeviceType.WALL_LIGHT_CAM_81A0,
  DeviceType.WALL_LIGHT_CAM_T86C1,
]);

/**
 * HomeBase-family hubs — the station-class devices with a built-in **speaker + alarm siren**, so
 * they own the hub-audio surface (alarm / voice-prompt volume). A deliberate SUBSET of the `station`
 * codec that EXCLUDES the NVRs (S4 Max, PoE NVR): those resolve to `station` for arming/storage but
 * have no speaker, so they must NOT expose the hub-audio controls (they'd fire at nothing). The
 * hubs, T9000 (`STATION_9000`) included, share the HomeBase 3 (HB3) hub hardware and its alarm/prompt
 * wire.
 */
export const HOMEBASE_TYPES: ReadonlySet<number> = new Set<number>([
  DeviceType.STATION,
  DeviceType.HB3,
  DeviceType.STATION_9000,
  DeviceType.MINIBASE_CHIME,
  DeviceType.HOMEBASE_MINI,
]);

// ── Family predicates ───────────────────────────────────────────────────────────────────────────

const has = (set: ReadonlySet<number>, t: number | undefined): boolean => t !== undefined && set.has(t);

/** Indoor camera (any indoor variant). */
export const isIndoorCamera = (ctx: FamilyContext): boolean => has(INDOOR_CAMERA_TYPES, ctx.deviceType);
/** Indoor cost-down "mini" cam. */
export const isIndoorCamMini = (ctx: FamilyContext): boolean => ctx.deviceType === DeviceType.INDOOR_COST_DOWN_CAMERA;
/** Indoor pan/tilt S350 family. */
export const isIndoorPanTiltS350 = (ctx: FamilyContext): boolean => has(INDOOR_PT_S350_TYPES, ctx.deviceType);
/** Outdoor pan/tilt (+ solo-PT) family. */
export const isOutdoorPanTilt = (ctx: FamilyContext): boolean => has(OUTDOOR_PT_TYPES, ctx.deviceType);
/** Floodlight cam family. */
export const isFloodLight = (ctx: FamilyContext): boolean => has(FLOODLIGHT_TYPES, ctx.deviceType);
/** HomeBase-family hub (has a speaker/alarm) — a station EXCLUDING the NVRs, per `HOMEBASE_TYPES`. */
export const isHomeBase = (ctx: FamilyContext): boolean => has(HOMEBASE_TYPES, ctx.deviceType);
/** Gets `doorbell` but has run no doorbell write: the C30/C31 and the video locks T85V0/T85M0. */
export const isUntriedDoorbell = (ctx: FamilyContext): boolean =>
  ["T8223", "T8224", "T85V0", "T85M0"].includes(ctx.model ?? "");
/** Wired doorbell (DeviceType.DOORBELL). */
export const isWiredDoorbell = (ctx: FamilyContext): boolean => ctx.deviceType === DeviceType.DOORBELL;

/**
 * Whether a vacuum uses the **Anker AIoT MQTT** transport (modern DP 150–180 protobuf scheme).
 *
 * A **negative exclusion**: returns `false` only for the one non-AIoT platform
 * (`"eufy_home_tuya"` — ThingClips/Tuya Cloud). Any absent, unknown, or unrecognised category
 * defaults to `true`, matching the polarity of `routeCommand` which sends `aiot-dp` to MQTT
 * unless `category === "eufy_home_tuya"`. The two gates agree: an unknown-category AIoT
 * vacuum both routes to MQTT *and* has its setters installed.
 *
 * | `category`          | platform                           | returns |
 * | ------------------- | ---------------------------------- | ------- |
 * | `"eufy_home"`       | Anker AIoT MQTT                    | `true`  |
 * | `"eufy_home_tuya"`  | ThingClips/Tuya Cloud              | `false` |
 * | absent / any other  | unknown — default to AIoT          | `true`  |
 */
export const isAiotVacuum = (ctx: FamilyContext): boolean => ctx.category !== "eufy_home_tuya";

/**
 * Whether a vacuum is on the **ThingClips/Tuya Cloud** platform (`"eufy_home_tuya"` category).
 *
 * The positive complement of the negative-exclusion {@link isAiotVacuum}: returns `true` only for
 * the one non-AIoT platform. Used to extend capability `available` guards so Tuya
 * vacuums receive the same write actions as AIoT ones, routed by the facade's `routeCommand`.
 */
export const isTuyaVacuum = (ctx: FamilyContext): boolean => ctx.category === "eufy_home_tuya";

/**
 * The secure-MQTT wire the app drives a lock's lock/unlock and auto-lock on, `undefined` where it takes none.
 * `"native"`, its native lock screens' (`isSupportMqtt`, not `ESLDynamicConfig.isUseThingModel`): a T85D0, T85D2,
 * T85F0, T85F1, T85F2, T85L0, T85L1, T85P0 or T85P1, and a T8531 or T85V0 that is its own station. `"bundle"`, its
 * settings bundle's (`isUseThingModel`, `smart_lock_onoff` in the bundle's MQTT list): a T8532, T85M0, T85M1 or
 * {@link isThingModelLock} T85V0 that is its own station.
 */
export function lockMqttWire(
  model: string | undefined,
  serial: string | undefined,
  standalone: boolean,
): "native" | "bundle" | undefined {
  const m = model ?? "";
  const thing = isThingModelLock(serial);
  if (/^T85(D[02]|F[0-2]|L[01]|P[01])/.test(m) || (standalone && !thing && /^T85(31|V0)/.test(m))) return "native";
  return standalone && (thing || /^T85(32|M[01])/.test(m)) ? "bundle" : undefined;
}

/**
 * Whether a lock whose model has native lock screens is driven through its thing model and settings bundle instead
 * (`SnUtils.A3` in `ESLDynamicConfig.isUseThingModel`): a T85V0 serial with `6` or `8` as its seventh character.
 */
export const isThingModelLock = (serial: string | undefined): boolean => /^T85V0.[68]/.test(serial ?? "");

/** Video Smart Lock S330, identified by its distinct cloud device type. */
export const isVideoSmartLock = (ctx: FamilyContext): boolean => ctx.deviceType === DeviceType.LOCK_8530;

/** SmartDrop parcel box, identified by its cloud device type: its lid is a lock on its own wire. */
export const isSmartDrop = (ctx: FamilyContext): boolean => ctx.deviceType === DeviceType.SMART_DROP;

/**
 * The Bluetooth smart lock, DeviceType 50 (`LOCK_BLE`), paired to a station that relays its commands: its
 * actuation rides the station's door-lock pass-through, not the `ff09` frame. Driven on hardware on a unit
 * paired to a Wi-Fi bridge.
 */
export const isBluetoothLock = (ctx: FamilyContext): boolean => ctx.deviceType === DeviceType.LOCK_BLE;

/**
 * The classic Wi-Fi smart lock — the unit whose actuation rides a per-command ECDH-wrapped key rather than
 * the shared `ff09` frame: DeviceType 51 with a serial in the `T8520` range whose seventh character is `2`.
 * The DeviceType alone does not identify it, since later units share the
 * number and take the `ff09` frame, and a device whose serial is unknown is not guessed either way.
 */
export const isClassicWifiLock = (ctx: FamilyContext): boolean =>
  ctx.deviceType === DeviceType.LOCK_WIFI &&
  typeof ctx.serial === "string" &&
  ctx.serial.startsWith("T8520") &&
  ctx.serial.charAt(6) === "2";
