import { type DoorbellActions, type QuickResponse } from "../doorbell.js";
import { CAMERA_CMD } from "../camera.js";
import type { AudioActions } from "../audio.js";
import { bind } from "./bind.js";
import type { CommandContext } from "../types.js";
import { parseThingsList } from "../thing-description.js";
import type { MediaProvider } from "../../../core/contracts.js";

/** The bound `dev.doorbell()` object — every method is a member, derived in the barrel. */
const doorbellOf = (media?: MediaProvider) => bind<DoorbellActions>("doorbell", ctx, { media });

/**
 * Doorbell capability-native surface (offline). The status LED is NOT a doorbell action — it's the
 * shared `camera().setStatusLed()` surface (family-aware; see camera.spec). Here: play rides the
 * `set-param` direct-binary scalar (1706, value = voice_id), and the `quickResponses` query accessor
 * is present only when a media provider is bound (and parses its generic p2pQuery reply).
 */
const ctx: CommandContext = { channel: 3, codec: "camera", deviceType: 94, model: "T8214", paramIds: new Set() };

describe("doorbell actions", () => {
  it("has no setStatusLed — the LED is the shared camera surface, not a doorbell action", () => {
    const { acts } = doorbellOf();
    expect((acts as Record<string, unknown>).setStatusLed).toBeUndefined();
  });

  it("playQuickResponse with {engage:false} emits a direct-binary set-param (1706, value = voiceId)", async () => {
    const { acts, sent } = doorbellOf();
    // Caller says they already have a stream open → skip engagement, just dispatch.
    await acts.playQuickResponse!(2, { engage: false });
    expect(sent).toEqual([{ kind: "set-param", stationAccount: true, param: 1706, value: 2, channel: 3 }]);
  });

  it("playQuickResponse THROWS when engage is requested but no stream comes up (no silent success)", async () => {
    const { acts, sent } = doorbellOf();

    // (a) engage default, but the device isn't bound to a live client (no media provider).
    await expect(acts.playQuickResponse!(2)).rejects.toThrow(/not bound to a live client/);

    // (b) engage default, media present but live() fails → must reject, and NOT dispatch 1706.
    const media = {
      live: async () => {
        throw new Error("stream boom");
      },
    } as unknown as MediaProvider;
    await expect(doorbellOf(media).acts.playQuickResponse!(2)).rejects.toThrow(/could not engage a live stream/);
    expect(sent).toEqual([]); // nothing fired into the void
  });

  it("installs playQuickResponse on every doorbell except the models with no 1706 frame shown", () => {
    const has = (model: string) => "playQuickResponse" in bind<DoorbellActions>("doorbell", { ...ctx, model }).acts;
    for (const m of ["T8210", "T8213", "T8214", "T8222", "T8531"]) expect(has(m)).toBe(true);
    for (const m of ["T8223", "T8224", "T85V0", "T85M0", "T8530"]) expect(has(m)).toBe(false);
  });

  it("quickResponses is absent without a media provider, and parses the generic p2pQuery reply with one", async () => {
    expect(doorbellOf().acts.quickResponses).toBeUndefined();

    // The doorbell owns the semantics: it queries sub-cmd 6237 and parses {voice_list} → QuickResponse[].
    let queriedSubCmd = -1;
    const media = {
      p2pQuery: async (subCmd: number) => {
        queriedSubCmd = subCmd;
        return {
          voice_list: [
            { voice_id: 2, voice_name: "Please leave it at the door", voice_path: "/system/snd//QuickReply_2.snd" },
            { voice_id: 100, voice_name: "hello", voice_path: "/user/quick_respone_diy//QuickReply_4.aac" },
          ],
        };
      },
    } as unknown as MediaProvider;
    const { acts } = doorbellOf(media);
    expect(acts.quickResponses).toBeDefined();
    const list = await acts.quickResponses!();
    expect(queriedSubCmd).toBe(6237); // doorbell supplies the sub-command, not the transport
    expect(list).toEqual<QuickResponse[]>([
      { voiceId: 2, name: "Please leave it at the door", path: "/system/snd//QuickReply_2.snd", custom: false },
      { voiceId: 100, name: "hello", path: "/user/quick_respone_diy//QuickReply_4.aac", custom: true },
    ]);
  });
});

