import { pickDpParams } from "./access.js";
import { propertiesOf, type Members, type Surface } from "./members.js";
import type { AvailabilityContext, CapabilityModule } from "./types.js";

/**
 * Robot-mower Tuya **DP ids** — the E15's Tuya product schema (`thing.m.device.ref.info.list` v5.4,
 * `schemaInfo.schema`, product `bvxrcjxom787vnit`). The product
 * is built on Tuya's robot-vacuum template, so ids below 101 carry that template's codes; the mower's
 * own data points are 101-146.
 *
 * Only scalar data points are named here. The Raw ones (`robot_status` 107, `battery_status` 108,
 * `map_info` 113, the `*_control` commands 103-106, …) are protobuf messages whose field layout no
 * source in hand states, and 102 (`device_infomation`) and 142 (`gps_info`) carry the device's network
 * identity and position.
 * @internal
 */
export const MOWER_DP = {
  BATTERY: 8,
  VOLUME: 26,
  CHILD_LOCK: 47,
  RAIN_AUTO_RETURN: 101,
  WIFI_SIGNAL: 109,
  MOW_HEIGHT: 110,
  SAVE_MAP_PROGRESS: 118,
  STATION_USED_TIME: 125,
  BLADE_USED_TIME: 126,
  EDGE_TRIM: 128,
  WORK_ANGLE_ENABLED: 130,
  WORK_ANGLE: 131,
  SMART_NO_GO_ZONES: 132,
  BIRD_VIEW_CAPTURE: 133,
  NETWORK: 134,
  CELLULAR_ENABLED: 137,
  EDGE_DISTANCE: 139,
  GPS_ANTI_THEFT: 140,
  SPARSE_LAWN_OPTIMIZATION: 141,
} as const;

/**
 * Whether the member's data point is stated for this mower. The E15's Tuya schema is its only source: no
 * identifier in the C15's (T280B) or E18's (T2801) product description names it.
 */
const schemaStated = (ctx: AvailabilityContext): boolean => !/^T2(80B|801B?)$/.test(ctx.model ?? "");

/** The `net_media_type` (DP 134) range, as the schema lists it. */
const MOWER_NETWORKS = ["None", "Wifi", "Cellular"] as const;

/** The mower's network link (DP 134). */
type MowerNetwork = (typeof MOWER_NETWORKS)[number];

/**
 * Every `mower` read, declared once.
 *
 * All read-only. Several of these data points are `rw` in the schema, but no write has been captured
 * against a mower, and the vendor app drives the mower through named pass-through commands rather than
 * by publishing these DPs, so no setter is installed.
 *
 * Exported but NOT published: each entry states its wire id, which the reference site does not carry.
 * @internal
 */
