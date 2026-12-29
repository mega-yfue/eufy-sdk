/**
 * eufy-sdk — one client for every eufy device class.
 *
 * Cloud APIs:  the eufy v6 cloud (+ legacy, planned)
 * Realtime:    secure MQTT (appliances)  +  P2P (cameras/HomeBases)
 *
 *   const eufy = new EufyMega({ email, password, region: "eu-pr" });
 *   await eufy.login(); // → LoginResult; on success the SDK auto-starts realtime (push/MQTT/wired P2P)
 *   eufy.on("motion", (e) => console.log(e.deviceSn)); // typed semantic events — flowing already
 *   const dev = await eufy.getDevice((await eufy.getDevices())[0].sn);
 *   await dev.camera?.()?.snapshotStored?.();
 *
 * Connectivity is SDK-managed: the host calls no `connect*`. P2P to a battery camera is opened only
 * when a command/stream/doorbell-ring needs it and closed when idle, so the camera can sleep.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { MegaHttpClient, LoginStatus, SessionExpiredError, type LoginResult } from "../transport/http/mega-client.js";
import { SecureMqtt, type SecureMqttCredentials, type SecureMqttOptions } from "../transport/mqtt/secure-mqtt.js";
import { mqttScopeFor, type MqttScope } from "../transport/mqtt/topics.js";
import { parseStateInfoSignal } from "../transport/mqtt/availability.js";
import { parseDpMessage, parseAiotDpReport } from "../transport/mqtt/dp-codec.js";
import { parseBizMapFrame } from "../transport/mqtt/biz-stream.js";
import type { BizMapFrame } from "../transport/mqtt/biz-stream.js";
import { decodeMapFrame } from "./map-channels.js";
import { VacuumMapStore } from "../model/index.js";
import { type P2PSession, type P2PFrame } from "../transport/p2p/p2p-session.js";
import { P2PCommandRouter } from "../transport/p2p/command-router.js";
import { RtcCommandRouter, type RtcRoute } from "../transport/rtc/command-router.js";
import { abortable } from "../transport/abortable.js";
import { DB_TABLE_TIMEOUT_MS } from "../transport/p2p/database-wire.js";
import { jpegGeometry } from "../transport/p2p/media.js";
import type { PowerTier } from "../transport/p2p/session-manager.js";
import { MqttCommandRouter, parseFf09Notify } from "../transport/mqtt/command-router.js";
import { decodeFf09Notify } from "../transport/ff09.js";
import { TuyaCommandRouter } from "../transport/tuya/command-router.js";
import { TuyaDpRouter } from "../transport/tuya/dp-codec.js";
import { rawDpCodec } from "../transport/raw-dp.js";
import { resolveLightEffect as resolveLightEffectHttp } from "../transport/http/light-catalog.js";
import { createV8VaultDecoder, type V8VaultOutcome } from "../transport/http/decodeImageV8Vault.js";
import {
  buildCommand as buildCapabilityCommand,
  decodeEvent as decodeCapabilityEvent,
  STATE_EVENT_FIELDS,
  STATION_PARAM_EVENTS,
  decodeState as decodeCapabilityState,
  decodeAddressedState,
  buildRealtimeInit,
  hasRealtimeReads,
  needsRealtimeInit,
  hasProvidedAction,
  thingValue,
} from "../model/capabilities/index.js";
import type { DeviceEventMap } from "../model/capabilities/index.js";
import type { CommandContext } from "../model/capabilities/types.js";
import { CapabilityNotSupportedError } from "../model/capabilities/types.js";
import { type DpCatalog, EMPTY_DP_CATALOG, parseDpCatalog } from "../model/capabilities/dp-catalog.js";
import { type CleanRecordPage, EMPTY_CLEAN_RECORD_PAGE, parseCleanRecords } from "../model/clean-records.js";
import { parseStationHistoryPage, type StationHistoryPage } from "../model/station-history.js";
import { parseStationStorage, type StationStorage } from "../model/station-storage.js";
import {
  commandCompletion,
  commandObservation,
  commandReflection,
  CommandResultError,
  LiveSnapshotUnavailableError,
  StationUnreachableError,
  type Command,
  type StationHistoryQuery,
  type CommandSink,
  type DeviceUserDirectory,
  type Ff09SettingsReader,
  type MediaProvider,
  type TuyaDpInbound,
} from "../core/contracts.js";
import { noopLogger } from "../core/logger.js";
import { PushClient } from "../transport/push/push-client.js";
import { FcmRegistrar } from "../transport/push/fcm.js";
import { MemoryFcmStore } from "../transport/push/store.js";
import { StoredImageCache } from "../transport/stored-image-cache.js";
import type { PushEvent, RawPushMessage } from "../transport/push/types.js";
import { type AvailabilityObservation, type EufyDevice, type RealtimeTransport } from "../core/types.js";
import { Timer, isStationSerial } from "../core/util.js";
import { adminUserIdOf, memberAccountId } from "../core/member.js";
import {
  Device,
  resolveDevice,
  detectionName,
  type Capability,
  type DeviceInspection,
  type RawParams,
} from "../model/index.js";
import { isHomeBase, isTuyaVacuum, lockMqttWire } from "../model/device-family.js";
import { cameraPowerTier } from "../model/capabilities/battery.js";
import { liveFrames, rtcLiveFrames } from "../model/capabilities/bundle.js";
import { lensIds } from "../model/capabilities/camera.js";
import {
  armedWithHouse,
  armingModeCommand,
  HOUSE_ARM_STATUS,
  houseArmingState,
  type ArmingMode,
} from "../model/capabilities/arming.js";
import { DeviceRegistry, recordString, thingCode, type DeviceRecord, type ParamChange } from "./device-registry.js";
import { PushRepeats } from "./push-repeats.js";
import type {
  EufyMegaOptions,
  EufyMegaEvent,
  EufyMegaEventMap,
  DeviceState,
  HouseModeResult,
  RealtimePlaneReadiness,
  RealtimeReadiness,
  StationFace,
  StationReadOptions,
  WaitForRealtimeOptions,
} from "./types.js";

export type {
  EufyMegaOptions,
  EufyMegaEvent,
  EufyMegaEventMap,
  AnyDeviceEvent,
  DeviceState,
  HouseModeResult,
  RealtimePlaneReadiness,
  RealtimeReadiness,
  StationFace,
  StationReadOptions,
  WaitForRealtimeOptions,
} from "./types.js";

/** A parent that isn't the device itself means HomeBase-attached. */
const homeBaseAttached = (raw: Record<string, any>, sn: string): boolean => !!raw.parent_sn && raw.parent_sn !== sn;

/**
 * Extract the Tuya device id from a `eufy_home_tuya` device's raw cloud record.
 * The cloud `get_devs_list` response embeds the Tuya id under one of several field names
 * (naming varied across firmware generations). Returns the first non-empty string found.
 */
function tuyaDevIdFrom(raw: Record<string, unknown>): string | undefined {
  for (const field of ["tuya_uuid", "tuya_virtual_id", "tuya_device_id", "virtualId"]) {
    const v = recordString(raw, field);
    if (v) return v;
  }
  return undefined;
}

/**
 * Default cloud-param poll interval (10 min) — paced to the cloud's own refresh rate rather than to a
 * host's refresh appetite. Rationale and the measurements behind the number are on
 * {@link EufyMegaOptions.pollMs}, the knob that overrides it (`0` disables the loop).
 */
const DEFAULT_POLL_MS = 600_000;

/**
 * Power tiers a speculative pre-warm may open a station on, when the caller states none. Both, because
 * the opt-in that turns pre-warm on at all is {@link EufyMegaOptions.prewarmEvents}: a caller who listed
 * an event asked for its session, and silently skipping the only tier a pre-warm can actually open would
 * make that opt-in do nothing. {@link EufyMegaOptions.prewarmTiers} narrows it.
 */
const DEFAULT_PREWARM_TIERS: readonly PowerTier[] = ["wired", "battery"];

/**
 * Backoff bounds for bringing push up again after its startup attempt failed: the first retry waits the
 * minimum, each following one doubles, capped at the maximum — the same ten-minute ceiling the MCS
 * socket's own reconnect backs off to.
 */
const PUSH_RETRY_MIN_MS = 30_000;
const PUSH_RETRY_MAX_MS = 600_000;

/**
 * Backoff bounds for reopening a wired station's session: the first reopen runs at once, the next waits
 * the minimum, each following one doubles, capped at the maximum. A connect attempt to a station that does
 * not answer already takes the session's connect timeout, so these are the pauses between attempts.
 */
const STATION_REOPEN_MIN_MS = 5_000;
const STATION_REOPEN_MAX_MS = 300_000;

interface RealtimeGeneration {
  readonly epoch: number;
  readonly readiness: MutableRealtimeReadiness;
  readonly promise: Promise<RealtimeReadiness>;
  readonly resolve: (readiness: RealtimeReadiness) => void;
  readonly abort: AbortController;
  result?: RealtimeReadiness;
  superseded?: RealtimeReadiness;
  settled: boolean;
}

class RealtimeStartupSupersededError extends Error {}

interface MutableRealtimePlaneReadiness {
  required: number;
  ready: number;
  failed: number;
  pending: number;
}

interface MutableRealtimeReadiness {
  state: RealtimeReadiness["state"];
  push: MutableRealtimePlaneReadiness;
  mqtt: MutableRealtimePlaneReadiness;
  wiredP2p: MutableRealtimePlaneReadiness;
}

function createPlaneReadiness(required = 0): MutableRealtimePlaneReadiness {
  return { required, ready: 0, failed: 0, pending: required };
}

function readinessSnapshot(
  readiness: RealtimeReadiness | MutableRealtimeReadiness,
  state = readiness.state,
): RealtimeReadiness {
  return Object.freeze({
    state,
    push: Object.freeze({ ...readiness.push }),
    mqtt: Object.freeze({ ...readiness.mqtt }),
    wiredP2p: Object.freeze({ ...readiness.wiredP2p }),
  });
}

// Typed EventEmitter surface: declaration-merge strongly-typed on/once/off/emit onto the class so
// `eufy.on("motion", e => …)` autocompletes the name and types the payload, while the runtime is
// still the untyped node EventEmitter. Only these overloads are visible to consumers.
export interface EufyMega {
  on<E extends EufyMegaEvent>(event: E, listener: (...args: EufyMegaEventMap[E]) => void): this;
  once<E extends EufyMegaEvent>(event: E, listener: (...args: EufyMegaEventMap[E]) => void): this;
  off<E extends EufyMegaEvent>(event: E, listener: (...args: EufyMegaEventMap[E]) => void): this;
  emit<E extends EufyMegaEvent>(event: E, ...args: EufyMegaEventMap[E]): boolean;
}

/** Station models whose storage report {@link EufyMega.readStationStorage} reads. */
const STORAGE_REPORT_MODELS: ReadonlySet<string> = new Set(["T8030", "T8N00"]);

/**
 * The package entry point — one client per Anker eufy account. Handles the {@link login} state machine
 * (captcha/2FA/persistence), resolves the account's devices ({@link getDevices}/{@link getDevice}
 * → capability-driven {@link Device}s), **auto-manages** the realtime channels (FCM push + secure MQTT
 * start on login; P2P opens on demand per station), and fans every
 * transport's traffic into one typed semantic event stream (`eufy.on("motion", …)`). Construct it with
 * an {@link EufyMegaOptions} (email/password + optional session/push stores), then drive `login()` to
 * completion — no `connect*` call needed (set `autoRealtime:false` to opt out). Call {@link disconnect}
 * to tear the realtime channels down.
 */
export class EufyMega extends EventEmitter {
  private readonly opts: EufyMegaOptions;
  private readonly mega: MegaHttpClient;
  /**
   * The installed secure-MQTT transports, one per credential scope.
   *
   * There is more than one because `get_user_mqtt_info` issues a DIFFERENT certificate per `app-name`
   * and the broker's policy grants each line's topic space to its own cert — a `eufy_life` light's
   * topics are silently denied to the default credential. A device's
   * scope is a pure function of its record, so the set of live connections follows the roster with no
   * extra state to keep in sync, and a scope with no devices is never connected.
   */
  private readonly transports = new Map<MqttScope, RealtimeTransport>();
  /** Shared in-flight/settled `startMqtt()` promise PER SCOPE — so realtime bring-up and an on-demand
   * publish await the SAME fully-connected transport instead of racing (and never open two). */
  private readonly mqttReady = new Map<MqttScope, Promise<void>>();
  /**
   * Serials {@link subscribeMqttDevices} has subscribed or is subscribing, per transport, so a later pass
   * subscribes only devices that transport has not carried yet. Keyed by transport, so a new connection
   * starts empty.
   */
  private readonly mqttSubscribed = new WeakMap<RealtimeTransport, Set<string>>();
  /** Device list/record/capability resolution + the frame→caps cache. */
  private readonly registry: DeviceRegistry;
  private pushClient?: PushClient;
  /**
   * Second FCM deliveries of one detection. Only pulse events (no {@link STATE_EVENT_FIELDS} entry) are
   * held back on a repeat; state-carrying events are already edge-triggered by {@link noteState}.
   */
  private readonly pushRepeats = new PushRepeats();
  /** Push-fed passive image store; absent when the caller disables acquisition. */
  private readonly storedImages?: StoredImageCache;
  /** Account whose retained images are currently held. */
  private storedImageAccount?: string;
  /**
   * Which bring-up generation is current. Bumped by every {@link disconnect}, so an in-flight
   * {@link ensureRealtime} can tell on completion whether it is still the live one.
   *
   * The bring-up is fire-and-forget, so a caller that disconnects while it is still running would
   * otherwise leave behind whatever opened after teardown had already passed. A single "closing" flag
   * is not enough: `disconnect()` followed by `login()` clears it, and the stale bring-up then finishes,
   * sees nothing amiss, and overwrites the live channels with its own — stranding the sockets it was
   * meant to release. Comparing generations makes each bring-up responsible for exactly its own epoch.
   */
  private realtimeEpoch = 0;
  /** Shared startup state for the current epoch; caller timeouts never replace or cancel it. */
  private realtimeGeneration?: RealtimeGeneration;
  /**
   * Devices already handed to a caller, so a realtime report refreshes the object they are holding
   * rather than only the registry. Weak so a caller dropping a `Device` still lets it be collected —
   * this map must never be what keeps one alive.
   */
  private readonly liveDevices = new Map<string, WeakRef<Device>>();
  /**
   * The param ids each bound device's read getters were built from — the evidence the gate saw at bind
   * time. Compared against an incoming report to notice when one carries an id the getters do not cover
   * yet, which is the signal to rebuild them (see {@link rebindReads}).
   */
  private readonly boundParamIds = new Map<string, ReadonlySet<number>>();
  /** Per-SKU DP catalog cache — keyed on model/T-code, fetched lazily via `get_product_data_point`. */
  private readonly dpCatalogCache = new Map<string, DpCatalog>();
  /** Semantic event names that speculatively pre-warm P2P (resolved once from the options; empty = off). */
  private readonly prewarmEvents: ReadonlySet<string>;
  /** Station power tiers a pre-warm may open (resolved once from the options). */
  private readonly prewarmTiers: ReadonlySet<PowerTier>;
  /** Transport-side owner of the P2P sessions + all wire senders. */
  private readonly p2p: P2PCommandRouter;
  /** Transport-side owner of the RTC station clients (sibling of {@link p2p}). */
  private readonly rtc: RtcCommandRouter;
  /** Transport-side owner of the secure-MQTT ff09 lock/garage command path (sibling of {@link p2p}). */
  private readonly mqtt: MqttCommandRouter;
  /** Transport-side owner of the legacy Tuya REST command path for non-AIoT vacuums (G-series). */
  private readonly tuya: TuyaCommandRouter;

  private readonly tuyaDpRouter: TuyaDpRouter;
  /**
   * Last state value announced per `deviceSn:event`, for the edge-trigger in {@link isRepeatState}.
   * Realtime-only: the poll path deliberately bypasses it so an unchanged state is still re-asserted.
   */
  private readonly lastStateAnnounced = new Map<string, unknown>();
  /** Latest authoritative availability observation per device; no heuristic path writes this map. */
  private readonly availabilityObservations = new Map<string, AvailabilityObservation>();
  /**
   * One map per clean-line device, assembled from the pieces its `biz/…/res` frames carry.
   *
   * Created on the first frame that decodes rather than per device: a store for a robot that has never
   * sent a map would answer `undefined` to everything, so allocating one buys nothing.
   */
  private readonly mapStores = new Map<string, VacuumMapStore>();
  /** Re-armed after each cloud-param poll; cancelled by {@link disconnect}. */
  private readonly pollTimer = new Timer();
  /** Armed while a failed push bring-up waits to be retried; cancelled by {@link disconnect}. */
  private readonly pushRetryTimer = new Timer();
  /**
   * Per wired station, the pending reopen of its session and the pause before the next one; see
   * {@link reopenWiredStation}. Dropped for a station when its session connects, and wholly by
   * {@link disconnect}.
   */
  private readonly stationReopens = new Map<string, { timer: Timer; delayMs: number }>();