describe("doorbell quick-response source", () => {
  const thing = (actions: string[], properties: string[] = []) =>
    parseThingsList({
      things_list: [
        {
          profile: { product_code: "T8213" },
          actions: actions.map((identifier) => ({ identifier })),
          properties: properties.map((identifier) => ({ identifier, data_type: { type: "bool" } })),
        },
      ],
    }).T8213!;
  const row = (voice_id: number, voice_name: string) => ({
    voice_id,
    voice_name,
    voice_path: `/user/quick_respone_diy//${voice_id}.aac`,
  });
  const clips = [
    { voiceId: 1, name: "Leave it", path: "https://cloud.invalid/1", custom: false },
    { voiceId: 9, name: "Cloud recording", path: "https://cloud.invalid/9", custom: true },
  ];
  const setup = (things: CommandContext["things"], fail: { local?: boolean; cloud?: boolean } = {}) => {
    const p2pQuery = vi.fn(async () => {
      if (fail.local) throw new Error("device silent");
      return { voice_list: [row(100, "Leave it"), row(101, "Mine")] };
    });
    const voiceClips = vi.fn(async () => {
      if (fail.cloud) throw new Error("cloud down");
      return clips;
    });
    const media = { p2pQuery, voiceClips } as unknown as MediaProvider;
    const { acts } = bind<DoorbellActions>("doorbell", { ...ctx, model: "T8213", things }, { media });
    return { ids: async () => (await acts.quickResponses!()).map((r) => r.voiceId), acts, p2pQuery, voiceClips };
  };
  const LOCAL = "play_quickresponse_p2p";
  const MERGE = "need_merge_quickresponse_list";

  it("asks the device alone where the description offers its list, and without a description", async () => {
    for (const things of [undefined, thing([LOCAL])]) {
      const t = setup(things);
      expect(await t.ids()).toEqual([100, 101]);
      expect(t.voiceClips).not.toHaveBeenCalled();
    }
  });

  it("asks the cloud alone, recordings included, where the description offers no device list", async () => {
    for (const things of [thing(["play_quickresponse"]), thing([], [MERGE])]) {
      const t = setup(things);
      expect(await t.acts.quickResponses!()).toEqual<QuickResponse[]>([
        { voiceId: 1, name: "Leave it", path: "https://cloud.invalid/1", custom: false },
        { voiceId: 9, name: "Cloud recording", path: "https://cloud.invalid/9", custom: true },
      ]);
      expect(t.p2pQuery).not.toHaveBeenCalled();
    }
  });

  it("merges the cloud's predefined responses before the device's, the cloud's winning a shared name", async () => {
    expect(await setup(thing([LOCAL], [MERGE])).ids()).toEqual([1, 101]);
  });

  it("keeps to the cloud's predefined responses on a merging device with no device query bound", async () => {
    const media = { voiceClips: async () => clips } as unknown as MediaProvider;
    const { acts } = bind<DoorbellActions>("doorbell", { ...ctx, things: thing([LOCAL], [MERGE]) }, { media });
    expect((await acts.quickResponses!()).map((r) => r.voiceId)).toEqual([1]);
  });

  it("answers the other source's list when one fails, and throws when both do", async () => {
    const both = thing([LOCAL], [MERGE]);
    expect(await setup(both, { local: true }).ids()).toEqual([1]);
    expect(await setup(both, { cloud: true }).ids()).toEqual([100, 101]);
    await expect(setup(both, { local: true, cloud: true }).ids()).rejects.toThrow("device silent");
  });
});

describe.each([
  [
    "T8224",
    95,
    "camera",
    ["setChimeSwitch", "setDingdongRingtone", "setDingdongVolume", "setMechanicalChimeSwitch"],
    true,
  ],
  ["T85V0", 203, "camera", [], true],
  ["T85M0", undefined, "camera", ["setChimeSwitch", "setDingdongRingtone", "setDingdongVolume"], true],
  ["T8530", 55, "lock", [], false],
  ["T8531", undefined, "lock", [], true],
] as const)("%s: binds the doorbell setting writes its bundle sends", (model, deviceType, codec, setters, ringtone) => {
  const dev: CommandContext = {
    channel: 0,
    codec,
    deviceType,
    model,
    things: parseThingsList({
      things_list: [
        {
          profile: { product_code: model },
          properties: ["device_chime_hb_alert_switch", "device_indoor_chime_switch", "video_quality_wdr_switch"].map(
            (identifier) => ({ identifier }),
          ),
        },
      ],
    })[model],
    paramIds: new Set([CAMERA_CMD.DEV_LED_SWITCH]),
    capabilities: new Set(["camera", "audio", "doorbell"]),
  };

  it("and none it does not send", () => {
    const { acts } = bind<Record<string, unknown>>("doorbell", dev);
    expect(
      Object.keys(acts)
        .filter((k) => k.startsWith("set"))
        .sort(),
    ).toEqual(setters);
    expect(bind<AudioActions>("audio", dev).acts.setRingtoneVolume !== undefined).toBe(ringtone);
  });
});
