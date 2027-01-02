/**
 * DeviceRegistry — the device list/record/capability-resolution collaborator behind {@link EufyMega}.
 *
 * The facade owns orchestration + event fan-out; this owns the resolution logic: fetching + merging
 * the (house-scoped, quirky) device list and resolving which capability set a P2P frame's (station,
 * channel) belongs to (a hot-path cache). Isolated here so the
 * tricky bits are unit-testable with a fake `mega` — the facade stays pure wiring. It never names a
 * capability or a wire; it maps records to the model's `resolveDevice`/`inspectParams`.
 */
import { MegaHttpClient, SessionExpiredError } from "../transport/http/mega-client.js";
import { noopLogger, type Logger } from "../core/logger.js";
import {
  resolvedStationSn,
  stationChannels,
  stationOf,
  type StationChannel,
} from "../transport/p2p/station-channels.js";
import { parseAiotDpReport } from "../transport/mqtt/dp-codec.js";
import { classifyDevice, type DeviceClass, type EufyDevice, type RealtimeKind } from "../core/types.js";
import { inspectParams, resolveDevice, type Capability, type Codec, type DeviceInspection } from "../model/index.js";
import { hasDetectionRule, keepDetectionRule } from "../model/capabilities/nvr-detection.js";
import { parseThingsList, resolveThing, type ThingDescription } from "../model/capabilities/thing-description.js";

/**
 * Read a non-empty string field off a raw device record, tolerating the app's `deviceParams` nesting
 * (the v6 app resolves e.g. firmware as `record.deviceParams?.main_sw_version ?? record.main_sw_version`).
 * Returns `undefined` for a missing or empty value, so a blank firmware never surfaces as `""`.
 */
export function recordString(raw: Record<string, unknown>, key: string): string | undefined {
  const nested = (raw.deviceParams as Record<string, unknown> | undefined)?.[key];
  const v = typeof nested === "string" && nested ? nested : raw[key];
  return typeof v === "string" && v ? v : undefined;
}

/**
 * The product code the app keys a device's thing description and settings bundle by (`MegaDevice.devicePn`):
 * the record's `device_new_pn`, else its `device_model`.
 */
export const thingCode = (dev: EufyDevice): string =>
  recordString((dev.raw ?? {}) as Record<string, unknown>, "device_new_pn") ?? dev.model ?? "";

/** The house a listed device is in: its record's own `house_id`, absent where that is empty. */
function houseOf(raw: { house_id?: unknown }): { houseId?: string } {
  return typeof raw.house_id === "string" && raw.house_id ? { houseId: raw.house_id } : {};
}

/** The device-record shape {@link EufyMega.getDevice}/`commandContext` resolve a serial to. */
export interface DeviceRecord {
  deviceType?: number;
  model?: string;
  category?: string;
  /**
   * The app-shown device name: `alias_name` first on a vacuum, `device_name` first otherwise;
   * see {@link CloudRecord.name}.
   */
  name?: string;
  /** Parent HomeBase serial when attached (topology signal; see {@link CloudRecord.parentSn}). */
  parentSn?: string;
  params: Record<number, string>;
  /** Per-param `update_time` in **unix seconds** (see {@link EufyDevice.paramUpdatedAt}). */
  paramUpdatedAt: Record<number, number>;
  /**
   * State the device reported over its realtime wire, as ids in its own param namespace.
   *
   * Kept apart from {@link params} rather than merged into it because the two differ in source and
   * staleness: cloud params are a slow server-side heartbeat snapshot, these are the device's own live
   * report. Capability detection reads only `params`, so a realtime id can never steer which
   * capabilities a device is judged to have.
   */
  dpParams?: Record<number, string>;
  /** The product's thing description (see {@link CloudRecord.things}). */
  things?: ThingDescription;
}

/**
 * One param that changed value between two polls — the input the facade turns into a
 * `source:"poll"` inbound signal. Carries the whole post-change param map so a capability that needs
 * sibling params to interpret the change can read them.
 */
export interface ParamChange {
  deviceSn: string;
  paramType: number;
  from: string;
  to: string;
  params: Record<number, string>;
}

/**
 * What one poll pass observed: params whose value moved, devices that joined or left the account, and
 * devices that merely re-reported. All four come from a single device-list fetch.
 */
export interface PollDiff {
  params: ParamChange[];
  added: EufyDevice[];
  removed: EufyDevice[];
  /**
   * Devices whose {@link EufyDevice.lastSeenMs} advanced since the previous pass — fresh proof the
   * device is alive, tracked apart from {@link params} because the cloud can re-stamp a param with an
   * unchanged VALUE. That is no state change to report, but it is a liveness signal. A device seen for
   * the first time is absent here: first sight is discovery, not a transition.
   */
  reported: EufyDevice[];
}

/**
 * One device as the previous poll pass SAW it — the values the next diff compares against, copied out of the
 * record rather than referencing it.
 *
 * The record travels along only so a departed device can still be reported whole; nothing reads its params.
 */
interface PolledState {
  device: EufyDevice;
  lastSeenMs?: number;
  params: Record<number, string>;
}

