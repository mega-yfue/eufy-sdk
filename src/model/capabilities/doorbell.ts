import { setTimeout as sleep } from "node:timers/promises";
import { coerceEnumValue, enumLabels } from "../../core/util.js";
import { DeviceType } from "../device-types.js";
import { DoorbellPushEvent } from "../push-events.js";
import { coercePercent, percentToLevel, setScalar } from "./access.js";
import { bundled, thingWrite, wired } from "./bundle.js";
import { method, propertiesOf, provided, type Members, type Surface } from "./members.js";
import type { CapabilityModule } from "./types.js";
import { reflectCommand, type MediaProvider } from "../../core/contracts.js";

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
  /** Chime ("ding-dong") volume, a level on the product's described range, written as the product's settings bundle sends it. */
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

/** Products `playQuickResponse` is not offered on. */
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
  /**
   * On-device audio path, e.g. `/system/snd//QuickReply_1.snd` or `/user/quick_respone_diy//QuickReply_5.aac`, or the
   * cloud's link for a response the cloud lists.
   */
  path: string;
  /** `false` = predefined/eufy-shipped (`/system/snd/`, or the cloud's `voice_type` 0); `true` = user-recorded. */
  custom: boolean;
}

/**
 * Bound doorbell controls — the object returned by `dev.doorbell()`. The status LED is NOT here: a
 * doorbell is a `camera`-codec device, so its LED lives on the shared `dev.camera().setStatusLed()`
 * surface, which swaps to the doorbell's own wire by family (one action, not a duplicate here).
 * `playQuickResponse` is always present (it orchestrates a live stream); `quickResponses` (a
 * query that RETURNS data) is present only when the device is bound to a live client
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
   * Chime volume: a percentage of the range the description lists (`device_chime_hb_ring_volume`, up to 26).
   * The bundle writes and reads 1717 as the level itself, so both directions convert. Bounded 0-100 like
   * every sibling volume setter: the write is fire-and-forget, so an out-of-range value would otherwise be
   * sent as-is and look like it worked.
   */
  dingdongVolume: {
    param: DOORBELL_CMD.DINGDONG_VOLUME,
    type: "number",
    unit: "%",
    kind: "percent",
    min: 0,
    max: 100,
    description:
      "Doorbell chime volume 0..100, sent as a level on the product's described range; distinct from ringtoneVolume.",
    ...wired("device_chime_hb_ring_volume", String),
    coerceFor: coercePercent("device_chime_hb_ring_volume"),
    write: (v, ctx) => {
      const raw = String(percentToLevel("device_chime_hb_ring_volume", Number(v), ctx));
      const cmd = thingWrite("device_chime_hb_ring_volume", raw, ctx);
      return cmd && reflectCommand(cmd, { param: DOORBELL_CMD.DINGDONG_VOLUME, raw });
    },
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
   * Fetch the doorbell's quick-response list, from the source the product's description names, as the app does:
   *
   * - The device, by a GENERIC SET_PAYLOAD query (sub-cmd 6237 → reply payload), where the description offers the
   *   action `play_quickresponse_p2p`, or where there is no description.
   * - The cloud, where it does not: a product that keeps no list of its own, or one behind a station whose firmware
   *   does not serve it.
   * - Both where the description lists `need_merge_quickresponse_list`: the cloud's predefined responses, then the
   *   device's whose name none of those has. One source failing leaves the other's list; both failing throws.
   */
  quickResponses: provided(
    "media",
    ({ p2pQuery, voiceClips }, { ctx }) => {
      const onDevice = !ctx.things || "play_quickresponse_p2p" in ctx.things.actions;
      const merge = !!ctx.things && "need_merge_quickresponse_list" in ctx.things.properties;
      const local =
        onDevice &&
        p2pQuery &&
        (async (opts?: { timeoutMs?: number }) => {
          const { voice_list } = (await p2pQuery(DOORBELL_CMD.GET_QUICK_RESPONSE_LIST, opts)) ?? {};
          return parseQuickResponses(Array.isArray(voice_list) ? voice_list : []);
        });
      const cloud =
        (merge || !onDevice) &&
        voiceClips &&
        (async () =>
          (await voiceClips()).map((c): QuickResponse => ({
            voiceId: c.id,
            name: c.name,
            path: c.url,
            custom: !c.builtIn,
          })));
      if (!local || !cloud) return local || cloud || undefined;
      return async (opts?: { timeoutMs?: number }): Promise<QuickResponse[]> => {
        const [shipped, own] = await Promise.allSettled([cloud(), local(opts)]);
        if (shipped.status === "rejected") {
          if (own.status === "rejected") throw own.reason;
          return own.value;
        }
        const list = shipped.value.filter((r) => !r.custom);
        const names = new Set(list.map((r) => r.name));
        return own.status === "rejected" ? list : [...list, ...own.value.filter((r) => !names.has(r.name))];
      };
    },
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
   * doorbell is a product whose description lists the ring notification switch `notification_ring_onoff`,
   * as the app's settings decide it, or the video lock T8530, whose description lists no bell but whose
   * button press arrives as `PRESS_DOORBELL`. Never the device's name: that is what its owner typed.
   */
  detection: {
    deviceTypes: [DeviceType.LOCK_8530],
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