export const MOWER_MEMBERS = {
  /** Charge percentage (DP 8, `battery_percentage`). */
  battery: {
    param: MOWER_DP.BATTERY,
    type: "number",
    unit: "%",
    kind: "percent",
    description: "Battery level 0-100 (DP 8, battery_percentage). Read-only.",
  },
  /** Speaker volume (DP 26, `volume_set`). */
  volume: {
    param: MOWER_DP.VOLUME,
    type: "number",
    unit: "%",
    kind: "percent",
    description: "Speaker volume 0-100 (DP 26, volume_set). Read-only.",
  },
  /** Whether the child lock is on (DP 47, `child_lock`). */
  childLock: {
    param: MOWER_DP.CHILD_LOCK,
    type: "bool",
    kind: "boolean",
    description: "Child lock on (DP 47, child_lock). Read-only.",
  },
  /** Whether the mower returns to its station when it detects rain (DP 101, `rain_auto_return`). */
  rainAutoReturn: {
    param: MOWER_DP.RAIN_AUTO_RETURN,
    type: "bool",
    kind: "boolean",
    description: "Return to the station when rain is detected (DP 101, rain_auto_return). Read-only.",
  },
  /** Wi-Fi signal strength as a percentage (DP 109, `wifi_signal_strength`), not a dBm reading. */
  wifiSignal: {
    param: MOWER_DP.WIFI_SIGNAL,
    type: "number",
    unit: "%",
    kind: "percent",
    description: "Wi-Fi signal strength 0-100 % (DP 109, wifi_signal_strength). Read-only.",
  },
  /** Cutting height in millimetres (DP 110, `mow_height`), 25-75. */
  cutHeight: {
    param: MOWER_DP.MOW_HEIGHT,
    type: "number",
    unit: "mm",
    kind: "millimetres",
    min: 25,
    max: 75,
    description: "Cutting height 25-75 mm (DP 110, mow_height). Read-only.",
  },
  /** Progress of saving the map (DP 118, `save_map_process`). */
  mapSaveProgress: {
    param: MOWER_DP.SAVE_MAP_PROGRESS,
    readAvailable: schemaStated,
    type: "number",
    unit: "%",
    kind: "percent",
    description: "Map-save progress 0-100 % (DP 118, save_map_process). Read-only.",
  },
  /** Total base-station use in minutes (DP 125, `base_station_used_time`). */
  stationUsedTime: {
    param: MOWER_DP.STATION_USED_TIME,
    type: "number",
    unit: "min",
    kind: "minutes",
    description: "Base-station use in minutes (DP 125, base_station_used_time). Read-only.",
  },
  /** Total cutting-blade use in minutes (DP 126, `mow_blade_used_time`). */
  bladeUsedTime: {
    param: MOWER_DP.BLADE_USED_TIME,
    type: "number",
    unit: "min",
    kind: "minutes",
    description: "Cutting-blade use in minutes (DP 126, mow_blade_used_time). Read-only.",
  },
  /** Whether edge trimming is on (DP 128, `edge_trim`). */
  edgeTrim: {
    param: MOWER_DP.EDGE_TRIM,
    type: "bool",
    kind: "boolean",
    description: "Edge trimming on (DP 128, edge_trim). Read-only.",
  },
  /** Whether a fixed mowing angle is in use (DP 130, `enable_work_angle`); the angle is `workAngle`. */
  workAngleEnabled: {
    param: MOWER_DP.WORK_ANGLE_ENABLED,
    readAvailable: schemaStated,
    type: "bool",
    kind: "boolean",
    description: "Fixed mowing angle in use (DP 130, enable_work_angle). Read-only.",
  },
  /** The mowing angle in degrees, -90 to 90 (DP 131, `work_angle`). */
  workAngle: {
    param: MOWER_DP.WORK_ANGLE,
    readAvailable: schemaStated,
    type: "number",
    unit: "°",
    kind: "degrees",
    min: -90,
    max: 90,
    description: "Mowing angle -90 to 90 degrees (DP 131, work_angle). Read-only.",
  },
  /** Whether smart no-go zones are on (DP 132, `enable_smart_forbid_zone`). */
  smartNoGoZones: {
    param: MOWER_DP.SMART_NO_GO_ZONES,
    type: "bool",
    kind: "boolean",
    description: "Smart no-go zones on (DP 132, enable_smart_forbid_zone). Read-only.",
  },
  /** Whether bird's-eye-view capture is on (DP 133, `enable_bird_view_capture`). */
  birdViewCapture: {
    param: MOWER_DP.BIRD_VIEW_CAPTURE,
    type: "bool",
    kind: "boolean",
    description: "Bird's-eye-view capture on (DP 133, enable_bird_view_capture). Read-only.",
  },
  /**
   * The network link in use (DP 134, `net_media_type`). Answers `undefined` for a value outside the
   * schema's range.
   */
  network: {
    param: MOWER_DP.NETWORK,
    readAvailable: schemaStated,
    type: "string",
    decode: (raw): MowerNetwork | undefined =>
      typeof raw === "string" && (MOWER_NETWORKS as readonly string[]).includes(raw)
        ? (raw as MowerNetwork)
        : undefined,
    decodedKind: "enum",
    decodedValues: MOWER_NETWORKS,
    description: "Network link: None, Wifi or Cellular (DP 134, net_media_type). Read-only.",
  },
  /** Whether the cellular link is enabled (DP 137, `enable_cellular`). */
  cellularEnabled: {
    param: MOWER_DP.CELLULAR_ENABLED,
    type: "bool",
    kind: "boolean",
    description: "Cellular link enabled (DP 137, enable_cellular). Read-only.",
  },
  /** Edge-following distance in millimetres (DP 139, `follow_edge_distance`), signed. */
  edgeDistance: {
    param: MOWER_DP.EDGE_DISTANCE,
    type: "number",
    unit: "mm",
    kind: "millimetres",
    min: -10000,
    max: 10000,
    description: "Edge-following distance in mm, signed (DP 139, follow_edge_distance). Read-only.",
  },
  /** Whether GPS anti-theft is on (DP 140, `gps_location_check`). */
  gpsAntiTheft: {
    param: MOWER_DP.GPS_ANTI_THEFT,
    readAvailable: schemaStated,
    type: "bool",
    kind: "boolean",
    description: "GPS anti-theft on (DP 140, gps_location_check). Read-only.",
  },
  /** Whether sparse-lawn optimisation is on (DP 141, `sparse_lawn_optimization`). */
  sparseLawnOptimization: {
    param: MOWER_DP.SPARSE_LAWN_OPTIMIZATION,
    type: "bool",
    kind: "boolean",
    description: "Sparse-lawn optimisation on (DP 141, sparse_lawn_optimization). Read-only.",
  },
} as const satisfies Members;

/**
 * Bound mower reads — the object returned by `dev.mower()`. Each getter is present only once the
 * mower has reported its data point.
 */
export type MowerActions = Surface<typeof MOWER_MEMBERS>;

/** The DP ids this capability keeps from an inbound report. */
const MOWER_DP_IDS: readonly number[] = Object.values(MOWER_DP);

/** `mower` — robot-mower state from its Tuya data points. */
export const MOWER: CapabilityModule = {
  capability: "mower",
  line: "clean",
  description: "Robot-mower state: battery, cutting height, settings and wear timers (read-only).",
  members: MOWER_MEMBERS,
  properties: propertiesOf(MOWER_MEMBERS),
  /**
   * Every robot mower. The E15's Tuya product schema states each data point; the C15's and E18's product
   * descriptions list the same identifiers and their settings bundles read them from the same data points.
   * The members those do not cover are read on the E15 alone ({@link schemaStated}).
   */
  detection: { codecs: ["mower"] },
  decodeState(signal) {
    const params = pickDpParams(signal.source === "mqtt" ? signal.dpParams : undefined, MOWER_DP_IDS);
    return params ? { params } : null;
  },
};