const polledState = (device: EufyDevice): PolledState => ({
  device,
  lastSeenMs: device.lastSeenMs,
  params: { ...device.params },
});

/** The param a PoE camera on an NVR keeps its detection rule on. */
const AI_DETECT_TYPE = 1298;

/** One `{param_type, param_value, update_time}` entry as the cloud delivers it, in either param list. */
interface RawParam {
  param_type?: number;
  param_value?: unknown;
  update_time?: unknown;
}

/**
 * The smallest `update_time` read as milliseconds: unix seconds reach it in the year 33658, unix milliseconds
 * passed it in September 2001.
 */
const MS_STAMP_FLOOR = 1e12;

/**
 * Merge a raw param array into `params` (value) + `paramUpdatedAt` (freshness), in place.
 *
 * `update_time` is the wire's own **unix-seconds** stamp, except on some locks' records, which stamp
 * milliseconds; a stamp of at least {@link MS_STAMP_FLOOR} is converted to seconds. It is optional per
 * entry, so a param without
 * one contributes a value and no timestamp rather than a zero — a fake `0` would read as "last seen in
 * 1970" and poison {@link lastSeenMsOf}. An entry with no `param_value` is skipped entirely rather than
 * stringified: `"undefined"` would be indistinguishable from a real value, and the id would still land
 * in `ctx.paramIds` and evidence-gate a typed read into existence. Shared by both param sources (the
 * device list and the per-device live list) so the two can never drift apart.
 */
function mergeParams(
  raw: readonly RawParam[] | undefined,
  params: Record<number, string>,
  paramUpdatedAt: Record<number, number>,
): void {
  for (const p of raw ?? []) {
    if (!p || p.param_type == null || p.param_value == null) continue;
    params[p.param_type] = String(p.param_value);
    const ts = Number(p.update_time);
    if (Number.isFinite(ts) && ts > 0) paramUpdatedAt[p.param_type] = ts >= MS_STAMP_FLOOR ? Math.floor(ts / 1000) : ts;
  }
}

/** The later of two optional times in ms, or `undefined` when neither is known. */
function newest(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined ? b : b === undefined ? a : Math.max(a, b);
}

/**
 * The freshest param timestamp as **milliseconds**, or `undefined` when nothing was stamped — the
 * derivation behind {@link EufyDevice.lastSeenMs}. Converts from the wire's seconds exactly once, here.
 */
function lastSeenMsOf(paramUpdatedAt: Record<number, number>): number | undefined {
  let newest = 0;
  for (const ts of Object.values(paramUpdatedAt)) if (ts > newest) newest = ts;
  return newest > 0 ? newest * 1000 : undefined;
}

/**
 * A resolved {@link Codec} → the coarse {@link DeviceClass}.
 *
 * Derived rather than listed: `codecForType` already owns the DeviceType space and treats camera as the
 * residual bucket, so a newly-released SKU classifies correctly with no edit here. `lock`, `keypad` and
 * `display` collapse to `"other"` because `DeviceClass` is intentionally coarse — the precise kind is
 * named by the capabilities.
 */
const CLASS_BY_CODEC: Record<Codec, DeviceClass> = {
  station: "homebase",
  camera: "camera",
  sensor: "sensor",
  vacuum: "vacuum",
  mower: "mower",
  lock: "other",
  keypad: "other",
  light: "light",
  printer: "printer",
  display: "other",
  tracker: "other",
  care: "other",
};

/**
 * The coarse {@link DeviceClass} for a resolved codec, given how the device is driven.
 *
 * `camera` is the codec space's RESIDUAL bucket — anything in the security DeviceType range that no
 * other rule claimed, plus the final fallback for a record nothing recognised. That default is right
 * for a P2P device (the security ecosystem really is overwhelmingly cameras) and wrong for anything
 * else: a home appliance on secure MQTT that reaches the fallback is unclassified, not a camera. Those
 * report `"other"` rather than a confident wrong answer, on the same grounds as never shipping a
 * guessed param.
 */
function deviceClassOf(codec: Codec, realtime: RealtimeKind): DeviceClass {
  const cls = CLASS_BY_CODEC[codec];
  return cls === "camera" && realtime !== "p2p" ? "other" : cls;
}

/**
 * On vacuum records `device_name` holds the product label and `alias_name` holds the user's name, so the
 * alias is read first; every other class reads `device_name` first.
 */
function recordName(raw: any, deviceClass: DeviceClass): string | undefined {
  if (deviceClass === "vacuum") {
    return raw.alias_name || raw.device_alias_name || raw.device_name || undefined;
  }
  return raw.device_name ?? raw.device_alias_name ?? raw.alias_name;
}

export interface DeviceRegistryDeps {
  mega: MegaHttpClient;
  /** Surface a non-fatal fetch error (a house/body query that failed) without aborting the merge. */
  onError: (e: unknown) => void;
  /** Diagnostics sink for facts that are NOT errors (an optional source that is unavailable). */
  logger?: Logger;
  /** Sees the devices each successful fetch returned, once per published list, excluding kept rows. */
  onListFetched?: (devices: EufyDevice[]) => void;
}