  /**
   * Refuse the one misnamed option that misroutes silently. `country` is not read — the account country
   * is {@link EufyMegaOptions.countryCode}, which defaults to `"US"` — so a caller that passes `country`
   * has it ignored. We throw only for the case that changes routing: a non-`"US"` `country` with no
   * `countryCode`, which would run on the US shard (login succeeds, but the house list comes back an empty
   * placeholder). `country: "US"` already matches the default route, so it is left to pass through.
   */
  private static assertCountryOption(opts: EufyMegaOptions): void {
    if (!("country" in opts) || opts.countryCode !== undefined) return;
    if (String((opts as { country?: unknown }).country ?? "").toUpperCase() === "US") return;
    throw new TypeError(
      `option "country" is not read; the account country is "countryCode". ` +
        `With "country" set and no "countryCode", this client would silently run as "US" — pass "countryCode" instead.`,
    );
  }

  constructor(opts: EufyMegaOptions) {
    super();
    this.opts = opts;
    EufyMega.assertCountryOption(opts);
    this.prewarmEvents = new Set(opts.prewarmEvents ?? []);
    this.prewarmTiers = new Set(opts.prewarmTiers ?? DEFAULT_PREWARM_TIERS);
    this.mega = new MegaHttpClient(opts);
    if (opts.storedSnapshotCache !== false) {
      this.storedImages = new StoredImageCache(
        async (url, deviceKey) => {
          const devices = this.registry.list();
          const device = devices.find((entry) => entry.sn === deviceKey);
          const stationKey = device?.stationSn || device?.sn;
          const p2pDid = devices.find((entry) => entry.sn === stationKey)?.p2pDid;
          return this.mega.downloadImage(url, p2pDid);
        },
        opts.logger ?? noopLogger,
        Date.now,
        (error) => error instanceof SessionExpiredError,
      );
    }
    this.registry = new DeviceRegistry({
      mega: this.mega,
      onError: (e) => this.reportError(e),
      logger: opts.logger,
      onListFetched: (devices) => this.getParamsOnRefresh(devices),
    });
    this.mega.categoryOf = (sn) => this.registry.list().find((d) => d.sn === sn)?.category || undefined;
    this.p2p = new P2PCommandRouter({
      mega: this.mega,
      logger: opts.logger,
      ffmpegLogLevel: opts.ffmpegLogLevel,
      ffmpegPath: opts.ffmpegPath,
      liveFramesFor: (sn, parentSn) => {
        const record = (serial: string) => this.registry.list().find((x) => x.sn === serial);
        const device = record(sn);
        const parent = record(parentSn);
        const firmware = (parent?.raw as Record<string, unknown> | undefined)?.main_sw_version;
        return (
          device &&
          liveFrames(
            thingCode(device),
            parentSn,
            [parent?.params, device.params],
            typeof firmware === "string" ? firmware : undefined,
          )
        );
      },
      thingDefault: (sn, identifier) => this.registry.thingDefault(sn, identifier),
      localAddresses: opts.localAddresses,
      noBroadcast: opts.noBroadcast,
      sessionPerCamera: opts.sessionPerCamera ?? true,
      listDevices: () => this.registry.list(),
      ensureDevices: async () => {
        await this.registry.getDevices(false);
      },
      onConnect: (sn) => {
        this.stationReopens.get(sn)?.timer.cancel();
        this.stationReopens.delete(sn);
        this.emit("p2pConnect", sn);
      },
      onClose: (sn, reason) => {
        this.emit("p2pClose", sn, reason);
        this.reopenWiredStation(sn);
      },
      onError: (e) => this.reportError(e),
      onLevel2Ready: (sn, cipherId) => this.emit("p2pLevel2Ready", { stationSn: sn, cipherId }),
      onPeerAnswer: (sn, atMs) => this.registry.markSeen(sn, atMs),
      onFrame: (stationSn, f) => this.onP2PFrame(stationSn, f),
    });
    this.rtc = new RtcCommandRouter({
      userId: () => this.mega.auth?.userId,
      appId: this.mega.openudid,
      tokens: { get: (key) => this.mega.rtcToken(key), set: (key, t) => this.mega.saveRtcToken(key, t) },
      logger: opts.logger,
      ffmpegPath: opts.ffmpegPath,
      onError: (e) => this.reportError(e),
      onFrame: (stationSn, f) => this.onP2PFrame(stationSn, f),
      sessionPerCamera: opts.sessionPerCamera ?? true,
    });
    this.mqtt = new MqttCommandRouter({
      mega: this.mega,
      logger: opts.logger,
      listDevices: () => this.registry.list(),
      ensureDevices: async () => {
        await this.registry.getDevices(false);
      },
      onCommandAck: (info) => this.emit("commandAck", info as EufyMegaEventMap["commandAck"][0]),
      onError: (e) => this.reportError(e),
      // The user id a lock's `mqtt-dp` frame embeds — the owning member's `admin_user_id`, falling back to the
      // logged-in account's user id.
      resolveAccountId: (dev) => adminUserIdOf(dev.raw) ?? this.mega.auth?.userId ?? "",
      // Fetch + parse a gallery effect from the HTTP catalogue into the serializable spec. The catalogue
      // lives in the http layer (transport/http/light-catalog); the mqtt router owns the frame bytes.
      resolvePreset: (presetId) => resolveLightEffectHttp(this.mega, presetId),
      /**
       * The persistent transport for one credential scope — one connection per product line carrying both
       * legs, as the app does — once its bring-up has subscribed every device, so a command's answer is never
       * published before its topic is subscribed. A realtime-init sent during that bring-up waits here
       * without holding it, since the bring-up does not await it.
       */
      secureTransport: async (scope) => {
        await this.ensureMqttStarted(scope);
        const transport = this.transports.get(scope);
        if (!transport) throw new Error(`secure-MQTT transport not connected for scope "${scope}"`);
        (transport as SecureMqtt).restart();
        return transport as SecureMqtt;
      },
    });
    this.tuya = new TuyaCommandRouter();
    this.mega.tuya = this.tuya;
    this.tuyaDpRouter = new TuyaDpRouter();
    this.tuyaDpRouter.setListener(this.makeTuyaDpInbound());
  }

  /**
   * Builds the inbound listener that converts ThingClips DP maps to realtime capability state.
   * DP values arrive as booleans, numbers, or strings; they are normalised to the string form
   * the param store uses, then applied through the standard realtime-report path, every point the device
   * reported and not only those a capability decodes.
   */
  private makeTuyaDpInbound(): TuyaDpInbound {
    return {
      onDps: (sn, dps) => {
        const dpParams: Record<number, string> = {};
        for (const [id, value] of Object.entries(dps)) {
          dpParams[Number(id)] = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
        }
        if (!Object.keys(dpParams).length) return;
        const caps = this.capsForEvent(sn);
        const signal = { source: "mqtt" as const, deviceSn: sn, topic: "", raw: {}, dpParams };
        this.applyRealtimeReport(sn, [{ params: dpParams }, ...decodeCapabilityState(signal, caps)]);
      },
    };
  }

  /**
   * Route an internal error to the host, without being able to kill it.
   *
   * A {@link SessionExpiredError} — a kicked/expired token, the transport having already cleared the
   * session — is emitted as the dedicated `sessionExpired` event; it is NOT also sent to `error`. Every
   * other error goes to `error`.
   *
   * Either way it falls back to a logged warning when nothing listens, because `error` on an
   * `EventEmitter` THROWS when it has no listener, and most of these failures reach us from a
   * fire-and-forget path (a transport callback, an un-awaited re-bind) where that throw would land as an
   * unhandled rejection and abort the process.
   *
   * Only reported-error paths reach here — an error thrown straight out of a direct call is the caller's
   * to handle.
   */
  private reportError(e: unknown): void {
    const err = e instanceof Error ? e : new Error(String(e));
    if (err instanceof SessionExpiredError) {
      if (this.listenerCount("sessionExpired")) this.emit("sessionExpired", err);
      else this.opts.logger?.warn?.(`[eufy] ${err.message}`);
      return;
    }
    if (this.listenerCount("error")) this.emit("error", err);
    else this.opts.logger?.warn?.(`[eufy] ${err.message}`);
  }

  /**
   * The single entry point that installs the persistent secure-MQTT transport for one credential
   * scope — used by BOTH the auto-realtime bring-up ({@link ensureRealtime}) and an on-demand light-DP
   * publish (the router's `secureTransport`, wired in the constructor). Memoised per scope on
   * {@link mqttReady} so the two can't race into two connections: whoever calls first starts it, the
   * other awaits the same promise. Resolves only once {@link startMqtt} has `connect()`-ed, the
   * transport is installed, and every device on that scope is subscribed — so a publish that awaits it
   * always hits a live, subscribed client (never the silent no-op of firing into an unconnected
   * transport). Epoch-guarded: if a {@link disconnect} lands mid bring-up, the freshly-connected
   * transport is torn down instead of stranded. On failure the memo is cleared so a later call retries
   * — but only if it is still THIS attempt's memo: a `disconnect()` clears the map and a later call can
   * install a second bring-up, so an abandoned attempt that rejects afterwards must not wipe its
   * successor (that would let two `connect()`s run concurrently and strand whichever installed first,
   * still subscribed and double-emitting).
   */
  private ensureMqttStarted(scope: MqttScope, epoch = this.realtimeEpoch): Promise<void> {
    const existing = this.mqttReady.get(scope);
    if (existing) return existing;
    const attempt: Promise<void> = (async () => {
      const mqtt = await this.startMqtt(scope);
      if (epoch !== this.realtimeEpoch) {
        await mqtt.disconnect();
        return;
      }
      this.transports.set(scope, mqtt);
      if (scope === "eufy_security") this.forgetCertificateAfterLosses(mqtt);
      await this.subscribeMqttDevices(scope, mqtt);
    })().catch((e) => {
      if (this.mqttReady.get(scope) === attempt) this.mqttReady.delete(scope);
      throw e;
    });
    this.mqttReady.set(scope, attempt);
    return attempt;
  }

  /**
   * The app's `SecurityMqttManagerImpl.handleConnectionStatus`: every third connection loss without a connect in
   * between drops the cached security certificate (`MAX_CONNECT_LOST_RETRY`, `clearSecurityCertificateCache`), so
   * the next bring-up asks for a fresh one; the stack keeps reconnecting on its own.
   */
  private forgetCertificateAfterLosses(mqtt: SecureMqtt): void {
    let lost = 0;
    mqtt.on("connect", () => (lost = 0));
    mqtt.on("disconnect", () => {
      if (++lost < 3) return;
      lost = 0;
      this.mega.forgetSecurityMqtt();
    });
  }

  /**
   * Give a realtime-only device a bounded chance to report before its actions are bound.
   *
   * The typed read getters are evidence-gated on the ids a device has reported, resolved once at bind
   * time. A device whose state exists ONLY on its realtime wire therefore has no readable state at all
   * if it is resolved before its first report. Waiting here is the cheap path: the returned `Device`
   * already carries its reads, so a caller never has to watch for them appearing.
   *
   * It is a head start, not the mechanism — {@link rebindReads} installs reads that arrive later, which
   * is what covers a device too slow (or too idle) to answer inside the window. A docked robot is
   * exactly that.
   *
   * Skipped entirely for a device with a pollable cloud record, for an already-reporting device, and
   * when realtime is off — so the common path adds nothing. Resolving on timeout leaves a silent device
   * read-less rather than failing the lookup. A Tuya clean-line device waits on the Tuya cloud read the
   * bring-up started, so no broker is brought up for it.
   */
  private async awaitFirstRealtimeState(sn: string): Promise<void> {
    if (this.opts.autoRealtime === false || this.realtimeGeneration?.epoch !== this.realtimeEpoch) return;
    if (this.registry.hasRealtimeState(sn)) return;
    const timeoutMs = this.opts.stateSnapshotMs ?? 4000;
    if (timeoutMs <= 0) return;
    if (!this.registry.list().length) await this.lookupDevices();
    const dev = this.registry.list().find((d) => d.sn === sn);
    if (!dev || dev.realtime !== "smqtt") return;
    const caps = this.registry.capabilitiesForDevice(sn);
    if (!caps || !hasRealtimeReads(caps)) return;
    if (!isTuyaVacuum(dev)) {
      try {
        await this.ensureMqttStarted(mqttScopeFor(dev));
      } catch {
        return;
      }
    }
    await this.registry.awaitRealtimeState(sn, timeoutMs);
  }

  /**
   * Feed one map-stream frame to the device's map, and announce it if anything changed.
   *
   * Silent about a frame it cannot use. Most of them are: channels nothing reads yet, and fragments of
   * a split message. Neither is a fault, and logging either would log on every frame of every clean.
   */
  private applyMapFrame(deviceSn: string, frame: BizMapFrame): void {
    const piece = decodeMapFrame(frame, rawDpCodec);
    if (!piece) return;

    let store = this.mapStores.get(deviceSn);
    if (!store) {
      store = new VacuumMapStore();
      this.mapStores.set(deviceSn, store);
    }
    // The device repeats its map while it cleans. Announcing an unchanged one on every repeat would
    // wake every listener for nothing, so the store's own answer decides.
    if (store.apply(piece)) this.emit("map", { deviceSn, map: store.snapshot });
  }

  private applyRealtimeReport(
    sn: string | undefined,
    states: readonly { params: Record<number, string> }[],
    events?: Readonly<Record<number, string>>,
  ): void {
    if (!states.length) return;
    this.applyRealtimeState(sn, Object.assign({}, ...states.map((s) => s.params)), events);
  }

  /**
   * Land state a capability recovered from a realtime signal: into the registry (so the next
   * {@link getDevice} sees it) AND into any `Device` already handed out (so a caller holding one sees
   * the new value without re-fetching). Announces every property whose value moved, then `deviceState`.
   *
   * Both writes matter: the registry alone would leave an existing `Device` stale, and the poll that would
   * otherwise move it reads the CLOUD record — which for a realtime-only line does not carry this state at all.
   *
   * This is three of the four inbound paths the security line has, and the ONLY one the clean and life
   * lines have — a robot's cloud record carries none of its data points — so it is what brings those
   * lines into scope for a property announcement at all. The announcement is edge-triggered for free:
   * {@link Device.applyParams} names only the properties whose value actually moved, so a device
   * re-reporting the same state is silent with no dedupe table to keep.
   *
   * The reported ids are recorded as evidence BEFORE the re-bind is fired, not after it lands. One
   * report fans out to one call per capability that decoded it, and the re-bind is a cloud round-trip:
   * advancing the set here is what stops the second call from firing a duplicate, and what stops a
   * failed re-bind from re-triggering on every subsequent report.
   *
   * `events` names the semantic event a param announces when this report moves its value, once per event.
   */
  private applyRealtimeState(
    sn: string | undefined,
    params: Record<number, string>,
    events?: Readonly<Record<number, string>>,
  ): void {
    if (!sn) return;
    const moved = new Set(
      Object.entries(events ?? {})
        .filter(([id]) => id in params && this.registry.paramOf(sn, Number(id)) !== params[Number(id)])
        .map(([, event]) => event),
    );
    const known = this.boundParamIds.get(sn);
    const reported = Object.keys(params).map(Number);
    const widens = known ? reported.some((id) => !known.has(id)) : false;
    if (widens && known) this.boundParamIds.set(sn, new Set([...known, ...reported]));
    this.registry.applyRealtimeParams(sn, params);
    const device = this.liveDeviceToAnnounce(sn);
    if (device) this.applyAndAnnounce(device, params);
    this.emit("deviceState", this.deviceState(sn));
    for (const event of moved) this.emitSemantic(event, { deviceSn: sn });
    if (widens) void this.rebindReads(sn);
  }

