import { setTimeout as sleep } from "node:timers/promises";
import { coerceEnumValue, enumLabels } from "../../core/util.js";
import { DeviceType } from "../device-types.js";
import { DoorbellPushEvent } from "../push-events.js";
import { setScalar } from "./access.js";
import { bundled, wired } from "./bundle.js";
import { method, propertiesOf, provided, type Members, type Surface } from "./members.js";
import type { CapabilityModule } from "./types.js";
import type { MediaProvider } from "../../core/contracts.js";

/**
 * The app's doorbell device types (`TYPE_DEVICE_DOORBELL` 5, `TYPE_DEVICE_BATTERY_DOORBELL` 7,
 * `TYPE_DEVICE_BATTERY_DOORBELL_SMALL` 16, `TYPE_DEVICE_BATTERY_DOORBELL_DUAL_8213` 91,
 * `TYPE_DEVICE_DOORBELL_DUAL_8203` 93, `TYPE_DEVICE_BATTERY_DOORBELL_DUAL_8214` 94, and the C30/C31
 * `BATTERY_DOORBELL_C30` 95 / `BATTERY_DOORBELL_C31` 96, whose ring arrives as `PRESS_DOORBELL`), and the Video
 * Smart Lock S330 (`LOCK_8530`), whose button press arrives as `PRESS_DOORBELL`.
 */
const DOORBELL_TYPES: number[] = [
  DeviceType.DOORBELL,
  DeviceType.BATTERY_DOORBELL,
  DeviceType.BATTERY_DOORBELL_2,
  DeviceType.BATTERY_DOORBELL_PLUS,
  DeviceType.DOORBELL_SOLO,
  DeviceType.BATTERY_DOORBELL_PLUS_E340,
  DeviceType.BATTERY_DOORBELL_C30,
  DeviceType.BATTERY_DOORBELL_C31,
  DeviceType.LOCK_8530,
];

/**
 * The P2P **feature-command ids** this doorbell capability drives. Capability-owned wire vocabulary
 * (transport forwards `cmd.param` opaquely; full id→name catalog in the generated
 * `transport/p2p/commands.ts`).
 */
export const DOORBELL_CMD = {
  /** Play a stored quick response at the visitor: a direct-binary scalar whose value is the `voice_id`. */
  QUICK_RESPONSE: 1706,
  /** Whether the doorbell rings the existing wired chime box, written as the product's settings bundle sends it. */
  MECHANICAL_CHIME_SWITCH: 1703,
  /** Whether the HomeBase plays the doorbell's chime, written as the product's settings bundle sends it. */
  CHIME_SWITCH: 1702,
  /** Wide Dynamic Range image switch, written as the product's settings bundle sends it. */
  WDR_SWITCH: 1704,
  /** Chime ("ding-dong") volume 0-100, written as the product's settings bundle sends it. */
  DINGDONG_VOLUME: 1717,
  /** Chime ("ding-dong") tone, an index into {@link DoorbellRingtone}, written as the product's settings bundle sends it. */
  DINGDONG_RINGTONE: 1718,
  /**
   * Doorbell quick-response LIST fetch — the sub-command carried inside a `SET_PAYLOAD` (1350)
   * wrapper (app `APP_CMD_GET_CUSTOMIZE_VICOE_LIST`). The station replies with a `NOTIFY_PAYLOAD`
   * (1351) frame whose JSON is `{cmd:6237, payload:{voice_list:[{voice_id,voice_name,voice_path}]}}`.
   * App `GetQuickResponseListP2pParser`. NOTE: 6238
   * (`APP_CMD_GET_QUICK_RESPONSE`) is the single-file DOWNLOAD, not the list.
   */
  GET_QUICK_RESPONSE_LIST: 6237,
} as const;

/** Products with no evidence of the 1706 frame (no bundle row, no capture), so `playQuickResponse` stays absent. */
const NO_QUICK_RESPONSE_1706: ReadonlySet<string> = new Set(["T8223", "T8224", "T85V0", "T85M0", "T8530"]);

/**
 * Doorbell chime ("ding-dong") ringtone selection, as a 0-indexed list in the app picker's
 * top-to-bottom order (10 entries). `Circuit` (index 5) is a BEST-EFFORT spelling.
 */