/**
 * How long a fetched device list is reused by {@link DeviceRegistry.refreshedList}.
 *
 * The list is account-wide (`get_house_list` plus one `get_devs_list` per house), so a fleet resolved on a cold
 * cache must not trigger one fetch per device.
 */
const LIST_REUSE_MS = 5_000;

export class DeviceRegistry {
  private readonly mega: MegaHttpClient;
  private readonly onError: (e: unknown) => void;
  private readonly logger: Logger;
  private readonly onListFetched?: (devices: EufyDevice[]) => void;
  private devices: EufyDevice[] = [];
  /** Per-(station, channel) capability cache for {@link capabilitiesForFrame}; `null` = negative hit. */
  private readonly frameCapsCache = new Map<string, ReadonlySet<Capability> | null>();
  /** {@link stationChannels} of {@link channelMapFor}, the roster it was computed over. */
  private channelMap = new Map<string, StationChannel>();
  private channelMapFor?: EufyDevice[];
  /** One in-flight device-list fetch shared by every caller that wants a fresher list. See {@link refreshedList}. */
  private listInFlight?: Promise<EufyDevice[]>;
  /** Refreshes are ordered by start. Only a newer published list can displace an in-flight result. */
  private requestedList = 0;
  private publishedList = 0;
  /** Fresh rows of the current list until a host fetch reads their params. Cached rows never qualify. */
  private pendingParams?: EufyDevice[];
  /** When {@link getDevices} last resolved, so a burst of {@link refreshedList} callers shares one list. */
  private listFetchedAtMs = 0;
  /** Per-serial capability cache for {@link capabilitiesForDevice}; `null` = negative hit. */
  private readonly deviceCapsCache = new Map<string, ReadonlySet<Capability> | null>();
  /** Per-serial cloud data points of an AIoT robot, joined beneath the params in {@link record} — see {@link loadCloudDps}. */
  private readonly cloudDps = new Map<string, Record<number, string>>();
  /** Per-product-code thing description — see {@link loadThings}; `undefined` for a code the cloud returned none for. */
  private readonly things = new Map<string, ThingDescription | undefined>();
  /** Per-serial realtime state, keyed by param id in the device's own namespace (see {@link DeviceRecord.dpParams}). */
  private readonly dpParams = new Map<string, Record<number, string>>();
  /** Callers blocked in {@link awaitRealtimeState}, released by the device's first report. */
  private readonly stateWaiters = new Map<string, Set<() => void>>();
  /**
   * Whether the last {@link getDevices} lost at least one query, `true` until one completes. The house-scoped
   * fetch tolerates a failing house/body call so a partial outage still yields devices — but the result is then
   * a SUBSET, so a missing device is not a removal.
   */
  lastRefreshPartial = true;
  /**
   * The roster {@link pollChanges} last diffed against, and whether it was complete.
   *
   * Held separately from {@link devices} because that cache is refreshed by anything that needs a
   * device — a host's own `getDevices()`, a command sink resolving a serial before an on-demand P2P
   * open. Diffing the shared cache in place would let any of those silently absorb the delta, and the
   * next poll would then see an unchanged account and emit nothing. The first list fetched is the first baseline
   * ({@link seedPollSnapshot}); `undefined` = no list yet.
   *
   * It holds the VALUES the diff reads, never the records themselves. Sharing the records lets anything that
   * updates one in place rewrite the baseline before the next pass can diff against it — and the realtime
   * path does exactly that to `lastSeenMs`: a station's report stamps the record the baseline is holding, so
   * the next pass compares the cloud's older timestamp against a baseline already advanced to now and
   * reports nothing. Every device that reports over realtime loses its poll liveness signal that way.
   *
   * The params are copied for the same reason, against a mutation no current path performs: nothing writes
   * into a record's param map in place today (a realtime report lands in its own map, and a refetch rebuilds
   * the record), so that half is a latent hazard rather than an observed one — copied because the diff
   * cannot tell the difference and the cost is one shallow copy per device per pass.
   */
  private pollSnapshot?: { devices: Map<string, PolledState>; complete: boolean };

  constructor(deps: DeviceRegistryDeps) {
    this.mega = deps.mega;
    this.onError = deps.onError;
    this.logger = deps.logger ?? noopLogger;
    this.onListFetched = deps.onListFetched;
  }

  /** The current device cache (last {@link getDevices} result). */
  list(): EufyDevice[] {
    return this.devices;
  }