  /**
   * Re-install a bound device's read getters after a report widened the evidence.
   *
   * The getters are built ONCE, and only for params the device had already reported — so a line whose
   * state arrives only over realtime binds with NO getters at all and would never grow them, no matter
   * how much state landed afterwards. A robot vacuum is exactly that: its cloud record carries none of
   * its data points, so the first report is what makes the reads exist.
   *
   * Re-binding is how the capability-gain path handles the same problem, and it is idempotent — the
   * getters read live state through a closure over `getProperty`, so rebuilding them keeps every value
   * a caller can already see. Only widening triggers it, so a device reporting the same ids repeatedly
   * rebinds once.
   *
   * `deviceState` is re-emitted once the getters exist. The report that creates them is announced before
   * they are installed, so the same event fires again when the reads are actually there, which is what
   * makes "re-read on `deviceState`" true on the first report rather than only from the second.
   * `bindActions` replaces the action objects, so the live ones are reached through the accessor
   * (`dev.vacuumClean()`) and never through a bag cached earlier.
   *
   * The evidence set is widened, never replaced: the ids come back through the cloud record, and a
   * record that omits a realtime-only id would otherwise un-know it and re-trigger on the next report.
   *
   * The device is re-resolved against the fresh record before binding. A property gated on a
   * realtime-only param enters the schema only once that param is evidence, and the value that made it
   * evidence was stored before the property existed, so the record's realtime params are applied again
   * to land it under the property's name.
   */
  private async rebindReads(sn: string): Promise<void> {
    const dev = this.liveDevices.get(sn)?.deref();
    if (!dev) return;
    try {
      const rec = await this.registry.record(sn);
      dev.reresolve(rec);
      if (rec.dpParams) this.applyAndAnnounce(dev, rec.dpParams);
      const ctx = await this.commandContext(sn, rec);
      dev.bindActions(
        ctx,
        this.commandSinkFor(sn),
        this.mediaProviderFor(sn),
        this.ff09SettingsReaderFor(sn, ctx),
        rawDpCodec,
        this.deviceUsersFor(sn, ctx),
      );
      this.boundParamIds.set(sn, new Set([...(this.boundParamIds.get(sn) ?? []), ...ctx.paramIds]));
      this.emit("deviceState", this.deviceState(sn));
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * The distinct credential scopes the current MQTT roster needs — no devices on a scope, no connection.
   * A Tuya clean-line device (`eufy_home_tuya`) needs none: the broker refuses its topics, and its state
   * is read from the Tuya cloud.
   */
  private mqttScopesInUse(): MqttScope[] {
    return (["default", "eufy_life", "eufy_security"] as const).filter((scope) => this.mqttDevicesOf(scope).length);
  }

  /**
   * The devices one stack subscribes. The security stack takes, as the app's `connectMqttIfNeed`, every device
   * outside `eufy_life` whose description says `is_support_mqtt`; the others the MQTT devices of their category.
   */
  private mqttDevicesOf(scope: MqttScope): EufyDevice[] {
    if (scope === "eufy_security") {
      return this.registry
        .list()
        .filter((d) => d.category !== "eufy_life" && this.registry.thingDefault(d.sn, "is_support_mqtt") === "true");
    }
    return this.getMqttDevices().filter((d) => !isTuyaVacuum(d) && mqttScopeFor(d) === scope);
  }

  /**
   * Read every Tuya clean-line device's DPs from the Tuya cloud and deliver them as realtime state,
   * concurrently. A failed read is reported, not fatal, and leaves that device's state as it was.
   */
  private async readTuyaDevices(): Promise<void> {
    await Promise.all(
      this.getMqttDevices()
        .filter(isTuyaVacuum)
        .map((d) =>
          this.tuya
            .fetchDps(d.sn)
            .then((dps) => {
              if (dps) this.tuyaDpRouter.deliver(d.sn, dps);
            })
            .catch((e) => this.reportError(e)),
        ),
    );
  }

  /**
   * Emit a semantic capability event whose name is only known at runtime (`decodeCapabilityEvent`
   * returns a plain-string `event` + `payload`). The typed `emit` overload requires a literal event
   * key, so this is the ONE place that bridges the dynamic name to the typed surface — every
   * `emit:` string in a capability module is a member of {@link DeviceEventMap}, so the cast is
   * sound. Keeping it here means the four dispatch loops stay a single call, not a scattered cast.
   *
   * `edge` asks for a state-carrying event to be suppressed when it only repeats what was last
   * announced. The state is noted either way: the poll re-announces an unchanged value on purpose,
   * and must still update what is known, or the next realtime signal carrying that same value would
   * read as a change and be announced a second time.
   */
  private emitSemantic(event: string, payload: Record<string, unknown>, opts: { edge?: boolean } = {}): void {
    const repeat = this.noteState(event, payload);
    if (opts.edge && repeat) return;
    const emit = this.emit as (e: string, p: unknown) => boolean;
    emit.call(this, event, payload); // the named listener (eufy.on("motion", …))
    emit.call(this, "event", { ...payload, eventName: event }); // the catch-all (eufy.on("event", …)); avoids colliding with payload.name
  }

  /**
   * Reopen a wired station's session while the generation that warmed it is current: after it closed on its
   * own, or after its warm-up failed.
   *
   * A wired station's session is the persistent one realtime start opened, so a station left without one
   * receives nothing until a command dials it again. The first reopen runs at once; one that fails is
   * retried after {@link STATION_REOPEN_MIN_MS}, doubling up to {@link STATION_REOPEN_MAX_MS}, until the
   * session connects or the generation ends. One reopen is pending per station at a time, and each failure
   * is reported once, by {@link P2PCommandRouter.ensureStation}. A station on an RTC route is not connected over
   * P2P by the app, so it is never reopened.
   */
  private reopenWiredStation(sn: string): void {
    const generation = this.realtimeGeneration;
    if (generation?.epoch !== this.realtimeEpoch) return;
    if (this.p2p.stationKeyOf(sn) !== sn || !this.registry.p2pDevices().some((d) => d.sn === sn)) return;
    if (this.stationPower(sn) !== "wired" || this.rtcRouteFor(sn)) return;
    const reopen = this.stationReopens.get(sn) ?? { timer: new Timer(), delayMs: 0 };
    this.stationReopens.set(sn, reopen);
    if (reopen.timer.pending) return;
    reopen.timer.arm(reopen.delayMs, () => {
      if (generation.epoch !== this.realtimeEpoch) return;
      reopen.delayMs = Math.min(Math.max(reopen.delayMs * 2, STATION_REOPEN_MIN_MS), STATION_REOPEN_MAX_MS);
      void this.p2p.ensureStation(sn, generation.abort.signal).catch(() => {
        if (!generation.abort.signal.aborted && this.stationReopens.get(sn) === reopen) this.reopenWiredStation(sn);
      });
    });
  }

  /**
   * Fan one inbound P2P frame out: raw escape hatch, device state, then semantic events.
   *
   * The frame is decoded against the capabilities of the device it came FROM, resolved from the
   * `(station, channel)` pair — a shared command id (1700 serves pan-tilt, spotlight and privacy)
   * would otherwise let an unrelated module's parser fabricate an event. The decode is a model
   * concern kept on this side of the boundary, so the router never imports model.
   *
   * Frame events carry the station, which cannot say WHICH attached device reported when a station
   * fans same-kind sensors out by channel, so the resolved serial is folded in; a payload's own
   * fields still win on conflict.
   *
   * A station's camera-info table lands per channel, each channel's params on the device attached there. State a
   * station-owned capability decodes lands on the station itself, whatever channel the frame names.
   *
   * Params the station volunteered land as device state first. They arrive in the cloud record's own
   * `param_type → value` shape, so no capability has to claim an id it does not own, and the reads
   * they back stop waiting for the next cloud poll. A capability decode follows for the frames that
   * report a bare value rather than that array, which the generic unwrap cannot recognise. Semantic
   * events are edge-triggered: the same change also arrives as a push seconds later, and is announced
   * once.
   */
  private onP2PFrame(stationSn: string, f: P2PFrame): void {
    this.emit("p2p", f);
    const caps = this.registry.capabilitiesForFrame(stationSn, f.channel);
    const deviceSn = this.registry.serialForFrame(stationSn, f.channel);
    const dev = deviceSn ? this.registry.require(deviceSn) : undefined;
    const signal = {
      source: "p2p-frame" as const,
      ...f,
      deviceType: (dev?.raw as { device_type?: number } | undefined)?.device_type,
      frame: dev && decodeFf09Notify(f.json, f.commandId, dev),
    };
    if (f.params) this.applyRealtimeState(deviceSn, f.params);
    for (const [channel, params] of Object.entries(f.channelParams ?? {}))
      this.applyRealtimeState(this.registry.serialForFrame(stationSn, Number(channel)), params);
    this.applyRealtimeReport(deviceSn, decodeCapabilityState(signal, caps));
    const stationCaps = this.registry.capabilitiesForDevice(stationSn);
    if (stationCaps) {
      this.applyRealtimeReport(stationSn, decodeCapabilityState(signal, stationCaps, true), STATION_PARAM_EVENTS);
      for (const report of decodeAddressedState(signal, stationCaps, (sn) => this.registry.capabilitiesForDevice(sn)))
        this.applyRealtimeState(report.deviceSn, report.params);
    }
    for (const ev of decodeCapabilityEvent(signal, caps))
      this.emitSemantic(ev.event, deviceSn ? { deviceSn, ...ev.payload } : ev.payload, { edge: true });
  }

  /**
   * Record the state this signal reports, and say whether it merely repeats the last one announced.
   *
   * One physical change reaches the SDK on several transports — an entry sensor's contact arrives as
   * a station notify ~2 s before the identical FCM push — and is announced once. The comparison is
   * edge-triggered on the field a capability declared
   * ({@link CapabilityModule.stateEvents}) rather than time-windowed: a genuine open→close→open burst
   * differs from the last value at every step and passes intact, where any window wide enough to
   * cover the transport spread would have swallowed the second open.
   *
   * Returns `false` — never a repeat — in the three cases where suppressing would lose information:
   * an event no module declared as state-carrying (a pulse: motion, a doorbell press, whose
   * consecutive occurrences are all real), a signal carrying no value for the field (it says nothing
   * about the state, so it can neither duplicate nor overwrite it), and one that can't be attributed
   * to a device (announcing twice beats suppressing a different device's change).
   */
  private noteState(event: string, payload: Record<string, unknown>): boolean {
    const field = STATE_EVENT_FIELDS[event];
    if (!field) return false;
    const value = payload[field];
    if (value === undefined) return false;
    const sn = typeof payload["deviceSn"] === "string" ? payload["deviceSn"] : undefined;
    if (!sn) return false;
    const key = `${sn}:${event}`;
    if (this.lastStateAnnounced.get(key) === value) return true;
    this.lastStateAnnounced.set(key, value);
    return false;
  }

  /**
   * Begin (or resume) login. Returns a `LoginResult` — switch on `status`:
   *  - `ok` → authenticated (`result.session`).
   *  - `captcha` → show `result.image`, then {@link solveCaptcha}(answer).
   *  - `2fa` → a code was sent; {@link submitVerifyCode}(code).
   *
   * A restored session resolves straight to `ok`. No exceptions for the expected captcha/2FA flow.
   *
   * @example
   * ```ts
   * const res = await eufy.login();
   * if (res.status === "captcha") await eufy.solveCaptcha(await promptUser(res.image));
   * else if (res.status === "2fa") await eufy.submitVerifyCode(await promptUser());
   * ```
   */
  async login(opts: { messageType?: number } = {}): Promise<LoginResult> {
    return this.afterLogin(await this.mega.login(opts));
  }

  /** Continue a `{status:"captcha"}` login with the solved answer. See {@link login}. */
  async solveCaptcha(answer: string, opts: { messageType?: number } = {}): Promise<LoginResult> {
    return this.afterLogin(await this.mega.solveCaptcha(answer, opts));
  }

  /** Continue a `{status:"2fa"}` login with the verify code that was sent. See {@link login}. */
  async submitVerifyCode(code: string): Promise<LoginResult> {
    return this.afterLogin(await this.mega.submitVerifyCode(code));
  }

  /**
   * On a successful login, kick off auto-realtime (unless `autoRealtime:false`). Fire-and-forget so
   * `login()` returns as soon as the session is ready — realtime channels come up in the background and
   * surface failures via `error`. Idempotent through the retained generation promise. A login for a
   * different account drops every stored image; one for the same account drops only the lifecycle
   * failures recorded against the session it replaces.
   */
  private afterLogin(result: LoginResult): LoginResult {
    if (result.status === LoginStatus.Ok) {
      if (this.storedImageAccount && this.storedImageAccount !== result.session.userId) this.storedImages?.clear();
      else this.storedImages?.clearLifecycleErrors();
      this.storedImageAccount = result.session.userId;
      const auth = this.mega.auth;
      if (auth?.userId) this.tuya.bind(auth.userId, this.mega.regionShard, this.opts.countryCode);
      if (this.opts.autoRealtime !== false) void this.ensureRealtime();
    }
    return result;
  }

  /**
   * Wait for the auto-managed realtime startup begun by the current successful {@link login}.
   *
   * A caller-specific timeout does not cancel startup. Calls made before successful login reject with
   * `login() first`; clients configured with `autoRealtime:false` resolve as `disabled` without opening
   * a transport.
   */
  async waitForRealtime(options: WaitForRealtimeOptions = {}): Promise<RealtimeReadiness> {
    if (!this.loggedIn) throw new Error("login() first");
    if (this.opts.autoRealtime === false) {
      return {
        state: "disabled",
        push: createPlaneReadiness(),
        mqtt: createPlaneReadiness(),
        wiredP2p: createPlaneReadiness(),
      };
    }
    const generation = this.realtimeGeneration;
    if (!generation) throw new Error("login() first");
    if (generation.epoch !== this.realtimeEpoch) {
      return generation.superseded ?? readinessSnapshot(generation.readiness, "superseded");
    }
    if (options.timeoutMs === undefined) return generation.promise;
    const timeoutMs = Math.max(0, options.timeoutMs);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(readinessSnapshot(generation.readiness, "timed-out")), timeoutMs);
      timer.unref?.();
      void generation.promise.then((result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  /** Raw mega HTTP client, for endpoints not yet wrapped. */
  get api(): MegaHttpClient {
    return this.mega;
  }

  /** The v8 decoder of this client's vault password, made on the first {@link decodeV8Image}. */
  private v8Decoder?: (blob: Buffer) => Promise<V8VaultOutcome>;

  /**
   * Decode a v8 (`v8_eufysecurity:`) thumbnail or cover with the owner's vault password
   * ({@link EufyMegaOptions.vaultPassword}), using the vault of the image's station admin. The server's settled answer
   * to each vault-key request is kept for the client's life. Answers the JPEG, or the step it stopped at: `no-password`
   * without the option, `locked` at the app's attempt limit (110001), which is never asked again.
   */
  decodeV8Image(blob: Buffer): Promise<V8VaultOutcome> {
    const vaultPassword = this.opts.vaultPassword;
    if (!vaultPassword) return Promise.resolve({ phase: "no-password" });
    this.v8Decoder ??= createV8VaultDecoder({
      post: (path, body) => this.mega.securityAppPost(path, body),
      vaultPassword,
      // The app's `SecureDecoderHelper.decryptV8AesKey`: the first device whose serial or parent serial is the station's.
      adminUserOf: (serial) => {
        const dev = this.registry
          .list()
          .find((d) => d.sn === serial || (d.raw as { parent_sn?: unknown } | undefined)?.parent_sn === serial);
        return adminUserIdOf(dev?.raw) || undefined;
      },
    });
    return this.v8Decoder(blob);
  }

  /** The per-user secure-MQTT certificate for one of the app's stacks (see `MegaHttpClient.getUserMqttInfo`). */
  getUserMqttInfo(scope?: "eufy_security" | "eufy_life"): Promise<SecureMqttCredentials> {
    return this.mega.getUserMqttInfo(scope);
  }

  /**
   * A {@link CommandSink} bound to one device serial. This is the one place a device's commands fan out
   * to whichever transport it actually has — so capability modules and `getDevice` callers never need to
   * know which, and this facade names no capability and builds no wire bytes itself. The `ff09-*` kinds
   * ride ONE shared frame over BOTH P2P and secure-MQTT, so they're routed by the device's topology
   * (`p2p_did` present → P2P, else MQTT); the chosen router re-resolves its own routing tail. Every
   * other kind is P2P. Nothing re-reads the cloud to confirm a write ({@link routeAndReflect}).
   */
  private commandSinkFor(sn: string): CommandSink {
    return {
      dispatch: async (cmd: Command) => void (await this.routeAndReflect(sn, cmd)),
    };
  }

  /**
   * The station a device's commands go through: the device itself, or the HomeBase the registry links it
   * to. Answers the target record, the station record and serial, and the station's `device_type`.
   */
  private stationOf(sn: string) {
    const devices = this.registry.list();
    const target = devices.find((d) => d.sn === sn);
    const stationSn = target?.stationSn || sn;
    const station = devices.find((d) => d.sn === stationSn);
    const raw = (station?.raw ?? {}) as Record<string, unknown>;
    const deviceType = typeof raw.device_type === "number" ? raw.device_type : undefined;
    return { target, station, stationSn, raw, deviceType };
  }

  /**
   * Combine explicit P2P media with the optional passive push-thumbnail provider.
   *
   * The retained still also becomes the answer for a live still that could not be captured. One session
   * serves one camera at a time and a live view outranks a tile — a still does not open a connection of its
   * own — so a still asked for while a sibling is being watched is refused at the transport. Answering the retained bytes answers the read rather than
   * failing it, marked {@link MediaProvider.snapshotLive} `retained` so the caller knows they are not
   * current. With nothing retained the refusal stands.
   */
  private mediaProviderFor(sn: string): MediaProvider {
    const media: MediaProvider = {
      ...(this.rtcMediaFor(sn) ?? this.p2p.mediaProviderFor(sn)),
      voiceClips: () => this.mega.getVoiceClips(sn),
    };
    const cache = this.storedImages;
    if (!cache) return media;
    const retainedStill = () => {
      if (!this.mega.loggedIn) return Promise.reject(new Error("login() first"));
      return cache.snapshotStored(sn);
    };
    return {
      ...media,
      snapshotStored: retainedStill,
      snapshotLive: async (opts) => {
        try {
          return await media.snapshotLive(opts);
        } catch (error) {
          if (!(error instanceof LiveSnapshotUnavailableError)) throw error;
          const retained = await retainedStill().catch(() => undefined);
          const geometry = retained && jpegGeometry(retained);
          if (!retained || !geometry) throw error;
          (this.opts.logger ?? noopLogger).debug(
            `[media] a live still was unavailable (${error.reason}) — answering the retained one instead`,
          );
          return { jpeg: retained, ...geometry, retained: true };
        }
      },
    };
  }

  /**
   * Route a command, then the `next` one it carries once the device answered the command with success, as the
   * app's `multipleRequest` sends each frame after the one before succeeded and stops at the first failure, and,
   * when it did, land the value it now holds under the param its member reads ({@link commandReflection}) through the realtime
   * path, so the getter reads it and `propertyChanged` announces it as for any report, and the event its
   * {@link commandObservation} names announces the value only where it moved. A write carrying a
   * {@link commandCompletion} is first completed through the cloud and the result routed. A write sent unread,
   * refused or unanswered changes nothing here. Answers whether the device answered with success.
   */
  private async routeAndReflect(sn: string, cmd: Command): Promise<boolean> {
    const complete = commandCompletion(cmd);
    const answered = await this.routeCommand(sn, complete ? await complete((req) => this.mega.cloudRequest(req)) : cmd);
    if (cmd.next && answered) await this.routeAndReflect(sn, cmd.next);
    if (!answered) return false;
    const reflected = commandReflection(cmd);
    const event = commandObservation(cmd)?.event;
    if (reflected)
      this.applyRealtimeState(sn, { [reflected.param]: reflected.raw }, event && { [reflected.param]: event });
    return true;
  }

  /**
   * Choose the transport stack for one command — the routing half of {@link commandSinkFor}.
   *
   * The `ff09-*` kinds share ONE frame that rides either transport: a lock the app drives over secure MQTT
   * ({@link ff09OverMqtt}) takes MQTT; for any other device each stack is asked whether it drives
   * it (`claimsDevice`) rather than inferring from the kind; `keyed-payload-actuate` (the classic Wi-Fi
   * lock) and `doorlock-pass-through-actuate` (the Bluetooth lock) are routed the same way, an actuation
   * claimed by the stack that drives the lock. `registry.require` throws on an unloaded serial, so a
   * routing decision never silently falls through to the wrong transport.
   * The `eufy_life` DP writes (smart lights) are secure-MQTT-only. `aiot-dp` routes to either the
   * Anker AIoT MQTT stack or the legacy Tuya REST router depending on the device's category
   * (`eufy_home_tuya` → Tuya, everything else → MQTT). The capability layer emits a single `aiot-dp`
   * kind and stays transport-agnostic; only the facade sees both sides and decides here. A device with an
   * {@link rtcRouteFor} route goes over RTC, an attached device's command refused unless its channel resolves
   * back to it on the station. Everything else is P2P.
   */
  private routeCommand(sn: string, cmd: Command): Promise<boolean> {
    if (
      cmd.kind === "ff09-actuate" ||
      cmd.kind === "ff09-autolock" ||
      cmd.kind === "keyed-payload-actuate" ||
      cmd.kind === "doorlock-pass-through-actuate"
    ) {
      const dev = this.registry.require(sn);
      if (this.ff09OverMqtt(dev)) return this.mqtt.dispatchCommand(sn, cmd);
      if (P2PCommandRouter.claimsDevice(dev)) return this.p2p.dispatchCommand(sn, cmd);
      if (MqttCommandRouter.claimsDevice(dev)) return this.mqtt.dispatchCommand(sn, cmd);
      throw new Error(`no transport stack claims device ${sn} for a ${cmd.kind} command`);
    }
    if (
      cmd.kind === "mqtt-dp" ||
      cmd.kind === "mqtt-json" ||
      cmd.kind === "mqtt-dp-preset" ||
      cmd.kind === "mqtt-dp-color"
    ) {
      return this.mqtt.dispatchCommand(sn, cmd);
    }
    if (cmd.kind === "cloud-request") return this.mega.cloudRequest(cmd).then(() => true);
    if (cmd.kind === "aiot-dp") {
      const dev = this.registry.require(sn);
      if (isTuyaVacuum(dev)) return this.tuya.dispatchCommand(sn, cmd);
      return this.mqtt.dispatchCommand(sn, cmd);
    }
    const id = cmd.kind === "set-json" ? 1700 : cmd.kind === "set-payload" ? 1350 : "cmd" in cmd ? cmd.cmd : cmd.param;
    const sub = cmd.kind === "set-json" ? cmd.param : cmd.kind === "set-payload" ? cmd.cmd : 0;
    const route = this.rtcRouteFor(sn, { cmd: id, sub, channel: cmd.channel });
    if (route) {
      if (route.attached && this.registry.serialForFrame(route.stationSn, cmd.channel) !== sn)
        return Promise.reject(new Error("RTC command requires an unambiguous attached-device channel"));
      return this.rtc.dispatchCommand(route, cmd);
    }
    return this.p2p.dispatchCommand(sn, cmd);
  }

  /**
   * The RTC route of a device the app connects natively (`DeviceWebrtcKtx.isWebrtc`), read off its station: the
   * station's description reads `is_connect_webrtc` 2, or 1 (`true`) on one listing no
   * `is_connect_webrtc_sub_device_list`; `undefined` otherwise. The route carries the station record's `p2p_did`,
   * `p2p_license` and first IPv4 `signaling_servers` host, `""` where the record states none: the app's
   * `WebrtcInterceptor` gates on `isWebrtc` alone and hands the record's fields to the RTC session as they are. The
   * account id is esiotkit's `p2pRequest` one, which the app's RTC sender carries too: the target's stated admin; a
   * legacy `ZmediaUtil` request (`isWebrtc`) carries the station's member one.
   *
   * A station at 1 with a sub-device list (a T8030 or T8025) keeps its P2P connection, so it has no route without
   * `send`; with a child model in the list, `send` (the command id, its inner id, its header channel) goes as the
   * app's `sendCommandByWebrtc` decides: channel 255 and a child other than a T8223 or T8224 over RTC, a T8223 or
   * T8224 child (`isUglyConnection`, an empty `uglyCommands`) only for 1700 with inner 1000 to 1002 and for 1004 to
   * 1006; `"live"` (the RTC player's view, `isWebrtc` of the child) goes RTC.
   */
  private rtcRouteFor(sn: string, send?: { cmd: number; sub: number; channel: number } | "live"): RtcRoute | undefined {
    const { target, station, stationSn, raw } = this.stationOf(sn);
    const things = this.registry.thingsOf(stationSn)?.properties;
    const connect = things?.is_connect_webrtc?.defaultValue;
    const level = connect === "true" ? 1 : Number(connect);
    const list = things?.is_connect_webrtc_sub_device_list?.defaultValue;
    if (
      !target ||
      !station ||
      !(
        level > 1 ||
        (level === 1 && (!list || (send && this.rtcSubSend(sn, list, send === "live" ? undefined : send))))
      )
    )
      return undefined;
    const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const hosts = (Array.isArray(raw.signaling_servers) ? raw.signaling_servers : []).map(
      (s) => /^(?:https:\/\/)?([^/]*)/.exec(String(s))?.[1] ?? "",
    );
    const host = hosts.find((h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h)) ?? "";
    const did = text(raw.p2p_did) ?? "";
    const lic = text(raw.p2p_license) ?? "";
    return {
      stationSn,
      attached: stationSn !== sn,
      adminUserId: adminUserIdOf(target.raw),
      stationAccountId: memberAccountId(raw, this.mega.auth?.userId),
      did,
      lic,
      host,
      domain: hosts.find((h) => /^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(:\d+)?$/.test(h)),
      version: Number(String(raw.main_sw_version ?? "").replace(/\./g, "")) || 0,
      sdkVersion: text(raw.webrtc_sdk_version),
    };
  }

  /** Whether a station-at-1 sub-device-list command goes RTC — see {@link rtcRouteFor}. */
  private rtcSubSend(sn: string, list: unknown, send?: { cmd: number; sub: number; channel: number }): boolean {
    let models: unknown;
    try {
      models = JSON.parse(String(list));
    } catch {
      return false;
    }
    const { target, stationSn } = this.stationOf(sn);
    const children = this.registry.list().filter((d) => d.stationSn === stationSn && d.sn !== stationSn);
    if (!Array.isArray(models) || !children.some((d) => d.model && models.includes(d.model))) return false;
    if (!send || send.channel === 255 || sn === stationSn || !["T8223", "T8224"].includes(target?.model ?? ""))
      return true;
    return send.cmd === 1700 ? send.sub >= 1000 && send.sub <= 1002 : send.cmd >= 1004 && send.cmd <= 1006;
  }

  /**
   * The RTC media of a device on an RTC route: the station's own on channel 0 unless its record states one, an
   * attached camera's when its `device_channel` resolves back to it on the station; `undefined` otherwise. Its view
   * starts and stops with the bundle's RTC player frames for its product under the station ({@link rtcLiveFrames}), its
   * lenses those its param 9240 lists ({@link lensIds}). A query goes where the device's `1350` or `1700` does, which
   * is P2P for a T8223 or T8224 behind a station that lists sub-devices.
   */
  private rtcMediaFor(sn: string): MediaProvider | undefined {
    const route = this.rtcRouteFor(sn, "live");
    if (!route) return undefined;
    const device = this.registry.list().find((d) => d.sn === sn);
    const raw = (device?.raw ?? {}) as { device_channel?: unknown };
    const channel = typeof raw.device_channel === "number" ? raw.device_channel : route.attached ? undefined : 0;
    if (channel === undefined || (route.attached && this.registry.serialForFrame(route.stationSn, channel) !== sn))
      return undefined;
    const sensors = lensIds(device?.params?.[9240]);
    const firmware = (serial: string) => {
      const v = (this.registry.list().find((d) => d.sn === serial)?.raw as Record<string, unknown>)?.main_sw_version;
      return typeof v === "string" ? v : "";
    };
    const live = device
      ? rtcLiveFrames(thingCode(device), route.stationSn, { own: firmware(sn), parent: firmware(route.stationSn) })
      : undefined;
    return {
      ...this.rtc.mediaProviderFor({ ...route, cameraSn: sn, channel, live, ...(sensors && { sensors }) }),
      p2pQuery: (subCmd, opts) => {
        const query = this.rtcRouteFor(sn, { cmd: 1350, sub: subCmd, channel });
        return query ? this.rtc.query(query, channel, subCmd, opts) : this.p2p.p2pQuery(sn, subCmd, opts);
      },
      p2pControlQuery: (param, data, opts) => {
        const query = this.rtcRouteFor(sn, { cmd: 1700, sub: param, channel });
        return query
          ? this.rtc.controlQuery(query, channel, param, data, opts)
          : this.p2p.p2pControlQuery(sn, param, data, opts);
      },
    };
  }

  /**
   * The app's read on a host device-list fetch, never the poll (`securityDeviceListModifier`, `getParamsOnRefresh` on): a
   * params read over P2P of each root device — a station, or a device on no station — of the security, care and pet
   * categories that has P2P connection data, over RTC for a station on an RTC route ({@link rtcRouteFor}), as the app's
   * `WebrtcInterceptor` routes it. The read's channel: 0 where the device's 6271 is "1", else 255 for a station and
   * its own channel for any other device.
   */
  private getParamsOnRefresh(devices: EufyDevice[]): void {
    for (const dev of devices) {
      const raw = (dev.raw ?? {}) as Record<string, unknown>;
      const root = (dev.stationSn ?? dev.sn) === dev.sn;
      const p2p = !!(dev.p2pDid || raw.app_conn || raw.license || raw.signaling_servers);
      if (!root || !p2p || !["eufy_security", "eufy_care", "eufy_pet"].includes(dev.category ?? "")) continue;
      const route = this.rtcRouteFor(dev.sn);
      if (!route) void this.p2p.getParams(dev.sn);
      else
        this.rtc
          .getParams(
            route,
            dev.params?.[6271] === "1" ? 0 : isStationSerial(dev.sn) ? 255 : Number(raw.device_channel ?? 0),
          )
          .catch((e: unknown) => (this.opts.logger ?? noopLogger).debug(`[rtc] ${dev.sn} params read not sent`, e));
    }
  }

  /**
   * List + classify devices across all houses (mega API). Each device is tagged with its API backend
   * + realtime transport. Camera/HomeBase records still appear here for inventory; driving them is
   * P2P. Delegates to `DeviceRegistry` (the house-scoped merge/dedupe lives there).
   *
   * Side-effect: registers `eufy_home_tuya` devices with the Tuya command router so
   * the command dispatcher can resolve a eufy SN → Tuya devId without a separate lookup.
   * The Tuya id is the first non-empty `tuya_uuid`, `tuya_virtual_id`, `tuya_device_id` or
   * `virtualId` on the raw cloud record, else the device's serial: the app keys its Tuya device by
   * the eufy device id, and a record that carries none of those fields is read under its serial.
   *
   * A partial cloud outage still resolves, with the devices that answered plus the ones already known — but a
   * session the cloud has rejected REJECTS, with {@link SessionExpiredError}. An empty list would be
   * indistinguishable from an account with no devices. {@link deviceListComplete} tells the two resolutions apart.
   *
   * Each call also reads params over P2P from every root device (see `getParamsOnRefresh`), which wakes
   * standalone battery cameras.
   */
  async getDevices(): Promise<EufyDevice[]> {
    return this.lookupDevices(true);
  }

  /**
   * Whether the list {@link getDevices} last resolved answered every house and device-list query: `false` until one
   * does, and after a pass that lost one, whose list is then the devices that answered plus the ones already known.
   */
  get deviceListComplete(): boolean {
    return !this.registry.lastRefreshPartial;
  }

  /**
   * The device list with each Tuya vacuum registered under its Tuya id; `readParams` reads params from every root
   * device as {@link getDevices} does. The client's own lookups leave it off.
   */
  private async lookupDevices(readParams = false): Promise<EufyDevice[]> {
    const devices = await this.registry.getDevices(readParams);
    for (const dev of devices) {
      if (!isTuyaVacuum(dev)) continue;
      const raw = (dev.raw ?? {}) as Record<string, unknown>;
      this.tuya.registerDevice(dev.sn, tuyaDevIdFrom(raw) ?? dev.sn);
    }
    return devices;
  }

  /** Devices that this client drives over MQTT (transport ≠ p2p). */
  getMqttDevices(): EufyDevice[] {
    return this.registry.mqttDevices();
  }

  /**
   * One page of a robot vacuum's **cleaning history**, in whatever order the cloud returns it —
   * newest first in practice, but that is the gateway's contract and the SDK does not re-sort.
   *
   * `pageSize` is how many records to return and `page` is 1-based; page through until the returned
   * `total` is reached. Answers an empty page rather than throwing when the account has no history for
   * the device or the response cannot be read.
   *
   * Each record carries a `downloadUrl` for the run's binary detail blob (map and per-run statistics).
   * The SDK hands that URL over rather than fetching it — the host is unconfirmed and the blob's format
   * is not evidenced yet.
   */
  async getCleanRecords(deviceSn: string, pageSize = 20, page = 1): Promise<CleanRecordPage> {
    try {
      return parseCleanRecords(await this.mega.getCleanRecords(deviceSn, pageSize, page));
    } catch (err) {
      this.opts.logger?.debug?.(`[clean] record list failed: ${(err as Error).message}`);
      return EMPTY_CLEAN_RECORD_PAGE;
    }
  }

  /**
   * Inspect one device by serial: resolve its codec/capabilities, cross-reference every reported
   * `param_type` against the param dictionary, and emit dictionary snippets for anything unknown,
   * from the device-list params.
   */
  async inspectDevice(sn: string): Promise<DeviceInspection> {
    return this.registry.inspectDevice(sn);
  }

  /**
   * The device's LIVE, authoritative `rtsp://` URL — host, path, and the credentials it is
   * enforcing right now — or `undefined` when none is pushed within the read window.
   *
   * A thin public door onto the P2P transport (which stays internal otherwise): opens the
   * station's session on demand, so a viewer adopting a tile can call this directly without one
   * already existing. It writes only the publish switch, never the credentials, so a stream a
   * NAS/NVR already consumes keeps its own pair.
   *
   * This is the CANONICAL way to fetch the URL: it provokes and returns it. The `rtsp` capability's
   * `url` member surfaces the SAME value as inbound state for code that already holds a `dev.rtsp()`
   * and reacts to `propertyChanged` — not a second way to fetch it.
   *
   * Every failure — no route, no account id, level-2 not ready, no push before the deadline — collapses
   * to `undefined`. The distinction the caller might want (terminal "no RTSP" vs a transient "session
   * not warm yet") is not drawn here yet; a caller that retries on `undefined` recovers from the
   * transient case. The read window is a fixed 30 s, the app's own URL read bound — deliberately not
   * caller-tunable. A camera whose 1145 goes over the station's RTC route is read there, as the app's request is.
   */
  async reportedRtspUrl(sn: string): Promise<string | undefined> {
    if (!this.registry.list().length) await this.lookupDevices().catch(() => undefined);
    const raw = this.stationOf(sn).target?.raw as { device_channel?: unknown } | undefined;
    const channel = typeof raw?.device_channel === "number" ? raw.device_channel : 0;
    const route = this.rtcRouteFor(sn, { cmd: 1145, sub: 0, channel });
    if (!route) return this.p2p.readReportedRtspUrl(sn);
    if (route.attached && this.registry.serialForFrame(route.stationSn, channel) !== sn) return undefined;
    return this.rtc.readRtspUrl(route, channel).catch((e: unknown) => {
      this.opts.logger?.debug(`[rtc] ${sn} live RTSP URL read failed`, e);
      return undefined;
    });
  }

  /**
   * Build a live {@link Device} model object for one serial: the resolved codec/capabilities with
   * its current param values applied (named via the param dictionary; unknown ids kept as
   * `unknown_<pt>`). This is the device primitive — `dev.getProperties()`, `dev.has(cap)`, etc.
   * Params come from the cached device list; realtime reports and the poll keep them current afterwards.
   *
   * The `Device` returned is held WEAKLY: it is what the inbound paths announce against, so a caller that
   * wants property changes for a serial keeps its own reference. Dropping it stops the announcements, not
   * the device.
   *
   * @example
   * ```ts
   * const dev = await eufy.getDevice(sn);
   * if (dev.has("camera")) await dev.camera?.()?.snapshotStored?.();
   * console.log(dev.getProperty("battery"));
   * ```
   */
  async getDevice(sn: string): Promise<Device> {
    await this.awaitFirstRealtimeState(sn);
    const rec = await this.registry.record(sn);
    const dev = Device.fromRecord(sn, rec, this.opts.logger);
    if (rec.dpParams) dev.applyParams(rec.dpParams);
    this.liveDevices.set(sn, new WeakRef(dev));
    const ctx = await this.commandContext(sn);
    dev.bindActions(
      ctx,
      this.commandSinkFor(sn),
      this.mediaProviderFor(sn),
      this.ff09SettingsReaderFor(sn, ctx),
      rawDpCodec,
      this.deviceUsersFor(sn, ctx),
    );
    this.boundParamIds.set(sn, ctx.paramIds);
    return dev;
  }

  /** The secure-MQTT wire the app drives `dev`'s lock frames on ({@link lockMqttWire}), `undefined` for none. */
  private ff09OverMqtt(dev: EufyDevice): "native" | "bundle" | undefined {
    return lockMqttWire(dev.model, !homeBaseAttached((dev.raw ?? {}) as Record<string, any>, dev.sn));
  }

  /**
   * The {@link Ff09SettingsReader} behind `dev.lock()?.getAutoLockState()` — picks P2P vs MQTT the same
   * way {@link commandSinkFor} does for writes, so `lock.ts` never has to know which transport this
   * device has. `undefined` when `ctx.adminUserId` is missing (not a lock-family device — mirrors
   * `CommandContext.adminUserId`'s own doc: "present on lock-family devices, absent elsewhere").
   *
   * It earns its own boundary because `GET_SETTINGS` is a request/reply query that neither
   * `CommandSink` (write-only) nor `MediaProvider.p2pQuery` (no decrypt) fits. Named for the
   * frame family rather than the capability, so this facade stays capability-neutral like the layers
   * below it — see `CapabilityModule.actions`'s doc before adding another. `exchange` takes the same transport.
   */
  private ff09SettingsReaderFor(sn: string, ctx: CommandContext): Ff09SettingsReader | undefined {
    if (!ctx.adminUserId) return undefined;
    const adminUserId = ctx.adminUserId;
    const deviceSn = ctx.serial ?? "";
    const wire = this.ff09OverMqtt(this.registry.require(sn));
    const overMqtt = !ctx.hasP2p || wire;
    return {
      getAutoLockState: () =>
        overMqtt
          ? this.mqtt.getAutoLockState(sn, { adminUserId, deviceSn, ...(wire === "native" && { lockService: true }) })
          : this.p2p.getAutoLockState(sn, { adminUserId, deviceSn }),
      exchange: (commandCode: number, apiCommand: number, fields: readonly Buffer[]) => {
        const req = { adminUserId, deviceSn, commandCode, apiCommand, fields };
        return overMqtt ? this.mqtt.exchangeFf09(sn, req) : this.p2p.exchangeFf09(sn, req);
      },
    };
  }

  /** The {@link DeviceUserDirectory} of one device, kept under its serial and its parent station's, empty for none. */
  private deviceUsersFor(sn: string, ctx: CommandContext): DeviceUserDirectory {
    const stationSn = ctx.stationSerial ?? "";
    return {
      addUser: (nickName) => this.mega.addDeviceLocalUser(sn, stationSn, nickName),
      savePassword: (shortUserId, passwordId, schedule) =>
        this.mega.saveDevicePassword(sn, stationSn, shortUserId, passwordId, schedule),
      deleteUser: (shortUserId) => this.mega.deleteDeviceLocalUser(sn, stationSn, shortUserId),
    };
  }

  /**
   * Auto-realtime bring-up — the SDK owns connectivity so the host calls no `connect*`. Runs once per
   * session after a successful login (unless `autoRealtime:false`). Starts the **always-on, battery-safe**
   * channels — FCM push (account-wide events) + secure MQTT (iff appliances present) — and eagerly warms
   * P2P **only for wired stations** (HomeBases / mains cameras, which don't drain). Battery cameras are
   * left detached: their P2P opens on demand (command / stream, or an opted-in event pre-warm) and
   * the camera ends it. All channels start concurrently; a single failure surfaces via `error` without
   * aborting the rest.
   */
  private ensureRealtime(): Promise<RealtimeReadiness> {
    return this.ensureRealtimeGeneration().promise;
  }

  /** Create or join the one transport bring-up owned by the current realtime epoch. */
  private ensureRealtimeGeneration(): RealtimeGeneration {
    if (this.realtimeGeneration?.epoch === this.realtimeEpoch) return this.realtimeGeneration;
    const epoch = this.realtimeEpoch;
    let resolve!: (readiness: RealtimeReadiness) => void;
    const promise = new Promise<RealtimeReadiness>((done) => (resolve = done));
    const generation: RealtimeGeneration = {
      epoch,
      readiness: {
        state: "ready",
        push: createPlaneReadiness(1),
        mqtt: createPlaneReadiness(),
        wiredP2p: createPlaneReadiness(),
      },
      promise,
      resolve,
      abort: new AbortController(),
      settled: false,
    };
    this.realtimeGeneration = generation;
    void this.startRealtimeGeneration(generation);
    return generation;
  }

  /** Start all selected transports concurrently and settle their owning generation once. */
  private async startRealtimeGeneration(generation: RealtimeGeneration): Promise<void> {
    const { epoch, readiness } = generation;
    try {
      if (!this.registry.list().length) await this.getDevices();
      if (epoch !== this.realtimeEpoch) return this.settleRealtimeGeneration(generation, "superseded");
      void this.readTuyaDevices();
      const scopes = this.mqttScopesInUse();
      readiness.mqtt = createPlaneReadiness(scopes.length);
      let push: PushClient | undefined;
      let startupFailed = false;
      const pushStart = this.startPush(generation.abort.signal).then(
        (client) => {
          push = client;
          readiness.push.ready++;
          readiness.push.pending--;
        },
        (error) => {
          if (error instanceof RealtimeStartupSupersededError) return;
          readiness.push.failed++;
          readiness.push.pending--;
          this.reportError(error);
        },
      );
      const mqttStarts = scopes.map((scope) =>
        this.ensureMqttStarted(scope, epoch).then(
          () => {
            readiness.mqtt.ready++;
            readiness.mqtt.pending--;
          },
          (error) => {
            readiness.mqtt.failed++;
            readiness.mqtt.pending--;
            this.reportError(error);
          },
        ),
      );
      const wiredStart = this.warmWiredP2P(readiness.wiredP2p, generation.abort.signal).then(
        (result) => {
          readiness.wiredP2p = result;
        },
        (error) => {
          this.reportError(error);
          readiness.wiredP2p.pending = 0;
          startupFailed = true;
        },
      );
      await Promise.all([pushStart, ...mqttStarts, wiredStart]);
      if (epoch !== this.realtimeEpoch) {
        push?.close();
        return this.settleRealtimeGeneration(generation, "superseded");
      }
      this.pushClient = push;
      this.schedulePoll();
      const failures = readiness.push.failed + readiness.mqtt.failed + readiness.wiredP2p.failed;
      this.settleRealtimeGeneration(generation, failures || startupFailed ? "partial" : "ready");
      if (readiness.push.failed) this.retryPush(generation);
    } catch (e) {
      this.reportError(e);
      readiness.push.failed += readiness.push.pending;
      readiness.push.pending = 0;
      this.settleRealtimeGeneration(generation, epoch === this.realtimeEpoch ? "partial" : "superseded");
      if (epoch === this.realtimeEpoch) this.retryPush(generation);
    }
  }

  /**
   * Bring push up again after the generation's startup attempt failed, backing off between attempts
   * until one connects, the generation is superseded, or it is aborted by {@link disconnect}.
   *
   * The MCS socket reconnects on its own only once it has connected. The settled
   * {@link RealtimeReadiness} is a startup snapshot and is not revised when a retry connects.
   */
  private retryPush(generation: RealtimeGeneration, delayMs = PUSH_RETRY_MIN_MS): void {
    this.pushRetryTimer.arm(delayMs, () => {
      this.startPush(generation.abort.signal).then(
        (client) => {
          if (generation.epoch !== this.realtimeEpoch) return client.close();
          this.pushClient = client;
        },
        (error) => {
          if (generation.epoch !== this.realtimeEpoch) return;
          this.reportError(error);
          this.retryPush(generation, Math.min(delayMs * 2, PUSH_RETRY_MAX_MS));
        },
      );
    });
  }

  /** Resolve a generation with an immutable count snapshot; later transport completions are ignored. */
  private settleRealtimeGeneration(generation: RealtimeGeneration, state: RealtimeReadiness["state"]): void {
    if (generation.settled) return;
    generation.settled = true;
    generation.readiness.state = state;
    generation.result = readinessSnapshot(generation.readiness);
    generation.resolve(generation.result);
  }

  /**
   * Arm the next cloud-param poll. Re-arms from the END of each run rather than on a fixed interval,
   * so a slow list fetch can never stack overlapping polls, and re-arms in `finally` so a failed poll
   * (a transient cloud error) doesn't silently kill the loop for the session's remaining life.
   *
   * Disabled by `pollMs: 0`, and never started when `autoRealtime:false` — a host that opted out of
   * SDK-managed connectivity gets no background traffic. Also declines to re-arm once the bring-up
   * that armed it has been superseded, so a poll that fires as the client shuts down can't resurrect
   * the loop after teardown.
   */
  private schedulePoll(epoch = this.realtimeEpoch): void {
    const every = this.opts.pollMs ?? DEFAULT_POLL_MS;
    if (every <= 0 || epoch !== this.realtimeEpoch) return;
    this.pollTimer.arm(every, () => {
      void this.pollOnce().finally(() => this.schedulePoll(epoch));
    });
  }

  /** The effective cloud poll interval in ms — the configured {@link EufyMegaOptions.pollMs} or the default. */
  get pollIntervalMs(): number {
    return this.opts.pollMs ?? DEFAULT_POLL_MS;
  }

  /**
   * Change the cloud poll interval at runtime; `ms` is the gap between polls, `0` disables polling.
   *
   * Takes effect immediately: the pending tick is cancelled and the loop re-armed at the new interval
   * (or left cancelled for `0`). Unlike the constructor {@link EufyMegaOptions.pollMs}, this can be
   * changed after login.
   */
  setPollInterval(ms: number): void {
    this.opts.pollMs = ms;
    this.pollTimer.cancel();
    this.schedulePoll();
  }

  /**
   * One poll pass: re-read the device list, land what moved on the live devices, announce every property
   * whose value changed, and emit a semantic event for every param that changed value since the last pass.
   *
   * `propertyChanged` is the generic channel this exists for: most readable members arrive only as a
   * cloud param and no push carries them, so re-reading was the only way a caller could learn one had
   * moved and re-reading cannot say WHEN. A capability's own `source:"poll"` mapping is beside it, for a
   * state that carries something a bare property change cannot (`contact.ts` maps the contact param as a
   * third transport for a state its push and its station notify also report).
   *
   * Each change is decoded against the reporting device's capabilities, the same argument the push path
   * passes: a param id claimed by more than one capability cannot be resolved without it, so a poll
   * event declared on a contested id would be declared and then silently never emitted.
   *
   * Also emits `deviceState` for each device the diff reports as having re-reported. That is tracked
   * apart from the param diff because the two are different facts: the cloud can re-stamp a param with
   * an unchanged VALUE, which is no state change to report but is fresh proof the device is alive. A
   * device absent from the previous pass is skipped — first sight is discovery, not a transition;
   * {@link deviceState} answers an initial reading.
   *
   * A device with changed params is re-resolved by {@link widenCapabilities} once per pass, however many
   * of its params moved, since each re-resolution is a cloud param-list read.
   *
   * Then brings the secure-MQTT plane up to the roster ({@link syncMqttRoster}): the startup bring-up
   * sized it from the roster at login, which is empty when the cloud was unreachable then.
   *
   * Then re-reads every Tuya clean-line robot from the Tuya cloud ({@link readTuyaDevices}): its state
   * is not in the cloud record this pass diffs and no live channel carries it, so the poll is where it
   * stays fresh. That read runs after the `try`, not inside it, so a cloud error on the list diff does
   * not skip it; it reports its own failures and never rejects.
   */
  private async pollOnce(): Promise<void> {
    try {
      const diff = await this.registry.pollChanges();
      for (const dev of diff.added) this.emit("deviceAdded", dev);
      for (const dev of diff.removed) this.emit("deviceRemoved", dev);
      this.applyPolledParams(diff.params);
      for (const change of diff.params)
        for (const out of decodeCapabilityEvent({ source: "poll", ...change }, this.capsForEvent(change.deviceSn)))
          this.emitSemantic(out.event, out.payload);
      for (const dev of diff.reported) this.emit("deviceState", this.stateOf(dev));
      for (const sn of new Set(diff.params.map((c) => c.deviceSn))) await this.widenCapabilities(sn);
      await this.syncMqttRoster();
    } catch (e) {
      this.reportError(e);
    }
    await this.readTuyaDevices();
  }

  /**
   * Land a poll pass's CHANGES on every live {@link Device} and announce what moved, BEFORE anything
   * else derived from them is emitted.
   *
   * Ordered that way because live state is the map every capability getter reads: a listener reading a
   * getter inside a poll event handler has to see the value that event is about.
   *
   * The CHANGES, not the whole post-change map {@link ParamChange} also carries. That map is there so an
   * event decode can read sibling params; applying it would revert every id a realtime report made
   * fresher, because {@link DeviceRegistry.applyRealtimeParams} keeps a report apart from the cloud
   * record's params — the cloud list carries the pre-report value long after the device volunteered the
   * new one, so an open door reads as closed on the next pass that sees anything on that device move.
   *
   * That precedence is the reason a moved id is also RETIRED from the report map
   * ({@link DeviceRegistry.retireRealtimeParams}). The report outranks the cloud only while it is the
   * fresher half, and a diff on that id is the cloud stating a transition of its own — so left in place
   * the report would outrank it forever, and the next join of the two halves would revert this pass's
   * value and announce the revert. Retired for EVERY device the diff touched, not only a live one: the
   * join also feeds the `Device` a later {@link getDevice} builds, which no live entry exists for yet.
   */
  private applyPolledParams(changes: readonly ParamChange[]): void {
    const byDevice = new Map<string, RawParams>();
    for (const change of changes) {
      const params = byDevice.get(change.deviceSn) ?? {};
      params[change.paramType] = change.to;
      byDevice.set(change.deviceSn, params);
    }
    for (const [sn, params] of byDevice) {
      this.registry.retireRealtimeParams(sn, Object.keys(params).map(Number));
      const device = this.liveDeviceToAnnounce(sn);
      if (device) this.applyAndAnnounce(device, params);
    }
  }

  /**
   * The live {@link Device} for a serial, for a path that is about to ANNOUNCE against it — reporting
   * once when one the caller asked for has since been collected.
   *
   * An announcement carries the value read out of that device's own live state, so a collected device
   * cannot be announced for, and the caller is the only thing keeping one alive — {@link liveDevices} is
   * weak by contract. Losing announcements that way fails in the three worst ways at once: it is
   * non-deterministic (it turns on when the collector runs, so it holds in development and stops under
   * memory pressure), silent (no error, the events simply cease), and non-local (the obligation is on
   * {@link getDevice}, the symptom shows on `propertyChanged`).
   *
   * Neither alternative is available: re-deriving the value outside live state is two answers for one
   * reading, which is the disagreement the announcement exists to remove, and keeping every device alive
   * here reverses this map's own invariant. So it is LOUD.
   *
   * Reported only for a serial the caller DID ask for, since one never fetched has no object by definition
   * and was never owed an announcement — reporting those would name most of the account on every pass. The
   * dead entry is dropped as it is reported, which is what makes it once: a device let go on purpose must
   * not narrate every inbound signal for the rest of the session, and a later {@link getDevice} re-registers
   * the serial and resumes announcing.
   *
   * Deliberately not routed through {@link reportError}: nothing in this SDK failed, so it must not reach a
   * host's `error` handling. It is a usage fact, reported at `warn`.
   */
  private liveDeviceToAnnounce(sn: string): Device | undefined {
    const held = this.liveDevices.get(sn);
    if (!held) return undefined;
    const device = held.deref();
    if (device) return device;
    this.liveDevices.delete(sn);
    this.opts.logger?.warn?.(
      `[eufy] ${sn}: the Device handed to this caller has been garbage-collected, so its propertyChanged ` +
        `announcements have stopped. Keep a reference to every Device you want them for; getDevice(sn) resumes them.`,
    );
    return undefined;
  }

  /**
   * Apply a param map to one live {@link Device} and announce every property it moved, one
   * `propertyChanged` each. The one place the two halves are joined, shared by all three inbound paths
   * that reach live state.
   *
   * The device decides which of the changed names it will stand behind and what value each carries
   * ({@link Device.announcements}), so this stays a fan-out: no capability name, no member id, and no
   * second conversion of a wire value that could disagree with the getter beside it.
   *
   * Only a device a caller is HOLDING is announced for, because the announced value is read out of that
   * device's own live state and a serial nobody asked for has none. Resolving one on demand could not
   * help: a device built from the already-updated record has nothing to diff against, so the pass that
   * created it could never be the pass it announces. Such a device's liveness still reaches a host as
   * `deviceState`.
   *
   * Echoes of the SDK's own writes are announced rather than suppressed. An inbound path cannot tell a
   * change it caused from one an external actor caused, and suppressing on that guess is unsound, not
   * merely conservative: if a user also changes the value in the vendor app inside the window, the real
   * external change is the one lost — a wrong state held indefinitely, against one redundant idempotent
   * re-read.
   */
  private applyAndAnnounce(device: Device, params: RawParams): void {
    for (const change of device.announcements(device.applyParams(params)))
      this.emitSemantic("propertyChanged", { deviceSn: device.sn, ...change });
  }

  /**
   * Re-resolve a device a caller is holding, in case fresher evidence granted it a capability.
   *
   * A capability is granted on evidence the device reports, so one resolved before it had reported a
   * param lacks the capability that param proves — permanently, for that object, even once the value
   * starts arriving. This closes the gap for the `Device` instances already handed out: on new
   * evidence they gain the accessor, bound, without the caller re-fetching.
   *
   * Only widens, never retracts, and re-binds only when something was actually gained, so the common
   * poll costs one set comparison. Best-effort: a device that has been dropped, or a re-bind that
   * fails, must not break the poll loop for every other device.
   *
   * The whole record goes in, never a field-by-field copy of it: since this path only ever ADDS, a
   * field left behind here re-grants what the first resolution deliberately withheld — an attached
   * camera would take back the hub's guard mode on the first param change the poll saw.
   */
  private async widenCapabilities(sn: string): Promise<void> {
    const dev = this.liveDevices.get(sn)?.deref();
    if (!dev) return;
    try {
      const gained = dev.reresolve(await this.registry.record(sn));
      if (!gained.length) return;
      const ctx = await this.commandContext(sn);
      dev.bindActions(
        ctx,
        this.commandSinkFor(sn),
        this.mediaProviderFor(sn),
        this.ff09SettingsReaderFor(sn, ctx),
        rawDpCodec,
        this.deviceUsersFor(sn, ctx),
      );
      this.boundParamIds.set(sn, ctx.paramIds);
      this.emit("deviceCapabilities", { deviceSn: sn, gained, capabilities: [...dev.capabilities] });
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * Open the P2P session for ONE device's station, and nothing else.
   *
   * Auto-realtime warms every wired station on the account, which is what a host driving a
   * fleet wants. A caller that needs exactly one station does not: an unreachable station broadcasts a
   * local lookup to `255.255.255.255` **once a second for the full connect timeout** and sends a PPCS
   * lookup to every cloud address in the same tick, so warming a fleet to talk to one camera is a
   * burst of broadcast and NAT churn on the user's network for stations nobody asked about. Pair this
   * with `autoRealtime: false` to open only what is being used.
   *
   * Resolves when the station is connected; rejects on its connect timeout. Best-effort and idempotent
   * — an already-open session resolves immediately.
   */
  async connectStation(deviceSn: string, signal?: AbortSignal): Promise<void> {
    if (!this.registry.list().length) await this.lookupDevices();
    await this.p2p.ensureStation(this.p2p.stationKeyOf(deviceSn), signal);
  }

  /**
   * Bring an RTC station's command channel up now, so a command fires without a cold connect. Answers the hold's
   * disposer; throws for any other station, and while logged out.
   */
  keepStationWarm(stationSn: string): () => void {
    const route = this.rtcRouteFor(stationSn, { cmd: 0, sub: 0, channel: 255 });
    if (!route || route.attached) throw new Error(`rtc: ${stationSn} has no warm command session`);
    return this.rtc.keepWarm(route);
  }

  /** Eagerly open P2P sessions for WIRED stations only (persistent — they don't drain). Battery
   *  stations stay closed until an on-demand open, and a station on an RTC route, which the app does not
   *  connect over P2P, is never opened here. Best-effort per station: one that fails is
   *  handed to {@link reopenWiredStation}. */
  private async warmWiredP2P(
    readiness = createPlaneReadiness(),
    signal?: AbortSignal,
  ): Promise<RealtimePlaneReadiness> {
    const wired = new Set<string>();
    for (const d of this.registry.p2pDevices()) {
      const key = this.p2p.stationKeyOf(d.sn);
      if (this.stationPower(key) === "wired" && !this.rtcRouteFor(key)) wired.add(key);
    }
    readiness.required = wired.size;
    readiness.pending = wired.size;
    await Promise.all(
      [...wired].map((sn) =>
        this.p2p.ensureStation(sn, signal).then(
          () => {
            readiness.ready++;
            readiness.pending--;
          },
          (_error) => {
            if (signal?.aborted) return;
            readiness.failed++;
            readiness.pending--;
            this.reopenWiredStation(sn);
          },
        ),
      ),
    );
    return readiness;
  }

  /**
   * A station's power tier for the P2P lifecycle: a HomeBase/station is `"wired"` (persistent); a
   * standalone device is `"battery"` iff its resolved capabilities include `battery` and its thing
   * description does not mark it a mains camera, else `"wired"`.
   * Keyed on the STATION's own power, never a child's (a battery cam attached to a wired HomeBase draws
   * from the base's persistent session). Reads capabilities on the client side — no model type leaks to
   * transport (the router only ever sees the `"wired"|"battery"` string).
   */
  private stationPower(parentSn: string): PowerTier {
    const d = this.registry.list().find((x) => x.sn === parentSn);
    if (!d) return "wired";
    if (d.deviceClass === "homebase") return "wired";
    return this.powerOf(d);
  }

  /**
   * How a listed device is powered, as its own live media is budgeted: `"battery"` or `"wired"`, read off its
   * capabilities, its description and the values it last reported, as the SDK's own media egress reads it. A camera
   * on a HomeBase answers for itself, not for its station. `undefined` for a serial the device list does not hold.
   *
   * @example
   * ```ts
   * if (eufy.powerTierOf(sn) === "battery") {
   *   // wake it only on demand
   * }
   * ```
   */
  powerTierOf(sn: string): PowerTier | undefined {
    const d = this.registry.list().find((x) => x.sn === sn);
    return d && this.powerOf(d);
  }

  /** {@link cameraPowerTier} for a listed device, on the context its resolved capabilities and description give. */
  private powerOf(d: EufyDevice): PowerTier {
    const raw = (d.raw ?? {}) as Record<string, any>;
    const things = this.registry.thingsOf(d.sn);
    const params = d.params ?? {};
    const { codec, capabilities } = resolveDevice({
      deviceType: typeof raw.device_type === "number" ? (raw.device_type as number) : undefined,
      model: d.model,
      category: d.category,
      params,
      things,
    });
    return cameraPowerTier({ codec, capabilities: new Set(capabilities), things, paramValue: (p) => params[p] });
  }

  /**
   * Speculatively open the P2P session of the station behind `deviceSn`, if the caller opted this
   * semantic event in — so a stream or talkback opened right after a doorbell ring or a detection starts
   * warm instead of paying a cold open.
   *
   * Five gates. `autoRealtime: false` means the SDK opens nothing on its own initiative at all;
   * {@link EufyMegaOptions.prewarmEvents} must name the event, and it names none by default, which is
   * what makes pre-warm opt-in; the station must be one the account actually reports; it must not be on an
   * RTC route, which the app does not connect over P2P; and its power tier must
   * be one {@link EufyMegaOptions.prewarmTiers} allows.
   *
   * The tier is resolved for the STATION whose session would open, which is why an attached camera is
   * judged by its base — {@link P2PCommandRouter.stationKeyOf} is the single source of that mapping, and
   * {@link stationPower} of the tier. A station with no record of its own is declined rather than
   * pre-warmed: {@link stationPower} answers `"wired"` for one it cannot find, because the tier it feeds
   * the session lifecycle must always be an answer — and taking that answer here is how a battery camera
   * gets pre-warmed under a `"wired"`-only opt-in.
   *
   * Best-effort and unawaited: a pre-warm nobody uses must cost the caller nothing, so a failed open
   * surfaces on `error` like any other background transport failure.
   */
  private prewarmForEvent(event: string, deviceSn: string): void {
    if (this.opts.autoRealtime === false) return;
    if (!this.prewarmEvents.has(event)) return;
    const station = this.p2p.stationKeyOf(deviceSn);
    if (!this.registry.list().some((device) => device.sn === station)) return;
    if (this.rtcRouteFor(station)) return;
    if (!this.prewarmTiers.has(this.stationPower(station))) return;
    void this.p2p.prewarm(station);
  }

  /**
   * Connect a secure-MQTT transport for one of the app's stacks with that stack's certificate, and return it
   * **connected but not installed**: {@link ensureMqttStarted} owns installing it, subscribing devices, and the
   * epoch check. The security and light stacks connect as the app's `MqttConnectOption`: client id
   * `android-{app_name}-{user_id}-{openudid}`, keepalive 300 s, reconnect 4 s doubling to 64 s, 10 attempts.
   */
  private async startMqtt(scope: MqttScope): Promise<SecureMqtt> {
    const auth = this.mega.auth;
    if (!auth) throw new Error("login() first");
    if (!this.registry.list().length) await this.lookupDevices();
    const creds = await this.getUserMqttInfo(scope === "default" ? undefined : scope);
    if (scope === "default") {
      // The clean line's `MqttConnectionNew`: `android-{app_name}-{user_id}-{mqttUUID}{endpoint:8883 without "-"}`, the
      // `mqttUUID` a fresh random UUID's 32 hex per client (`CleanBridgeAppSettingImpl` → `EncryptUtil.generateUUID`),
      // Paho's keepalive, and a lost connection retried at once, three times.
      const clientId =
        `android-${creds.app_name ?? "eufy_mega"}-${creds.user_id ?? auth.userId}-` +
        `${randomUUID().replace(/-/g, "")}${creds.endpoint_addr.replace(/-/g, "")}:8883`;
      return await this.connectMqtt(creds, { clientId, backoff: { minS: 0.001, maxS: 0.001, attempts: 3 } });
    }
    const connect = (c: SecureMqttCredentials) =>
      this.connectMqtt(c, {
        clientId: `android-${c.app_name ?? scope}-${c.user_id ?? auth.userId}-${this.mega.openudid}`,
        keepaliveS: 300,
        backoff: { minS: 4, maxS: 64, attempts: 10 },
        resubscribeMs: 5000,
        downlinkWatchdog: scope === "eufy_security",
      });
    if (scope !== "eufy_security") return await connect(creds);
    // The security certificate may be the cached one: refused, it is asked again, as the app's force refresh does.
    return await connect(creds).catch(async () => connect(await this.mega.getUserMqttInfo(scope, true)));
  }

  /**
   * Connect one secure-MQTT transport with `opts` and wire its decode and fan-out. See {@link startMqtt}.
   *
   * The fan-out is wired once the connection stands, so an attempt that is discarded — a client id the
   * broker refuses, a socket that dies mid-handshake — never reports a connection a consumer never had;
   * the connect it just completed is announced here instead. Errors raised while connecting are held
   * only to keep an emitter without an `error` listener from throwing, and are reported once the
   * transport is one a consumer owns.
   *
   * The inbound decode is gated by the reporting device's own capabilities, so one line's decoder never
   * runs against another's traffic, and the DP frame is unwrapped here — the layer that may import the
   * transport — so a capability reads tags without owning any framing.
   */
  private async connectMqtt(
    creds: SecureMqttCredentials,
    opts: Pick<SecureMqttOptions, "clientId" | "keepaliveS" | "backoff" | "resubscribeMs" | "downlinkWatchdog">,
  ): Promise<SecureMqtt> {
    const transport = new SecureMqtt({ credentials: creds, ...opts, logger: this.opts.logger });

    const whileConnecting: unknown[] = [];
    const hold = (e: unknown): void => void whileConnecting.push(e);
    transport.on("error", hold);
    await transport.connect();
    transport.off("error", hold);

    transport.on("connect", () => this.emit("connect"));
    transport.on("disconnect", (r) => this.emit("disconnect", r));
    transport.on("message", (m) => {
      this.emit("message", m); // raw MQTT message (low-level escape hatch)
      if (m.deviceSn) {
        // The map stream. A protocol-41 message is nothing else, so it stops here rather than being
        // walked by DP parsers that would each correctly decline it.
        const frame = parseBizMapFrame(m.raw);
        if (frame) {
          this.emit("mapFrame", { deviceSn: m.deviceSn, frame });
          this.applyMapFrame(m.deviceSn, frame);
          return;
        }
      }
      if (m.topic) this.processAvailabilityMessage(m.topic, m.raw);
      const dev = m.deviceSn ? this.registry.list().find((d) => d.sn === m.deviceSn) : undefined;
      const signal = {
        source: "mqtt" as const,
        deviceSn: m.deviceSn,
        topic: m.topic,
        raw: m.raw,
        frame: parseDpMessage(m.raw) ?? (dev && parseFf09Notify(m.raw, dev)),
        dpParams: parseAiotDpReport(m.raw),
      };
      const caps = m.deviceSn ? this.capsForEvent(m.deviceSn) : undefined;
      const reported = signal.dpParams ? [{ params: signal.dpParams }] : [];
      this.applyRealtimeReport(m.deviceSn, [...reported, ...decodeCapabilityState(signal, caps)]);
      for (const out of decodeCapabilityEvent(signal, caps)) this.emitSemantic(out.event, out.payload, { edge: true });
    });
    transport.on("error", (e) => this.reportError(e));

    this.emit("connect");
    for (const e of whileConnecting) this.reportError(e);
    return transport;
  }

  /**
   * Subscribe the devices on one credential scope; a failing subscribe is reported, not fatal (one
   * unreachable device must not stop the rest of the roster from coming up).
   * A device is recorded in that transport's {@link mqttSubscribed} entry before its subscribe is awaited,
   * whatever the outcome, so a pass running alongside or after skips it: each device is attempted once
   * per transport.
   * Its realtime-init is not awaited: a light's answer can take up to its 15 s wait, which must not hold the
   * scope's bring-up.
   *
   * A Tuya clean-line device (`eufy_home_tuya`) is not subscribed: its state lives on the Tuya cloud,
   * and the broker refuses its `eufy_home` topics on every credential.
   */
  private async subscribeMqttDevices(scope: MqttScope, transport: RealtimeTransport): Promise<void> {
    let subscribed = this.mqttSubscribed.get(transport);
    if (!subscribed) this.mqttSubscribed.set(transport, (subscribed = new Set()));
    for (const d of this.mqttDevicesOf(scope)) {
      if (subscribed.has(d.sn)) continue;
      subscribed.add(d.sn);
      try {
        // The app names a topic's product by `snToPn`; the security stack's category is `eufy_security`.
        const pnDevice = await this.mqtt.withPn(d);
        await transport.subscribeDevice(scope === "eufy_security" ? { ...pnDevice, category: scope } : pnDevice);
        void this.sendRealtimeInit(d.sn).catch((e) => this.reportError(e));
      } catch (e) {
        this.reportError(e);
      }
    }
  }

  /**
   * Start every credential scope the roster now needs and has no transport for, and subscribe the
   * devices that joined a scope already up — each scope's failure reported, not thrown. A no-op once
   * the realtime generation is superseded or was never started.
   */
  private async syncMqttRoster(): Promise<void> {
    if (this.realtimeGeneration?.epoch !== this.realtimeEpoch) return;
    await Promise.all(
      this.mqttScopesInUse().map(async (scope) => {
        const transport = this.transports.get(scope);
        try {
          (transport as SecureMqtt | undefined)?.restart();
          await (transport ? this.subscribeMqttDevices(scope, transport) : this.ensureMqttStarted(scope));
        } catch (e) {
          this.reportError(e);
        }
      }),
    );
  }

  /**
   * Send whatever a device's capabilities want sent once its realtime channel is up — for a line whose
   * state is pushed on change with no heartbeat, the request that makes its state readable before the
   * first write. Best-effort: reported, never fatal, since a device that ignores it is only left with
   * the state it would have had anyway.
   */
  private async sendRealtimeInit(sn: string): Promise<void> {
    const caps = this.registry.capabilitiesForDevice(sn);
    if (!caps || !needsRealtimeInit(caps)) return;
    const cmds = buildRealtimeInit(caps, await this.commandContext(sn));
    if (!cmds.length) return;
    const sink = this.commandSinkFor(sn);
    for (const cmd of cmds) await sink.dispatch(cmd);
  }

  /**
   * The open P2P sessions, by key. P2P is auto-managed: wired stations are warmed at login, battery
   * stations open on demand (command / stream, or an opted-in event pre-warm) and the camera ends them — so this
   * map grows and shrinks over time.
   *
   * One session per station, keyed by its serial, as the app holds one connection per serial;
   * `p2pConnect(stationSn)` / `p2pClose(stationSn)` track them.
   */
  getP2pSessions(): Map<string, P2PSession> {
    return this.p2p.getSessions();
  }

  /**
   * The people enrolled on a station, read from its own `person_basic_info` table through
   * {@link readStationTable}.
   *
   * The cloud roster (`api.getFaces()`) answers empty for an account that keeps its faces on the
   * station, because they were never uploaded — the station holds them.
   *
   * Resolves with the rows the station returned that are objects. Rejects as {@link readStationTable}
   * does.
   *
   * `stranger<n>` names are the station's own placeholders for a face nobody has named, and are
   * returned as they arrive; a caller that wants only named people filters them.
   */
  async getStationFaces(stationSn: string, opts: StationReadOptions = {}): Promise<StationFace[]> {
    const rows = await this.readStationTable(stationSn, "person_basic_info", opts);
    return rows.filter((row): row is StationFace => typeof row === "object" && row !== null);
  }

  /**
   * A station's storage report, read over P2P for a HomeBase 3 or RTC for a T8N00. An attached
   * camera's serial resolves to its station.
   *
   * Rejects on an unknown or unsupported station, a missing account or route, a station that cannot
   * be reached, a refused report or a reply that does not arrive in time.
   */
  async readStationStorage(stationSn: string, opts: StationReadOptions = {}): Promise<StationStorage> {
    const { station, accountId, route } = await this.stationReadTarget("readStationStorage", stationSn);
    const model = this.registry.list().find((d) => d.sn === station)?.model;
    if (!model || !STORAGE_REPORT_MODELS.has(model))
      throw new Error(`readStationStorage: ${station} is not a T8030 or T8N00`);
    if (model === "T8N00") {
      if (route?.stationSn !== station) throw new Error(`readStationStorage: no RTC route for ${station}`);
      return parseStationStorage(await this.rtc.readStorageInfo(route, opts));
    }
    await this.p2p.ensureStation(station, opts.signal);
    const session = this.p2p.getSessions().get(station);
    if (!session) throw new Error(`readStationStorage: no P2P session for ${station}`);
    return parseStationStorage(await session.readStorageInfo({ accountId, ...opts }));
  }

  /**
   * The rows of one of a station's own tables (`history_record_info`, `person_basic_info`, …), read over
   * the transport the station speaks: the RTC data channel on an RTC route, P2P for any other
   * station. The query is the table's whole content; the rows are the station's, shaped by it.
   *
   * Resolves with the rows the station returned. Rejects on a serial not in the device list, signed out, on a station that cannot be reached, on a query the station refuses, and
   * on the reply not arriving in time. Assembling the reply is the transport's; this resolves which
   * station, which transport and which account id.
   */
  async readStationTable(stationSn: string, table: string, opts: StationReadOptions = {}): Promise<unknown[]> {
    const { station, accountId, route } = await this.stationReadTarget("readStationTable", stationSn);
    if (route) return this.rtc.readTable(route, table, opts);
    await this.p2p.ensureStation(station, opts.signal);
    const session = this.p2p.getSessions().get(station);
    if (!session) throw new Error(`readStationTable: no P2P session for ${station}`);
    return session.readDatabase(table, { accountId, ...opts });
  }

  /**
   * The rows a station's `history_record_info` table holds for one `day` (`yyyyMMdd`, station-local), read
   * over its P2P session page by page. {@link readStationTable} answers that table's current day only.
   *
   * Read on a station whose product description names inner cmd 10011 in `query_event_list_cmd`, as the app
   * picks this read. A row at either end can belong to the neighbouring day. `opts.timeoutMs` bounds each
   * page's reply; `opts.signal` ends the whole read. Rejects as {@link readStationTable} does, on a station on
   * an RTC route, on a station whose description does not name 10011, and on a page that does not move back.
   */
  async readStationHistory(stationSn: string, day: string, opts: StationReadOptions = {}): Promise<unknown[]> {
    const { station, accountId, route } = await this.stationReadTarget("readStationHistory", stationSn);
    if (route) throw new Error(`readStationHistory: ${station} is an RTC station; its history is not read by day here`);
    if (this.registry.thingDefault(station, "query_event_list_cmd") !== "10011")
      throw new Error(`readStationHistory: ${station} does not read its history with cmd 10011`);
    await this.p2p.ensureStation(station, opts.signal);
    const session = this.p2p.getSessions().get(station);
    if (!session) throw new Error(`readStationHistory: no P2P session for ${station}`);
    return session.readRecordDay({ accountId, day, ...opts });
  }

  /**
   * One page of a T8N00 recorder's history. The limit is 1–800 rows, including any repeated
   * boundary. Either request records older than `beforeId` or select one station-local `day`
   * (`yyyyMMdd`). A dated page is a single sample with no continuation. Without either selector
   * the page starts at the newest record. The timeout covers discovery, connection and reply.
   */
  async readStationHistoryPage(
    stationSn: string,
    opts: StationReadOptions & StationHistoryQuery,
  ): Promise<StationHistoryPage> {
    const { limit, beforeId, day, timeoutMs = DB_TABLE_TIMEOUT_MS } = opts;
    if (!Number.isInteger(limit) || limit < 1 || limit > 800)
      throw new RangeError("readStationHistoryPage: expected a limit from 1 to 800");
    if (beforeId !== undefined && (!Number.isSafeInteger(beforeId) || beforeId <= 0 || day !== undefined))
      throw new RangeError("readStationHistoryPage: expected a positive cursor without a day");
    if (day !== undefined && (typeof day !== "string" || !/^\d{8}$/.test(day)))
      throw new RangeError("readStationHistoryPage: invalid day");
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
      throw new RangeError("readStationHistoryPage: invalid timeout");
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(opts.signal ? [opts.signal] : [])]);
    signal.throwIfAborted();
    const epoch = this.realtimeEpoch;
    const user = this.mega.auth?.userId;
    if (!user) throw new Error("readStationHistoryPage: login() first");
    const checkRead = () => {
      signal.throwIfAborted();
      if (this.realtimeEpoch !== epoch || this.mega.auth?.userId !== user)
        throw new Error("readStationHistoryPage: login changed");
    };
    const { station, route } = await abortable(this.stationReadTarget("readStationHistoryPage", stationSn), signal);
    checkRead();
    if (station !== stationSn || route?.stationSn !== station || this.stationOf(station).station?.model !== "T8N00")
      throw new Error("readStationHistoryPage: expected a T8N00 on an RTC route");
    const page = { limit, beforeId, day };
    const rows = await this.rtc.readTable(route, "history_record_info", { signal, timeoutMs }, page);
    checkRead();
    const cameras = new Set(
      this.registry
        .list()
        .filter((d) => d.stationSn === station && d.sn !== station)
        .map((d) => d.sn),
    );
    return parseStationHistoryPage(rows, station, cameras, page);
  }

  /**
   * One image stored on a station on an RTC route, by the on-station path a table row names
   * (`thumb_path`, …), read over the station's data channel.
   *
   * Resolves with the image bytes as the station holds them. Rejects on a serial not in the device list,
   * signed out, on a station on no RTC route, on a station that cannot be
   * reached, and on the reply not arriving in time. Fetching the image is the transport's; this resolves
   * which station and which account id.
   */
  async readStationImage(stationSn: string, filePath: string, opts: StationReadOptions = {}): Promise<Buffer> {
    const { station, route } = await this.stationReadTarget("readStationImage", stationSn);
    if (!route)
      throw new Error(`readStationImage: ${station} is not an RTC station; its stored images are not read here`);
    return this.rtc.readImage(route, filePath, opts);
  }

  /**
   * The station a database read goes to, the account id it is quoted and its RTC route, if any. The account id is
   * esiotkit's `p2pRequest` one (its `QueryTableKt` reads): the station's stated `admin_user_id`, else the signed-in
   * user's. Throws, prefixed with `op`, on a serial the device list does not carry and signed out.
   */
  private async stationReadTarget(
    op: string,
    stationSn: string,
  ): Promise<{ station: string; accountId: string; route: RtcRoute | undefined }> {
    if (!this.registry.list().length) await this.lookupDevices();
    const station = this.p2p.stationKeyOf(stationSn);
    const found = this.stationOf(station);
    if (!found.station) throw new Error(`${op}: ${station} is not in the device list`);
    const accountId = adminUserIdOf(found.raw) ?? this.mega.auth?.userId;
    if (accountId === undefined) throw new Error(`${op}: no account id for ${station}, login() first`);
    return { station, accountId, route: this.rtcRouteFor(station, { cmd: 1350, sub: 1306, channel: 255 }) };
  }

  /**
   * The liveness facts for one device — see {@link DeviceState}. Facts, not an `online` verdict: "how
   * long is too long" is a threshold that belongs to the caller, and it differs per device class.
   *
   * The `deviceState` event announces when a device reports in.
   */
  deviceState(sn: string): DeviceState {
    const dev = this.registry.list().find((d) => d.sn === sn);
    return dev ? this.stateOf(dev) : { sn, stationSn: this.p2p.stationKeyOf(sn) };
  }

  /**
   * Return the latest explicit availability observation for `sn`, or `undefined` when no verified
   * vendor signal has been observed. This never derives a state from {@link DeviceState.lastSeenMs},
   * connection silence, P2P lifecycle, operation failures or caller-selected timeouts.
   */
  deviceAvailability(sn: string): AvailabilityObservation | undefined {
    return this.availabilityObservations.get(sn);
  }

  /** Decode a verified wire signal, then assign its device-availability semantics at the client seam. */
  private processAvailabilityMessage(topic: string, raw: unknown): void {
    const signal = parseStateInfoSignal(topic, raw);
    if (!signal) return;
    this.applyAvailabilityObservation({
      entity: { kind: "device", sn: signal.deviceSn },
      availability: signal.status ? "available" : "unavailable",
      source: { transport: "smqtt", signal: "state-info" },
      scope: "device",
      ...(signal.observedAt === undefined ? {} : { observedAt: signal.observedAt }),
      ...(signal.sequence === undefined ? {} : { sequence: signal.sequence }),
      receivedAt: Date.now(),
    });
  }

  /**
   * Retain one authoritative observation per device and emit only state transitions. When both the
   * previous and incoming envelopes supply ordering evidence, an older message cannot overwrite newer
   * device truth. Exact duplicate ordering cannot reverse state. If comparable vendor ordering is
   * absent, handler arrival order defines which explicit observation is later. A same-state observation
   * still refreshes the retained evidence without re-emitting.
   */
  private applyAvailabilityObservation(observation: AvailabilityObservation): void {
    const sn = observation.entity.sn;
    const previous = this.availabilityObservations.get(sn);
    if (previous) {
      const sameSource =
        previous.source.transport === observation.source.transport &&
        previous.source.signal === observation.source.signal;
      const bothTimed = previous.observedAt !== undefined && observation.observedAt !== undefined;
      if (bothTimed && observation.observedAt! < previous.observedAt!) return;
      if (sameSource && (!bothTimed || observation.observedAt === previous.observedAt)) {
        if (
          previous.sequence !== undefined &&
          observation.sequence !== undefined &&
          observation.sequence < previous.sequence
        ) {
          return;
        }
        if (
          previous.sequence !== undefined &&
          observation.sequence === previous.sequence &&
          observation.availability !== previous.availability
        ) {
          return;
        }
      }
    }

    this.availabilityObservations.set(sn, observation);
    if (previous?.availability !== observation.availability) this.emit("availability", observation);
  }

  /**
   * The {@link DeviceState} for a device record already in hand — the shape {@link deviceState} returns
   * once it has resolved the serial, reused by the poll loop so emitting for a batch of devices doesn't
   * re-scan the roster per device.
   */
  private stateOf(dev: EufyDevice): DeviceState {
    return { sn: dev.sn, stationSn: this.p2p.stationKeyOf(dev.sn), lastSeenMs: dev.lastSeenMs };
  }

  /**
   * The capability set to disambiguate an inbound push/poll id with, or `undefined` when the serial is
   * unknown. Push ids are namespaced per device family, so the same integer means different things on
   * different hardware; `decodeEvent` needs the device's capabilities to pick the right mapping and
   * deliberately stays silent rather than guessing when it can't.
   */
  private capsForEvent(deviceSn: string | undefined): ReadonlySet<Capability> | undefined {
    return deviceSn ? this.registry.capabilitiesForDevice(deviceSn) : undefined;
  }

  /**
   * **Write** a device property. Asks the capability modules to build the command for this
   * `(name, value)` — the module owns how THIS device applies it. No `(name, value)` recipe → the
   * device doesn't support the property, so we throw {@link CapabilityNotSupportedError} rather than
   * a silent no-op. On success the device echoes the new state back as a param update — read it with
   * {@link getDevice} to confirm. A P2P write the router awaits, at either level, settles on the device's
   * answer and rejects with a `CommandResultError` when the device refuses it or does not answer.
   *
   * @param sn device serial.
   * @param name property name (e.g. "light", "brightness", "enabled").
   * @param value desired value.
   *
   * @example
   * ```ts
   * await eufy.setProperty(sn, "brightness", 50);
   * await eufy.setProperty(sn, "light", true);
   * ```
   */
  async setProperty(sn: string, name: string, value: boolean | number | string): Promise<void> {
    // WRITE path. Every property resolves through the
    // capability modules: the module picks the right command variant for THIS device (JSON control
    // vs direct-binary vs burst, which param id), and the sink routes it to the transport
    // (HomeBase-vs-standalone handled downstream). No cascade. Not every P2P write is answered, so a
    // missing recipe must throw, not silently no-op.
    const ctx = await this.commandContext(sn);
    const cmd = buildCapabilityCommand(name, value, ctx);
    // No module produced a command for this (device, action) → the device doesn't support it.
    // Throw instead of silently no-op'ing.
    if (!cmd) throw new CapabilityNotSupportedError(sn, name);
    await this.commandSinkFor(sn).dispatch(cmd);
  }

  /**
   * Arm a house, as the app's security page does. The house's cloud config takes the mode first
   * (`update_home_config`, `arm_status` 1 home, 2 away, 3 disarmed); a refusal rejects and nothing is sent. The
   * stations are then the ones its `get_home_config` names that the device list carries, else the house's own: a
   * station or a device that is its own, `eufy_security`, not held as a guest, and not a SmartDrop, lock (bar the
   * T8531 and T85V0), T8021, safe, tracker or chime. Each one online whose 1224 (unreported: home) is not already
   * the mode is written at once and awaited 6 s: the `1350` envelope `{mode_type, user_name}` on a platform-V2
   * device, else the direct 1224 frame. Online is the app's `device_is_online`, which {@link Device.thingValue}
   * reads. A station failing before its write (no `user_name` for the envelope) rejects the call before anything is
   * sent, as the app's use case then answers no station. Resolves once all have answered, with a {@link
   * HouseModeResult} for each station except one that refused with code 1, -3 or -133 or whose session did not
   * connect, which the app does not report either.
   *
   * @param houseId a house id, a device's {@link EufyDevice.houseId}.
   */
  async setHouseMode(houseId: string, mode: ArmingMode): Promise<HouseModeResult[]> {
    await this.mega.post("butler", "/app/butler/update_home_config", {
      house_id: houseId,
      arm_status: HOUSE_ARM_STATUS[mode],
    });
    const config = await this.mega.post<{ station_sns?: string[] }>("butler", "/app/butler/get_home_config", {
      house_id: houseId,
    });
    const devices = this.registry.list().length ? this.registry.list() : await this.lookupDevices();
    const named = devices.filter((d) => config?.station_sns?.includes(d.sn));
    const stations = named.length ? named : devices.filter((d) => d.houseId === houseId && armedWithHouse(d));
    const writes = await Promise.all(
      stations.map(async (d) => {
        const { sn, name } = d;
        const raw = (p: number) => this.registry.paramOf(sn, p);
        const local = Number.parseInt(raw(1224) ?? "", 10);
        const wire = Number.isNaN(local) ? 1 : local;
        const ctx = await this.commandContext(sn);
        const at = (w: number) => ({
          sn,
          ...(name ? { name } : {}),
          ...houseArmingState(w, sn, raw, (id) => thingValue(id, ctx, raw)),
        });
        const cmd = armingModeCommand(mode, ctx);
        const target = Number(commandReflection(cmd)?.raw);
        const skipped: HouseModeResult = { ...at(wire), result: "skipped" };
        if (!this.online(d) || wire === target) return async () => skipped;
        return async (): Promise<HouseModeResult | undefined> => {
          try {
            return (await this.routeAndReflect(sn, cmd))
              ? { ...at(target), result: "answered" }
              : { ...at(wire), result: "failed" };
          } catch (error) {
            const unrecorded = error instanceof CommandResultError && [1, -3, -133].includes(error.code ?? 0);
            if (unrecorded || error instanceof StationUnreachableError) return undefined;
            return { ...at(wire), result: "failed", error };
          }
        };
      }),
    );
    const settled = await Promise.all(writes.map((write) => write()));
    return settled.filter((r) => r !== undefined);
  }

  /**
   * Whether `d` is online, as the app works out `device_is_online` on every read: offline where the description
   * lists none; in outdoor mode (6271 `"1"`) an open session to the device, else its station's 1140 reading on,
   * or, off RTC, an open session to the station; an attached device also needs its 1131 on (unreported: a T8N00
   * station). Without a description: 1131 `"1"`, or an open session; an attached T81A0 reporting offline takes
   * its station's answer.
   */
  private online(d: EufyDevice): boolean {
    const param = (sn: string, p: number) => this.registry.paramOf(sn, p);
    const linked = (sn: string) => !!this.p2p.getSessions().get(sn)?.isConnected;
    const on = (v?: string) => v === "1" || v === "true" || v === "TRUE";
    const things = this.registry.thingsOf(d.sn);
    if (things) {
      if (!things.properties.device_is_online) return false;
      if (param(d.sn, 6271) === "1") return linked(d.sn);
      const st = d.stationSn || d.sn;
      const hub = on(param(st, 1140)) || (!this.rtcRouteFor(st, "live") && linked(st));
      const status = param(d.sn, 1131);
      return st === d.sn ? hub : hub && (status === undefined ? st.startsWith("T8N00") : on(status));
    }
    if (param(d.sn, 1131) === "1") return true;
    const parent =
      d.sn.startsWith("T81A0") && d.stationSn !== d.sn && this.registry.list().find((p) => p.sn === d.stationSn);
    return parent ? this.online(parent) : linked(d.sn);
  }

  /**
   * Restart a station: a HomeBase, or a camera-family device that is its own station.
   *
   * The restart is `RESTART_HUB` on the station's broadcast channel, so it reaches whatever owns the
   * P2P session. A standalone camera or doorbell owns its own session and is the station it restarts.
   * A camera attached to a HomeBase is not — the same frame would restart its HomeBase — so its serial
   * throws, as does any non-camera serial, rather than doing nothing. The device drops its connection
   * and returns after a minute or two; a HomeBase takes everything behind it offline meanwhile.
   */
  async reboot(sn: string): Promise<void> {
    const ctx = await this.commandContext(sn);
    const standaloneCamera = ctx.codec === "camera" && this.p2p.stationKeyOf(sn) === sn;
    if (!isHomeBase({ deviceType: ctx.deviceType, model: ctx.model }) && !standaloneCamera) {
      throw new Error(
        `reboot: ${sn} is neither a HomeBase nor a standalone camera (deviceType ${ctx.deviceType ?? "?"}, ` +
          `model ${ctx.model ?? "?"}) — restart addresses the station that owns the P2P session`,
      );
    }
    await this.p2p.rebootStation(sn);
  }

  /**
   * Build the {@link CommandContext} for a device: the evidence a capability uses to resolve a
   * command variant (channel, codec, deviceType, model, reported param/DP ids) plus the RESOLVED
   * capability set that gates command building.
   *
   * Resolves from the same `DeviceRegistry.record` (device-list params + category) and `resolveDevice` that {@link getDevice} uses, so the capability set here is byte-for-byte
   * what `device.has(cap)` / `buildActions` saw — a command is never rejected for a capability the
   * device model advertises.
   *
   * `paramIds` is cloud params UNION whatever the device reported over realtime — it is the evidence
   * gate behind the typed read getters, so a line whose state only ever arrives live still advertises
   * exactly the reads it has.
   */
  private async fetchDpCatalog(model: string): Promise<DpCatalog> {
    const cached = this.dpCatalogCache.get(model);
    if (cached) return cached;
    try {
      const raw = await this.mega.getProductDataPoint(model);
      const catalog = parseDpCatalog(raw);
      this.dpCatalogCache.set(model, catalog);
      return catalog;
    } catch {
      this.dpCatalogCache.set(model, EMPTY_DP_CATALOG);
      return EMPTY_DP_CATALOG;
    }
  }

  /** The {@link CommandContext} for a device, built from `known` when that record is already in hand. */
  private async commandContext(sn: string, known?: DeviceRecord): Promise<CommandContext> {
    const rec = known ?? (await this.registry.record(sn));
    // Resolve the record synchronously from the registry (already loaded by `record()`) — the same
    // single lookup the command sink uses, and it never opens a transport just to read a record.
    const dev = this.registry.require(sn);
    const raw = (dev.raw ?? {}) as Record<string, any>;
    const rawChannel = raw.device_channel;
    const channel = typeof rawChannel === "number" ? rawChannel : 0;
    const member = (raw.member ?? {}) as Record<string, any>;
    const parent = this.registry.list().find((d) => d.sn === rec.parentSn);
    const parentRaw = parent?.raw as Record<string, any> | undefined;
    const resolved = resolveDevice(rec);
    const dpCatalog =
      (resolved.codec === "vacuum" || resolved.codec === "mower") && rec.model
        ? await this.fetchDpCatalog(rec.model)
        : undefined;
    return {
      channel,
      stationChannel: typeof parentRaw?.device_channel === "number" ? parentRaw.device_channel : 0,
      timezone: recordString(parentRaw ?? {}, "time_zone"),
      deviceTimezone: recordString(raw, "time_zone"),
      codec: resolved.codec,
      deviceType: rec.deviceType,
      model: rec.model,
      category: dev.category,
      serial: sn,
      stationSerial: rec.parentSn,
      // Identity metadata for `info`, for a host's device-registry surface. `name` = the app-shown
      // device_name (registry's `name`), not the resolved codec/inferred name. firmware/hardware come
      // straight off the device record: `main_sw_version` / `main_hw_version` — the same fields the v6
      // app maps to `firmware_main_version` / `hardware_version`. `undefined` when the record omits them.
      name: dev.name,
      firmwareVersion: recordString(raw, "main_sw_version"),
      hardwareVersion: recordString(raw, "main_hw_version"),
      firmwareSubVersion: recordString(raw, "sec_sw_version"),
      macAddress: recordString(raw, "wifi_mac"),
      updateAvailable: raw.needUpdate === true || raw.needUpdate === 1 || raw.needUpdate === "1",
      paramIds: new Set([...Object.keys(rec.params), ...Object.keys(rec.dpParams ?? {})].map(Number)),
      paramValue: (param) => rec.params[param],
      online: () => this.online(dev),
      things: rec.things,
      capabilities: new Set(resolved.capabilities),
      // Member identity for ff09-* command devices (see core/contracts Ff09Identity).
      adminUserId: typeof member.admin_user_id === "string" ? member.admin_user_id : undefined,
      shortUserId: typeof member.short_user_id === "string" ? member.short_user_id : undefined,
      accountName: this.mega.accountName || undefined,
      nickName: this.mega.nickName,
      // The same claim the command sink routes on — a capability gates its P2P-only variants on this. Keyed on the P2P stack's own predicate (a usable `p2p_did` endpoint).
      hasP2p: P2PCommandRouter.claimsDevice(dev),
      // A station that isn't the device itself means HomeBase-attached (outdoor mode makes it its own).
      homeBaseAttached: rec.parentSn !== undefined,
      dpCatalog,
    };
  }

  /**
   * **Generic P2P request/reply query** — sends a `SET_PAYLOAD` sub-command and resolves with the
   * reply frame's `payload`. Transport-only escape hatch (the router owns the wire); the caller owns
   * the sub-command id and the reply shape (e.g. the doorbell's 6237 quick-response list).
   * @internal
   */
  p2pQuery(sn: string, subCmd: number, opts: { timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    return this.p2p.p2pQuery(sn, subCmd, opts);
  }

  /**
   * Connect FCM push — the always-on, server-initiated channel that delivers event + **thumbnail**
   * notifications (motion/person/doorbell/package, each with a thumbnail URL). Independent of
   * MQTT/P2P. On first run it registers a push token, tells the eufy cloud to push to it, then holds
   * the socket. With a `pushStore`, the token + seen ids persist so later runs just reconnect. Emits:
   *   - `push(event)` — normalised `PushEvent` (deviceSn, eventType, eventName,
   *     thumbnailUrl, cipher, payload, raw)
   *   - `pushRaw(raw)` — the raw `RawPushMessage`
   *   - `pushConnect` / `pushDisconnect`
   *
   * Started automatically by {@link ensureRealtime} after login. A semantic event the caller opted into
   * via {@link EufyMegaOptions.prewarmEvents} — none by default — also speculatively pre-warms that
   * camera's P2P session, so a following stream or talkback starts warm; {@link prewarmForEvent} owns that
   * decision, and the router stays event-agnostic.
   *
   * Returns the connected client rather than installing it. Registration can outlive a `disconnect()`,
   * and {@link ensureRealtime} owns the decision of whether a finished bring-up is still the current
   * one — so this never overwrites a channel a later login already brought up.
   *
   * Persisting the seen ids after each push reports a failed `save` through `error` rather than throwing:
   * the push handler runs inside the MCS socket's `data` callback, where a throw is an uncaught exception.
   */
  private async startPush(signal?: AbortSignal): Promise<PushClient> {
    if (!this.mega.auth) throw new Error("login() first");
    const store = this.opts.pushStore ?? new MemoryFcmStore();
    let persisted = store.load();
    if (!persisted) {
      const creds = await new FcmRegistrar(this.opts.logger).register();
      persisted = { creds, persistentIds: [] };
      store.save(persisted);
    }
    const persistedCreds = persisted.creds;

    // Tell the eufy cloud to push this account's events to our token (best-effort
    // — the MCS socket still receives even if this call's exact shape drifts).
    try {
      await this.mega.registerPushToken(persisted.creds.fcmToken);
    } catch (e) {
      this.reportError(e);
    }

    const client = new PushClient(persisted.creds, this.opts.logger);
    client.setPersistentIds(persisted.persistentIds);
    client.on("connect", () => this.emit("pushConnect"));
    client.on("disconnect", () => this.emit("pushDisconnect"));
    client.on("message", (raw: RawPushMessage) => this.emit("pushRaw", raw));
    client.on("push", (ev: PushEvent) => {
      // Enrich the transport-neutral push with its human event label (the transport stays
      // capability-blind — the id→name mapping is a model concern).
      if (ev.eventName === undefined && ev.eventType != null) ev.eventName = detectionName(ev.eventType);
      if (ev.thumbnailCandidate) void this.observeStoredImage(ev.thumbnailCandidate, ev.deviceSn);
      this.emit("push", ev); // raw normalized push (low-level escape hatch)
      // Capabilities map the push eventType → a semantic event (motion / doorbellPress / lockState…).
      const signal = {
        source: "push" as const,
        eventType: ev.eventType,
        eventName: ev.eventName,
        deviceSn: ev.deviceSn,
        stationSn: ev.stationSn,
        thumbnailUrl: ev.thumbnailUrl,
        payload: ev.payload as Record<string, unknown>,
      };
      const caps = this.capsForEvent(ev.deviceSn);
      if (caps) this.applyRealtimeReport(ev.deviceSn, decodeCapabilityState(signal, caps));
      const all = decodeCapabilityEvent(signal, caps);
      const repeat = all.some((out) => !STATE_EVENT_FIELDS[out.event]) && this.pushRepeats.repeat(ev);
      const decoded = repeat ? all.filter((out) => STATE_EVENT_FIELDS[out.event]) : all;
      this.opts.logger?.debug(
        `[push] in: eventType=${ev.eventType} device=${caps ? "known" : ev.deviceSn ? "unknown" : "none"} events=${decoded.length}${repeat ? " (repeat)" : ""}`,
      );
      for (const out of decoded) {
        this.emitSemantic(out.event, out.payload, { edge: true });
        const dsn = (out.payload.deviceSn as string | undefined) ?? ev.deviceSn;
        if (dsn) this.prewarmForEvent(out.event, dsn);
      }
      try {
        store.save({ creds: persistedCreds, persistentIds: client.getPersistentIds() });
      } catch (e) {
        this.reportError(e);
      }
    });
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        client.off("connect", onConnect);
        client.off("error", onError);
      };
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        client.close();
        reject(error);
      };
      const onAbort = () => {
        cleanup();
        client.close();
        reject(new RealtimeStartupSupersededError());
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      client.once("connect", onConnect);
      client.once("error", onError);
      client.connect();
    });
    client.on("error", (e) => this.reportError(e));
    return client;
  }

  /**
   * Admit only exact, account-known devices with resolved snapshot evidence into the passive store; a
   * station-only candidate is admitted under the event's device serial.
   */
  private async observeStoredImage(
    candidate: NonNullable<PushEvent["thumbnailCandidate"]>,
    eventDeviceSn?: string,
  ): Promise<void> {
    if (!this.storedImages) return;
    const { attribution } = candidate;
    const deviceSn =
      attribution.kind === "device" ? attribution.deviceSn : attribution.kind === "station" ? eventDeviceSn : undefined;
    if (!deviceSn) return;
    const account = this.mega.auth?.userId;
    if (!account) return;
    try {
      if (!this.registry.list().length) await this.registry.getDevices(false);
      if (this.mega.auth?.userId !== account) return;
      const caps = this.registry.capabilitiesForDevice(deviceSn);
      if (caps && hasProvidedAction(caps, "snapshotStored")) {
        this.storedImages.observe(deviceSn, candidate.url);
      }
    } catch (e) {
      this.reportError(e);
    }
  }

  /**
   * Tear down every realtime channel: close the secure-MQTT transport, all P2P sessions, and the FCM
   * push socket. Idempotent — safe to call when nothing is connected. Leaves the login session intact
   * (call {@link login} again to reconnect without re-authenticating).
   */
  async disconnect(): Promise<void> {
    this.realtimeEpoch++;
    if (this.realtimeGeneration) {
      const generation = this.realtimeGeneration;
      generation.superseded = readinessSnapshot(generation.result ?? generation.readiness, "superseded");
      generation.abort.abort();
      this.settleRealtimeGeneration(generation, "superseded");
    }
    await this.teardownRealtime();
  }

  /**
   * Disconnect and forget every installed secure-MQTT transport.
   *
   * Clearing both installed transports and their in-flight memos lets the next successful login own a
   * fresh set. Individual stale attempts retain their epoch guard and close only the transport they
   * created, so they cannot clear a successor generation's map.
   */
  private async closeMqttTransports(): Promise<void> {
    await Promise.all([...this.transports.values()].map((t) => t.disconnect()));
    this.transports.clear();
    this.mqttReady.clear();
  }

  /**
   * Close every realtime channel and stop the poll loop.
   *
   * Safe to run twice: each channel is cleared as it closes. The edge-trigger's memory of announced
   * states goes with them: it describes what was announced over a connection that no longer exists,
   * and keeping it would suppress the first report after a reconnect as a duplicate — leaving nothing
   * announced until the state next physically changes.
   */
  private async teardownRealtime(): Promise<void> {
    this.pollTimer.cancel();
    this.pushRetryTimer.cancel();
    for (const { timer } of this.stationReopens.values()) timer.cancel();
    this.stationReopens.clear();
    this.lastStateAnnounced.clear();
    await this.closeMqttTransports();
    this.rtc.close();
    await this.p2p.closeAll();
    this.pushClient?.close();
    this.pushClient = undefined;
  }

  /** True if a usable session (restored from store or freshly logged in) is held. */
  get loggedIn(): boolean {
    return this.mega.loggedIn;
  }

  /** Tear down realtime, clear passive media, and forget the persisted login session. */
  async logout(): Promise<void> {
    await this.disconnect();
    this.clearSession();
  }

  /** Forget the persisted session (forces a fresh login + 2FA next time) and clear account-owned media. */
  clearSession(): void {
    this.storedImages?.clear();
    this.storedImageAccount = undefined;
    this.mega.clearSession();
  }
}