export const DoorbellRingtone = {
  Default: 0,
  Silent: 1,
  Beacon: 2,
  Chord: 3,
  Christmas: 4,
  Circuit: 5,
  Clock: 6,
  Ding: 7,
  Hillside: 8,
  Presto: 9,
} as const;
/** A doorbell ringtone option — the value side of {@link DoorbellRingtone}. */
export type DoorbellRingtoneValue = (typeof DoorbellRingtone)[keyof typeof DoorbellRingtone];

/**
 * One of a Video Doorbell's **quick responses** — a canned voice reply it can play at a visitor.
 * Returned by `dev.doorbell()?.quickResponses()`; pass `voiceId` to `playQuickResponse`. Owned by the
 * doorbell capability (the client transport stays doorbell-agnostic — it only knows generic P2P).
 */
export interface QuickResponse {
  /** The response's `voice_id` — pass to `playQuickResponse` to play it. */
  voiceId: number;
  /** Human-readable label, e.g. "Please leave it at the door". */
  name: string;
  /** On-device audio path, e.g. `/system/snd//QuickReply_1.snd` or `/user/quick_respone_diy//QuickReply_5.aac`. */
  path: string;
  /** `false` = predefined/eufy-shipped (`/system/snd/`); `true` = user-recorded custom (`/user/…`). */
  custom: boolean;
}

/**
 * Bound doorbell controls — the object returned by `dev.doorbell()`. The status LED is NOT here: a
 * doorbell is a `camera`-codec device, so its LED lives on the shared `dev.camera().setStatusLed()`
 * surface, which swaps to the doorbell's own wire by family (one action, not a duplicate here).
 * `playQuickResponse` is always present (it orchestrates a live stream); `quickResponses` (a P2P
 * request/reply query that RETURNS data) is present only when the device is bound to a live client
 * with a {@link MediaProvider} — hence optional, call with `?.`.
 */
export type DoorbellActions = Surface<typeof DOORBELL_MEMBERS>;

/**
 * Parse a doorbell `voice_list` (the `{voice_id,voice_name,voice_path}` records the station returns
 * in the quick-response GET reply) into typed {@link QuickResponse}s. Pure/offline. The `custom` flag
 * is derived from the `voice_path` **prefix** (robust) — predefined responses live under `/system/snd/`,
 * user-recorded ones under `/user/…` — NOT from the id range (ids 1–3 predefined, 100+ custom, but the
 * path is authoritative).
 */
export function parseQuickResponses(
  voiceList: Array<{ voice_id?: unknown; voice_name?: unknown; voice_path?: unknown }>,
): QuickResponse[] {
  return (voiceList ?? []).map((v) => {
    const path = typeof v.voice_path === "string" ? v.voice_path : "";
    return {
      voiceId: Number(v.voice_id),
      name: typeof v.voice_name === "string" ? v.voice_name : "",
      path,
      custom: !path.startsWith("/system/snd/"),
    };
  });
}

/**
 * `doorbell` — chime / ringtone configuration on the `1702-1719`
 * `CMD_BAT_DOORBELL_*` range. The legacy `2015/2022/1306` ids are excluded. The button-
 * press *event* (ring) is delivered out-of-band via `CMD_DOORBELL_NOTIFY_PAYLOAD` (1701) /
 * push/MQTT — it is handled by the Phase-1 event normalizers, not as a device-list param.
 */
/**
 * Every `doorbell` feature, declared once.
 *
 * Two of the seven reads are read-ONLY here even though the device accepts a write, because the write
 * does not belong to this capability or is not confirmed:
 *  - `ringtoneVolume` (1708) — the WRITE lives on `audio`, which owns every volume wire. 1708 leaks
 *    onto non-doorbell cameras, so `audio` gates its setter on the doorbell capability instead.
 *  - `notificationMode` (1710) — a config JSON the device reports whole; no write is captured.
 *
 * Exported but NOT published: each entry states its wire id and its gate,
 * which the reference site does not carry.
 * @internal
 */