  /**
   * List + classify devices across all houses (mega API). Each device is tagged
   * with its API backend + realtime transport (see classifyDevice). Camera/
   * HomeBase records still appear here for inventory; driving them is P2P. Each `get_devs_list` asks for a gzipped
   * reply (`X-Accept-Encoding: gzip`), as the app's `HouseNetApi.getDeviceList` does.
   *
   * A failing house/body query is tolerated so a partial outage still yields devices — but the result
   * is then a SUBSET, and devices it didn't return are KEPT from the previous list rather than dropped.
   * Replacing wholesale would empty the cache during an outage, breaking every serial lookup the
   * command sink and event fan-out depend on, and would then present the whole account as newly
   * discovered once the next refresh succeeded. {@link lastRefreshPartial} records that this happened.
   *
   * A newer refresh takes precedence if it returned any devices or completed every query.
   * An older request then answers with that list, keeping its rows, data points and completeness
   * together. Only a host fetch asks for params, once per list and only for fresh rows.
   *
   * A **rejected session** is the one failure not tolerated that way, because it is not a subset of
   * anything: every query fails identically, so what is left to return is nothing on a fresh client — an
   * empty account that reads exactly like an account with no devices. The transport has already tried to
   * replace the token by logging in again, so reaching here means it could not, and the caller is the one
   * who has to know. It rejects; the devices it already knew stay known.
   */
  async getDevices(readParams = true): Promise<EufyDevice[]> {
    const request = ++this.requestedList;
    // get_devs_list is quirkily house-scoped: the bare {} call returns a set
    // that the per-house calls may NOT, and vice-versa. Query {} AND every
    // house_id, then merge + dedupe by serial.
    const bodies: Array<{ house_id?: string }> = [{}];
    let partial = false;
    try {
      const houses = await this.mega.post<{ house_infos?: Array<{ house_id: string }> }>(
        "house",
        "/app/house/get_house_list",
      );
      for (const h of houses.house_infos ?? []) bodies.push({ house_id: h.house_id });
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      partial = true;
      this.onError(e);
    }

    const seen = new Map<string, EufyDevice>();
    for (const body of bodies) {
      let res: { devices?: any[] };
      try {
        res = await this.mega.post<{ devices?: any[] }>("house", "/app/house/get_devs_list", body, {
          "x-accept-encoding": "gzip",
        });
      } catch (e) {
        if (e instanceof SessionExpiredError) throw e;
        partial = true;
        this.onError(e);
        continue;
      }
      for (const raw of res.devices ?? []) {
        if (!raw?.device_sn) continue;
        const c = classifyDevice(raw);
        const params: Record<number, string> = {};
        const paramUpdatedAt: Record<number, number> = {};
        mergeParams(raw.params, params, paramUpdatedAt);
        const codec = resolveDevice({
          deviceType: raw.device_type,
          model: raw.device_model,
          category: raw.category,
          params,
        }).codec;
        const deviceClass = deviceClassOf(codec, c.realtime);
        seen.set(raw.device_sn, {
          sn: raw.device_sn,
          name: recordName(raw, deviceClass),
          model: raw.device_model,
          stationSn: params[6271] === "1" ? raw.device_sn : resolvedStationSn(raw, raw.device_sn),
          ...(typeof raw.device_channel === "number" ? { channel: raw.device_channel } : {}),
          p2pDid: raw.p2p_did,
          ...(raw.member
            ? { memberType: typeof raw.member.member_type === "number" ? raw.member.member_type : 0 }
            : {}),
          ...houseOf(raw),
          params,
          paramUpdatedAt,
          lastSeenMs: lastSeenMsOf(paramUpdatedAt),
          raw,
          deviceClass,
          ...c,
        });
      }
    }
    const reports = new Map<string, Record<number, string>>();
    await this.loadCloudDps(seen, reports);
    await this.loadThings(seen);
    if (request > this.publishedList) {
      if (!partial || seen.size) this.publishedList = request;
      for (const [sn, report] of reports) this.cloudDps.set(sn, report);
      this.lastRefreshPartial = partial;
      this.listFetchedAtMs = Date.now();
      this.pendingParams = [...seen.values()];
      for (const prev of this.devices) {
        const current = seen.get(prev.sn);
        if (current) {
          current.lastSeenMs = newest(current.lastSeenMs, prev.lastSeenMs);
          current.params = this.keepRule(current, current.params ?? {});
        } else if (partial) seen.set(prev.sn, prev);
      }
      this.devices = [...seen.values()];
      this.seedPollSnapshot(partial);
      this.frameCapsCache.clear();
      this.deviceCapsCache.clear();
    }
    if (readParams && this.pendingParams) {
      const fetched = this.pendingParams;
      this.pendingParams = undefined;
      this.onListFetched?.(fetched);
    }
    return this.devices;
  }

