import { pickDpParams } from "./access.js";
import { bundleEntry, frameCommand, thingWrite, type BundleFrame } from "./bundle.js";
import { method, propertiesOf, type Members, type Surface } from "./members.js";
import type { Command } from "../../core/contracts.js";
import type { CapabilityModule, CommandContext } from "./types.js";

/**
 * Robot-mower Tuya **DP ids** — the E15's Tuya product schema (`thing.m.device.ref.info.list` v5.4,
 * `schemaInfo.schema`, product `bvxrcjxom787vnit`). The product
 * is built on Tuya's robot-vacuum template, so ids below 101 carry that template's codes; the mower's
 * own data points are 101-146.
 *
 * Only scalar data points are named here. The Raw ones (`robot_status` 107, `battery_status` 108,
 * `map_info` 113, …) are protobuf messages this module does not decode, the `*_control` commands 103-106
 * are written through the verbs of {@link MOWER_MEMBERS}, and 102 (`device_infomation`) and 142 (`gps_info`) carry the device's network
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
  SMART_NO_GO_ZONES: 132,
  BIRD_VIEW_CAPTURE: 133,
  NETWORK: 134,
  CELLULAR_ENABLED: 137,
  EDGE_DISTANCE: 139,
  SPARSE_LAWN_OPTIMIZATION: 141,
} as const;

/** The `net_media_type` (DP 134) range, as the schema lists it. */
const MOWER_NETWORKS = ["None", "Wifi", "Cellular"] as const;

/** The mower's network link (DP 134). */
type MowerNetwork = (typeof MOWER_NETWORKS)[number];

/**
 * The settings bundles' `ecl_mow_control_start_global_clean` with `restart` true: a protobuf `Start` of
 * `seq` (1), `mode` (2) `START_MODE_GLOBAL_CLEAN` and `global_clean` (5) `{restart: true}`. `restart` false
 * continues the last run's progress instead. The generated wire data has no row for this identifier.
 */
const START_GLOBAL_CLEAN: BundleFrame = {
  transport: "dp",
  dp: 103,
  value: "08fc2a10012a020801",
  encoding: "hex",
  template: { "1": "$seq" },
};

/** A mowing verb, present where the product's settings bundle writes the mower's control commands. */
function mowVerb(command: (ctx: CommandContext) => Command | undefined, description: string) {
  return method(
    ({ ctx, sink }) =>
      (): Promise<void> =>
        sink.dispatch(command(ctx)!),
    description,
    (ctx: CommandContext) => !!bundleEntry("ecl_mow_control_start_return", ctx)?.write,
  );
}

/**
 * Every `mower` read and the mowing verbs, declared once.
 *
 * The reads have no setter. The verbs send the protobuf commands the product's settings bundle builds for
 * its `ecl_mow_control_*` actions, with the rain sensor respected and no wait for start conditions.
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
  /** Whether sparse-lawn optimisation is on (DP 141, `sparse_lawn_optimization`). */
  sparseLawnOptimization: {
    param: MOWER_DP.SPARSE_LAWN_OPTIMIZATION,
    type: "bool",
    kind: "boolean",
    description: "Sparse-lawn optimisation on (DP 141, sparse_lawn_optimization). Read-only.",
  },
  /** Mow the whole lawn from the beginning: an unfinished run's progress is dropped, not continued. */
  startMowing: mowVerb(
    (ctx) => frameCommand(START_GLOBAL_CLEAN, {}, ctx),
    "Mow the whole lawn from the beginning, dropping an unfinished run's progress (DP 103, ecl_mow_control_start_global_clean, restart true).",
  ),
  /** Pause the current job where the mower stands. */
  pauseMowing: mowVerb(
    (ctx) => thingWrite("ecl_mow_control_pause", "{}", ctx),
    "Pause the current job (DP 105, ecl_mow_control_pause).",
  ),
  /** Carry on with a paused job. */
  resumeMowing: mowVerb(
    (ctx) => thingWrite("ecl_mow_control_resume", JSON.stringify({ ignore_rain_sensor: false }), ctx),
    "Resume a paused job (DP 106, ecl_mow_control_resume).",
  ),
  /** Return to the base station. */
  returnToDock: mowVerb(
    (ctx) => thingWrite("ecl_mow_control_start_return", JSON.stringify({ wait_condition: false }), ctx),
    "Return to the base station (DP 103, ecl_mow_control_start_return).",
  ),
} as const satisfies Members;

/**
 * Bound mower reads and verbs — the object returned by `dev.mower()`. Each getter is present only once the
 * mower has reported its data point, each verb where the product's settings bundle writes it.
 */
export type MowerActions = Surface<typeof MOWER_MEMBERS>;

/** The DP ids this capability keeps from an inbound report. */
const MOWER_DP_IDS: readonly number[] = Object.values(MOWER_DP);

/** `mower` — robot-mower state from its Tuya data points, and the mowing verbs. */
export const MOWER: CapabilityModule = {
  capability: "mower",
  line: "clean",
  description:
    "Robot-mower state: battery, cutting height, settings and wear timers, and start, pause, resume and dock.",
  members: MOWER_MEMBERS,
  properties: propertiesOf(MOWER_MEMBERS),
  /** Every robot mower: the products' descriptions and settings bundles share one data-point space. */
  detection: { codecs: ["mower"] },
  decodeState(signal) {
    const params = pickDpParams(signal.source === "mqtt" ? signal.dpParams : undefined, MOWER_DP_IDS);
    return params ? { params } : null;
  },
};