export const DOORBELL_MEMBERS = {
  /** The HomeBase plays the doorbell's chime, not the wired chime box `mechanicalChimeSwitch` drives. */
  chimeSwitch: {
    type: "bool",
    kind: "boolean",
    ...bundled(["device_chime_hb_alert_switch"], DOORBELL_CMD.CHIME_SWITCH),
    description: "The HomeBase plays the doorbell's chime, as the product's settings bundle writes and reads it.",
  },
  /** The doorbell rings the existing wired chime box. */
  mechanicalChimeSwitch: {
    type: "bool",
    kind: "boolean",
    ...bundled(["device_indoor_chime_switch"], DOORBELL_CMD.MECHANICAL_CHIME_SWITCH),
    description: "The existing wired chime box rings, as the product's settings bundle writes and reads it.",
  },
  /** Wide Dynamic Range image switch. */
  wdrSwitch: {
    type: "bool",
    kind: "boolean",
    ...bundled(["video_quality_wdr_switch"], DOORBELL_CMD.WDR_SWITCH),
    description: "Wide Dynamic Range (WDR) image switch, as the product's settings bundle writes and reads it.",
  },
  /**
   * The READ half of a control whose write lives on `audio` — hence `writtenElsewhere`, which is what
   * keeps the published schema's `writable` true even though this member declares no `write`. The split
   * is deliberate: `audio` owns every volume wire, but 1708 leaks onto non-doorbell cameras, so `audio`
   * gates its setter on this capability while the read stays here where it is doorbell-only. Distinct
   * from `dingdongVolume` (1717), which is a different control on a different wire.
   */
  ringtoneVolume: {
    param: 1708,
    type: "number",
    unit: "%",
    kind: "percent",
    writtenElsewhere: true,
    description:
      "Ringtone volume (1708). The WRITE is `audio`'s " + "setRingtoneVolume — that capability owns every volume wire.",
  },
  /**
   * Chime volume, bounded 0-100 like every sibling volume setter: the write is fire-and-forget, so an
   * out-of-range value would otherwise be sent as-is and look like it worked.
   */
  dingdongVolume: {
    param: DOORBELL_CMD.DINGDONG_VOLUME,
    type: "number",
    unit: "%",
    kind: "percent",
    min: 0,
    max: 100,
    description:
      "Doorbell chime volume 0-100, as the product's settings bundle sends it; distinct from ringtoneVolume.",
    ...wired("device_chime_hb_ring_volume", (v) => String(Number(v))),
  },
  /**
   * The chime tone, an INDEX rather than a level. Clamping a bad index would land on a real-but-wrong tone (garbage
   * → 0, too-big → 9) instead of failing, so anything outside {@link DoorbellRingtone} is refused.
   */
  dingdongRingtone: {
    param: DOORBELL_CMD.DINGDONG_RINGTONE,
    type: "number",
    kind: "enum",
    enumValues: enumLabels(DoorbellRingtone),
    args: [{ name: "ringtone", kind: "enum", description: "A tone INDEX, not a volume." }],
    description:
      "Doorbell chime ringtone SELECTION INDEX, not a bool, as the product's settings bundle sends it. " +
      "Named options: see the {@link DoorbellRingtone} enum. A write outside " +
      "that enum is REJECTED, not clamped into range — this is a " +
      "selection, not a volume, so a bad index would otherwise land on a real-but-wrong tone.",
    ...wired("device_chime_hb_alert_tones", (v) => {
      const tone = coerceEnumValue(DoorbellRingtone, v);
      return tone === undefined ? undefined : String(tone);
    }),
  },
  /**
   * A config blob the device reports WHOLE, so it is typed `string` and handed back unparsed — three
   * settings live inside it (motion notifications, ring notifications, notification style) and the SDK
   * lifts none of them out, because no `decode` is evidenced for the shape. Read-only: no write frame
   * has been captured for it, and a config JSON is exactly where a guessed write does the most damage.
   */
  notificationMode: {
    param: 1710,
    type: "string",
    kind: "text",
    description:
      "Notification config JSON {notification_motion_onoff,notification_ring_onoff," + "notification_style} (1710).",
  },
  /**
   * Play one of the doorbell's quick responses at the visitor. `voiceId` comes from
   * {@link DOORBELL_MEMBERS.quickResponses}. The doorbell only plays while it has an active media
   * session, so by default this briefly engages a live stream, sends, then tears it down.
   * `{ engage: false }` leaves an already-open stream alone.
   *
   * If engagement was requested but no stream comes up this THROWS, rather than firing 1706 into the
   * void and reporting success — the doorbell would play nothing. The wire is `QUICK_RESPONSE` 1706,
   * the SAME direct-binary command as camera on/off, carrying the voice id as its value.
   */
  playQuickResponse: method(
    ({ ctx, sink, media }) =>
      async (voiceId: number, opts: { engage?: boolean } = {}): Promise<void> => {
        const engage = opts.engage ?? true;
        let stream: Awaited<ReturnType<MediaProvider["live"]>> | undefined;
        if (engage) {
          if (!media) {
            throw new Error(
              "playQuickResponse needs a live media session to engage, but the device is not bound to a " +
                "live client — open a stream and call with { engage: false }",
            );
          }
          try {
            stream = await media.live();
          } catch (e) {
            throw new Error(
              `playQuickResponse could not engage a live stream (the doorbell only plays while live): ${
                e instanceof Error ? e.message : String(e)
              }`,
            );
          }
          await sleep(2500); // let the doorbell come live
        }
        try {
          await sink.dispatch(setScalar(DOORBELL_CMD.QUICK_RESPONSE, voiceId, ctx));
          if (stream) await sleep(1500); // let playback start before teardown
        } finally {
          try {
            stream?.stop();
          } catch {
            /* ignore */
          }
        }
      },
    "Play a quick response at the visitor.",
    (ctx) => !NO_QUICK_RESPONSE_1706.has(ctx.model ?? ""),
  ),

  /**
   * Fetch the doorbell's quick-response list — a P2P request/reply query that returns data, so it
   * exists only on a device bound to a media provider that offers one.
   *
   * The transport stays doorbell-agnostic: it runs a GENERIC SET_PAYLOAD query (sub-cmd → reply
   * payload); this capability owns the sub-command id (6237) and the reply parsing.
   */
  quickResponses: provided(
    "media",
    (m) =>
      m.p2pQuery &&
      (async (opts?: { timeoutMs?: number }): Promise<QuickResponse[]> => {
        const payload = await m.p2pQuery!(DOORBELL_CMD.GET_QUICK_RESPONSE_LIST, opts);
        const voiceList = Array.isArray(payload?.voice_list)
          ? (payload.voice_list as Array<Record<string, unknown>>)
          : [];
        return parseQuickResponses(voiceList);
      }),
    "Fetch the doorbell's quick-response list.",
  ),
} as const satisfies Members;