  /**
   * Re-fetch the device list once and report what changed: params whose VALUE moved, plus devices that
   * joined or left the account.
   *
   * Diffs the bulk list rather than polling devices one by one — `getDevices()` already refreshes the
   * whole account in one house-scoped pass, so per-device fetching would multiply requests for the same
   * data, and roster changes fall out of the same response for free.
   *
   * A param is a change only if it existed before with a different value. Newly-appeared params and
   * every param of a newly-appeared device are NOT changes: a device showing up for the first time is
   * discovery (reported as `added`), and treating its whole param set as changes would fire a burst of
   * phantom state events on the first poll.
   *
   * Both halves of the roster diff are gated on the baseline being trustworthy, in opposite directions.
   * `removed` is suppressed when THIS refresh was {@link lastRefreshPartial} — a failed house query
   * yields a subset of the account, and reporting those absences as removals would report a device that
   * is simply unqueried as gone. `added` is suppressed when the PREVIOUS snapshot was
   * incomplete, for the mirror-image reason: a device missing from a partial baseline is not new, and
   * announcing it would present a chunk of an existing account as freshly discovered.
   *
   * The first list fetched is the baseline, not a pairing burst, so a first pass reports only what changed
   * since. {@link getDevices} enumerates what exists.
   *
   * The list and completeness come from the same publication. A concurrent refresh can publish after
   * the fetch resolves and before the poll resumes.
   *
   * The poll reads no params: the app reads them on cold start and resume, never on a timer, and a timed read
   * wakes every standalone battery camera.
   */
  async pollChanges(): Promise<PollDiff> {
    await this.getDevices(false);
    const base = this.pollSnapshot;
    const params: ParamChange[] = [];
    const added: EufyDevice[] = [];
    const reported: EufyDevice[] = [];
    const devices = this.devices;
    for (const dev of devices) {
      const prev = base?.devices.get(dev.sn);
      if (!prev) {
        if (base?.complete) added.push(dev);
        continue;
      }
      if (dev.lastSeenMs !== undefined && (prev.lastSeenMs === undefined || dev.lastSeenMs > prev.lastSeenMs))
        reported.push(dev);
      const now = dev.params ?? {};
      const was = prev.params ?? {};
      for (const [key, to] of Object.entries(now)) {
        const paramType = Number(key);
        const from = was[paramType];
        if (from !== undefined && from !== to) params.push({ deviceSn: dev.sn, paramType, from, to, params: now });
      }
    }
    const present = new Set(devices.map((d) => d.sn));
    const removed =
      this.lastRefreshPartial || !base
        ? []
        : [...base.devices.entries()].filter(([sn]) => !present.has(sn)).map(([, state]) => state.device);
    this.pollSnapshot = {
      devices: new Map(devices.map((d) => [d.sn, polledState(d)])),
      complete: !this.lastRefreshPartial,
    };
    return { params, added, removed, reported };
  }

  /**
   * Take a published list as what the next poll diffs against, for every device no baseline holds yet: a
   * {@link Device} built from that list has to see a change made before the first poll. A complete baseline is
   * left alone, so a refresh between polls absorbs neither a change nor a pairing.
   */
  private seedPollSnapshot(partial: boolean): void {
    if (this.pollSnapshot?.complete) return;
    this.pollSnapshot ??= { devices: new Map(), complete: !partial };
    for (const dev of this.devices)
      if (!this.pollSnapshot.devices.has(dev.sn)) this.pollSnapshot.devices.set(dev.sn, polledState(dev));
  }

  /** Devices driven over eufy secure-MQTT — named positively (not "everything that isn't P2P"), so a
   * device on another realtime plane (e.g. a printer's `ankermake-mqtt`) is not swept onto this one. */
  mqttDevices(): EufyDevice[] {
    return this.devices.filter((d) => d.realtime === "smqtt");
  }

  /** Devices that require P2P (cameras/HomeBases). */
  p2pDevices(): EufyDevice[] {
    return this.devices.filter((d) => d.realtime === "p2p");
  }

  /**
   * Resolve a serial to its cached {@link EufyDevice}, **throwing if it isn't loaded** — the loud
   * synchronous lookup the facade's command sink uses before asking a transport stack whether it claims
   * the device (`P2PCommandRouter.claimsDevice` / `MqttCommandRouter.claimsDevice`). A routing decision
   * must never fall back on a missing record (an unknown serial silently routing to the wrong transport
   * would misroute a fire-and-forget command with no error). Registry owns record resolution; the
   * transport stacks own the claim predicate over the record.
   */
  require(sn: string): EufyDevice {
    const dev = this.devices.find((d) => d.sn === sn);
    if (!dev) {
      throw new Error(`device ${sn} not loaded (have: ${this.devices.map((d) => d.sn).join(", ") || "none"})`);
    }
    return dev;
  }

  /**
   * Hold an AIoT robot's cloud data points: the cloud's last-known value of each one it has reported,
   * from `getDeviceRelationList`'s per-device `dps`.
   *
   * The device list carries only some of a robot's data points, so a point the robot publishes on change
   * alone (its scene list, its schedules, its consumables) has no value until it next reports. The
   * relation list holds every one, for an account the robot is shared with as well as its owner.
   *
   * Kept apart from the device list's params rather than merged into them: those are what a poll diffs,
   * and a diff retires the realtime report for that id, so a cloud value lagging the robot's last report
   * would replace it. {@link record} joins this beneath both halves. A failure keeps what was held.
   */
  private async loadCloudDps(
    seen: Map<string, EufyDevice>,
    reports: Map<string, Record<number, string>>,
  ): Promise<void> {
    let res: { devices?: Array<{ device?: { device_sn?: string; dps?: unknown } }> };
    try {
      res = await this.mega.getDeviceRelationList();
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      this.logger.debug(`[registry] device relation list unavailable: ${(e as Error)?.message ?? e}`);
      return;
    }
    for (const entry of res.devices ?? []) {
      const sn = entry?.device?.device_sn;
      const dps = parseAiotDpReport({ payload: entry?.device?.dps });
      if (sn && seen.has(sn) && dps) reports.set(sn, dps);
    }
  }

  /** The default value of a property of `sn`'s product description, as the description states it. */
  thingDefault(sn: string, identifier: string): string | undefined {
    const dev = this.devices.find((d) => d.sn === sn);
    return this.things.get(dev ? thingCode(dev) : "")?.properties[identifier]?.defaultValue;
  }

  /** `sn`'s product description resolved for its listed record ({@link thingsFor}). */
  thingsOf(sn: string): ThingDescription | undefined {
    const dev = this.devices.find((d) => d.sn === sn);
    return dev && this.thingsFor(dev, stationOf(dev), dev.params ?? {});
  }

  /**
   * The device's product description resolved for this device ({@link resolveThing}): against its serial
   * and firmware (`main_sw_version`), the station it is reached through and that station's firmware, the
   * account's country and its reported params.
   */
  private thingsFor(dev: EufyDevice, station: string, params: Record<number, string>): ThingDescription | undefined {
    const td = this.things.get(thingCode(dev));
    if (!td) return undefined;
    const firmware = (d?: EufyDevice) => recordString((d?.raw ?? {}) as Record<string, unknown>, "main_sw_version");
    return resolveThing(td, {
      serial: dev.sn,
      firmwareVersion: firmware(dev),
      stationSerial: station,
      stationFirmwareVersion: firmware(this.devices.find((d) => d.sn === station)),
      country: this.mega.countryCode,
      params,
      record: dev.raw as Record<string, unknown> | undefined,
    });
  }

  /**
   * Fetch, once per start, the thing description of each product code the account has, in one
   * `get_things_list` call. A failed call is logged and asked again on the next refresh.
   */
  private async loadThings(seen: Map<string, EufyDevice>): Promise<void> {
    const codes = [...new Set([...seen.values()].map(thingCode))].filter((c) => c && !this.things.has(c));
    if (!codes.length) return;
    let parsed: Readonly<Record<string, ThingDescription>>;
    try {
      parsed = parseThingsList(await this.mega.getThingsList(codes));
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      this.logger.debug(`[registry] thing descriptions unavailable: ${(e as Error)?.message ?? e}`);
      return;
    }
    for (const code of codes) this.things.set(code, parsed[code] ?? this.things.get(code));
  }

  /**
   * Resolve a serial to a {@link DeviceRecord} with current params: the device-list params, with an AIoT
   * robot's cloud data points ({@link loadCloudDps}) beneath them, filling only ids the list does not carry.
   *
   * Reads the cached list, as the app does: it re-fetches the list on home resume, cold start and after its
   * own account changes, never on a device read. Only a serial the cache doesn't hold (a cold start) fetches,
   * through {@link refreshedList}; a dead session propagates. The host's {@link getDevices}, the poll and the
   * realtime paths are what move the params after that.
   *
   * Shared by {@link EufyMega.getDevice} / {@link EufyMega.inspectDevice} / `commandContext`.
   */
  async record(sn: string): Promise<DeviceRecord> {
    const dev = this.devices.find((d) => d.sn === sn) ?? (await this.refreshedList(sn));
    if (!dev) throw new Error(`device ${sn} not found (have: ${this.devices.map((d) => d.sn).join(", ")})`);

    const params: Record<number, string> = { ...this.cloudDps.get(sn), ...(dev.params ?? {}) };
    const paramUpdatedAt: Record<number, number> = { ...(dev.paramUpdatedAt ?? {}) };

    const raw = dev.raw as Record<string, unknown> | undefined;
    const deviceType = typeof raw?.["device_type"] === "number" ? (raw["device_type"] as number) : undefined;
    const station = stationOf(dev);
    return {
      deviceType,
      model: dev.model,
      category: dev.category,
      name: dev.name,
      parentSn: station === sn ? undefined : station,
      params,
      paramUpdatedAt,
      dpParams: this.dpParams.get(sn),
      things: this.thingsFor(dev, station, params),
    };
  }

  /**
   * Re-fetch the device list, coalescing concurrent callers onto one in-flight fetch and reusing one
   * younger than {@link LIST_REUSE_MS}. Answers with this serial's record from that list, or `undefined`.
   *
   * The list is account-wide (`get_house_list` plus one `get_devs_list` per house), so without this a refresh
   * cycle over N devices would multiply into N of those bursts — and every fetch clears the capability caches,
   * so they would stop working. One fetch serves every device that wants the same answer.
   *
   * Only a fetch that RESOLVED opens the reuse window. {@link getDevices} tolerates a failing house/body
   * query as a partial and answers anyway, so an outage still holds the window on purpose — retrying per
   * device is how one outage becomes N bursts. What must not hold it is the one failure that rejects: a dead
   * session, which also propagates rather than degrading to `undefined`, because answering "no such device"
   * for an expired token is the same lie {@link getDevices} stopped telling, one level down.
   */
  async refreshedList(sn: string): Promise<EufyDevice | undefined> {
    if (Date.now() - this.listFetchedAtMs < LIST_REUSE_MS) return this.devices.find((d) => d.sn === sn);
    this.listInFlight ??= this.getDevices(false).finally(() => {
      this.listInFlight = undefined;
    });
    try {
      return (await this.listInFlight).find((d) => d.sn === sn);
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      return undefined;
    }
  }