export const DOORBELL: CapabilityModule = {
  capability: "doorbell",
  description: "Doorbell chime / ringtone configuration (ring press is an event, not a param).",
  members: DOORBELL_MEMBERS,
  properties: propertiesOf(DOORBELL_MEMBERS),
  /**
   * Doorbells self-report no param of their own (the 1702-1719 settings also arrive from eufyCams), so a
   * doorbell is one of {@link DOORBELL_TYPES} or a product whose description lists the ring notification
   * switch `notification_ring_onoff`. Never the device's name: that is what its owner typed.
   */
  detection: {
    deviceTypes: DOORBELL_TYPES,
    detect: (rec) => rec.things !== undefined && "notification_ring_onoff" in rec.things.properties,
  },
  /**
   * Inbound FCM doorbell events (`DoorbellPushEvent`): ring press and the package trio.
   *
   * Pet (3106) is NOT here. The id is declared identically in the doorbell, indoor and HB3-paired
   * vocabularies, so it belongs to the camera-wide `motion` module that every camera binds; claiming
   * it here as well would make it a contested id that a doorbell — which has both capabilities —
   * matches twice, emitting one push as two events.
   */
  events: [
    { source: "push", match: DoorbellPushEvent.PRESS_DOORBELL, emit: "doorbellPress" },
    { source: "push", match: DoorbellPushEvent.PACKAGE_DELIVERED, emit: "packageDelivered" },
    { source: "push", match: DoorbellPushEvent.PACKAGE_TAKEN, emit: "packageTaken" },
    { source: "push", match: DoorbellPushEvent.PACKAGE_STRANDED, emit: "packageStranded" },
  ],
};