  /**
   * Record that `sn` was heard on a realtime wire at `atMs`, advancing its {@link EufyDevice.lastSeenMs}.
   *
   * Only ever moves the time forward, and survives a {@link getDevices} rebuild.
   */
  markSeen(sn: string, atMs: number): void {
    const dev = this.devices.find((d) => d.sn === sn);
    if (dev) dev.lastSeenMs = newest(dev.lastSeenMs, atMs);
  }

  /**
   * Record state a device reported over its realtime wire, merging into whatever it last reported.
   *
   * Merged rather than replaced because a report can be partial — a status frame that omits a field is
   * silent about it, not asserting it went away. Marks the device seen and drops its capability cache,
   * since a newly-reported id can widen the evidence-gated read surface.
   *
   * What lands here outranks the cloud half in {@link record}, and stays there until
   * {@link retireRealtimeParams} says the cloud has moved that id itself.
   */
  applyRealtimeParams(sn: string, params: Record<number, string>): void {
    if (!Object.keys(params).length) return;
    this.dpParams.set(sn, { ...this.dpParams.get(sn), ...params });
    this.markSeen(sn, Date.now());
    this.deviceCapsCache.delete(sn);
    const waiters = this.stateWaiters.get(sn);
    if (waiters) {
      this.stateWaiters.delete(sn);
      for (const resolve of waiters) resolve();
    }
  }

  /**
   * Drop this device's reported value for these param ids, because the CLOUD has since been observed to
   * move them — {@link EufyMega} calls this with the ids of a poll diff.
   *
   * {@link record} joins the two halves by letting the report win, which is right only while the report
   * is the fresher of the two: the cloud list carries a pre-report value long after the device
   * volunteered the new one, so without that precedence an open door reads as closed. A poll diff on the
   * same id is the cloud stating a transition it observed, which ends the lag the report was standing in
   * for. Leaving the report in place would make it outrank the cloud permanently, and every later join
   * would revert that id to a value the cloud has already superseded.
   *
   * Ids alone, never a value: this says the report is out of date, not what replaced it. The replacement
   * is already in the cloud half, and writing it in here would put one value in two maps for the next
   * change to disagree about.
   *
   * The capability cache is deliberately NOT dropped: an id stops being remembered here, but the device
   * did report it, and evidence-gated reads are granted on having reported — retracting that would take
   * a getter away from a `Device` that legitimately earned it. The map itself stays for the same reason
   * even once emptied, since its presence is what {@link hasRealtimeState} answers "this device has
   * reported" from, and a device does not become one that never reported.
   */
  retireRealtimeParams(sn: string, paramTypes: readonly number[]): void {
    const reported = this.dpParams.get(sn);
    if (!reported) return;
    for (const paramType of paramTypes) delete reported[paramType];
  }

  /** One param's current value: the device's realtime report, else the cloud list's. */
  paramOf(sn: string, paramType: number): string | undefined {
    return this.dpParams.get(sn)?.[paramType] ?? this.devices.find((d) => d.sn === sn)?.params?.[paramType];
  }

  /** `params` as reported for this device, a bare detection mask completed from the rule known before. */
  keepRule<T extends Record<number, string>>(device: EufyDevice | undefined, params: T): T {
    const next = params[AI_DETECT_TYPE];
    if (!device || next === undefined || !hasDetectionRule(device.model, device.stationSn)) return params;
    return { ...params, [AI_DETECT_TYPE]: keepDetectionRule(this.paramOf(device.sn, AI_DETECT_TYPE), next) };
  }

  /** Whether this device has reported any realtime state yet. */
  hasRealtimeState(sn: string): boolean {
    return !!this.dpParams.get(sn);
  }

  /**
   * Resolve once this device reports realtime state, or after `timeoutMs` — whichever comes first.
   *
   * Exists because the typed read getters are evidence-gated at BIND time: a device resolved before its
   * first report gets no getters, and would keep none however much state arrived afterwards. Resolving
   * (not rejecting) on timeout keeps a silent device merely read-less rather than unusable.
   */
  awaitRealtimeState(sn: string, timeoutMs: number): Promise<void> {
    if (this.hasRealtimeState(sn) || timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.stateWaiters.get(sn)?.delete(done);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const set = this.stateWaiters.get(sn) ?? new Set();
      set.add(done);
      this.stateWaiters.set(sn, set);
    });
  }

  /**
   * Inspect one device by serial: resolve its codec/capabilities, cross-reference every reported
   * `param_type` against the param dictionary, and emit a paste-ready `registry.ts` row plus
   * dictionary snippets for anything unknown.
   */
  async inspectDevice(sn: string): Promise<DeviceInspection> {
    return inspectParams(await this.record(sn), sn);
  }

  /**
   * The serial of the device a P2P frame belongs to, resolved by the same `(station, channel)` pair
   * as {@link capabilitiesForFrame} — the identity half of the same question.
   *
   * A frame-sourced semantic event carries the STATION only, which cannot say which attached device
   * reported it: a station fans several same-kind sensors out by channel, so two entry sensors on one
   * hub would emit indistinguishable events. The facade enriches the payload with this.
   */
  serialForFrame(stationSn: string, channel: number): string | undefined {
    return this.deviceForFrame(stationSn, channel)?.sn;
  }

  /**
   * The device a `(station, channel)` pair refers to — a station fans out to attached devices by
   * `device_channel`, while a standalone device is its own station at channel 0.
   *
   * A device claims a channel only when its record actually STATES one that no other device attached to
   * the same station also states ({@link stationChannels}). Treating a missing `device_channel` as 0, or
   * letting two claimants of one channel both hold it, leaves the winner to cloud list order — which a
   * partial refresh reorders — so the same frame resolves to different devices across refreshes. The resolved
   * serial decides where realtime state is written, not just which decoders may run, so an ambiguous answer
   * writes one device's params onto another.
   *
   * An attached device that names the channel wins over the station itself, which is what a station
   * fanning traffic out by channel means. A channel two attached devices both state belongs to one of them,
   * which cannot be told apart, so it answers nothing rather than the station. The station answers for
   * channel 0 only when nothing attached states it, which is also the standalone case (a device is its own
   * station).
   */
  private deviceForFrame(stationSn: string, channel: number): EufyDevice | undefined {
    const channels = this.stationChannelMap();
    let claimed = false;
    for (const d of this.devices) {
      if (d.sn === stationSn || stationOf(d) !== stationSn) continue;
      const c = channels.get(d.sn);
      if (c && "channel" in c && c.channel === channel) return d;
      if (c && "claimed" in c && c.claimed === channel) claimed = true;
    }
    if (claimed) return undefined;
    return channel === 0 ? this.devices.find((d) => d.sn === stationSn) : undefined;
  }

  /** {@link stationChannels} over the current roster, recomputed only when the roster itself is replaced. */
  private stationChannelMap(): Map<string, StationChannel> {
    if (this.channelMapFor !== this.devices) {
      this.channelMap = stationChannels(this.devices);
      this.channelMapFor = this.devices;
    }
    return this.channelMap;
  }

  /**
   * Resolve the capability set of the device a P2P frame belongs to — the `(station, channel)` pair
   * (a station fans out to attached devices by `device_channel`; a standalone device is its own
   * station at channel 0). Used to gate the p2p-frame escape-hatch decoders.
   *
   * Runs on the P2P data hot path, so it is synchronous over the already-cached device list (no
   * await / network) and memoized per (station, channel). Returns `undefined` when the device can't
   * be resolved yet — the caller then falls back to running every module.
   */

  capabilitiesForFrame(stationSn: string, channel: number): ReadonlySet<Capability> | undefined {
    const key = `${stationSn}:${channel}`;
    const cached = this.frameCapsCache.get(key);
    if (cached !== undefined) return cached ?? undefined;

    const dev = this.deviceForFrame(stationSn, channel);
    if (!dev) {
      this.frameCapsCache.set(key, null); // negative-cache; getDevices() clears it on refresh
      return undefined;
    }
    const caps = this.capsOf(dev);
    this.frameCapsCache.set(key, caps);
    return caps;
  }

  /**
   * The capability set of a device by serial — the disambiguator for **push / poll** events, whose ids
   * are namespaced per device family and therefore collide across families (a SmartDrop's tamper id is
   * a HomeBase's alarm id). Same role {@link capabilitiesForFrame} plays for P2P frames, keyed by
   * serial because a push carries `deviceSn` rather than a (station, channel).
   *
   * Synchronous over the cached device list and memoized; `undefined` when the serial isn't loaded, so
   * a caller can tell "device has no such capability" from "device unknown" and refuse to guess.
   */
  capabilitiesForDevice(sn: string): ReadonlySet<Capability> | undefined {
    const cached = this.deviceCapsCache.get(sn);
    if (cached !== undefined) return cached ?? undefined;
    const dev = this.devices.find((d) => d.sn === sn);
    if (!dev) {
      this.deviceCapsCache.set(sn, null);
      return undefined;
    }
    const caps = this.capsOf(dev);
    this.deviceCapsCache.set(sn, caps);
    return caps;
  }

  /** Resolve a record's capabilities the way `getDevice` does, so gating matches `device.has()`. */
  private capsOf(dev: EufyDevice): ReadonlySet<Capability> {
    const raw = (dev.raw ?? {}) as Record<string, any>;
    const station = stationOf(dev);
    return new Set(
      resolveDevice({
        deviceType: raw.device_type,
        model: dev.model,
        category: dev.category,
        parentSn: station === dev.sn ? undefined : station,
        params: dev.params ?? {},
      }).capabilities,
    );
  }
}
