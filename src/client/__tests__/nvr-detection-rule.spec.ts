import { describe, expect, it, vi } from "vitest";
import type { Command } from "../../core/contracts.js";
import { DeviceType } from "../../model/device-types.js";
import { EufyMega } from "../eufy-mega.js";

/** Synthetic serials; no network. The cloud list is served from `cloud`, one 1298 value for the camera. */
const NVR = "T8N00P0000000000";
const AI_DETECT_TYPE = 1298;
const ALL = 0x3800f;
const NO_PERSON = 0x3800c;
const rule = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    ai_detect_type: ALL,
    ai_switch: 1,
    ai_use_global: 0,
    ai_notification: 0x80030003,
    channel: 2,
    ...extra,
  });

async function fixture(first: string, { model = "T8E00", station = NVR } = {}) {
  const camera = `${model}P0000000001`;
  const cloud = { value: first };
  const eufy = new EufyMega({
    email: "test@example.com",
    password: "synthetic",
    autoRealtime: false,
    pollMs: 0,
    storedSnapshotCache: false,
  });
  const internals = eufy as unknown as {
    mega: { post: unknown; getDeviceRelationList: unknown; getThingsList: unknown; getDeviceParamList: unknown };
    registry: {
      getDevices(readParams?: boolean): Promise<unknown>;
      pollChanges(): Promise<{ params: { paramType: number; to: string }[] }>;
      paramOf(sn: string, param: number): string | undefined;
    };
    applyRealtimeState(sn: string, params: Record<number, string>): void;
    routeCommand(sn: string, cmd: Command): Promise<boolean>;
  };
  const row = (sn: string, device_model: string, device_type: number, extra: object) => ({
    device_sn: sn,
    device_name: sn,
    device_model,
    device_type,
    category: "eufy_security",
    p2p_did: "SYNTH-000000-AAAAA",
    params: [],
    ...extra,
  });
  internals.mega.post = async (_service: string, path: string) =>
    path.endsWith("get_house_list")
      ? { house_infos: [] }
      : {
          devices: [
            row(station, station.slice(0, 5), DeviceType.NVR_S4_MAX, { station_sn: station }),
            row(camera, model, DeviceType.CAMERA, {
              station_sn: station,
              parent_sn: station,
              device_channel: 2,
              params: [{ param_type: AI_DETECT_TYPE, param_value: cloud.value }],
            }),
          ],
        };
  internals.mega.getDeviceRelationList = async () => ({});
  internals.mega.getThingsList = async () => ({});
  internals.mega.getDeviceParamList = async () => ({ params: [] });
  await internals.registry.getDevices(false);
  const route = vi.spyOn(internals, "routeCommand").mockResolvedValue(true);
  return {
    internals,
    cloud,
    route,
    camera,
    write: (mask: number) => eufy.setProperty(camera, "aiDetectType", mask),
    stored: () => JSON.parse(internals.registry.paramOf(camera, AI_DETECT_TYPE)!) as unknown,
    sent: () => route.mock.calls.map(([, cmd]) => cmd),
  };
}

const frame = (ai_detect_type: number, ai_notification = 0x30003) => ({
  kind: "set-payload",
  cmd: AI_DETECT_TYPE,
  channel: 2,
  mValue3: 0,
  payload: { ai_detect_type, ai_switch: 1, ai_use_global: 0, ai_notification, channel: 2 },
});
/** The frame as sent: the rule with the app's `transaction`, which is not kept. */
const sentFrame = (ai_detect_type: number) => {
  const { payload, ...rest } = frame(ai_detect_type);
  return { ...rest, payload: { ...payload, transaction: expect.stringMatching(/^\d+$/) as string } };
};

describe("aiDetectType on a PoE camera behind an NVR", () => {
  it.each(["T8E00", "T8P10"])("sends a %s its whole rule on its own channel", async (model) => {
    const f = await fixture(rule(), { model });
    await f.write(NO_PERSON);
    expect(f.sent()).toEqual([expect.objectContaining(sentFrame(NO_PERSON))]);
    expect(f.stored()).toEqual(frame(NO_PERSON).payload);
  });

  it("keeps the rest of the rule while the cloud lists the bare mask, so a second write starts from it", async () => {
    const f = await fixture(rule());
    await f.write(NO_PERSON);
    f.cloud.value = String(NO_PERSON);
    await f.internals.registry.pollChanges();
    expect(f.stored()).toEqual(frame(NO_PERSON).payload);
    await f.write(ALL);
    expect(f.sent()[1]).toMatchObject(sentFrame(ALL));
  });

  it("takes the mask from a bare report and the whole rule once the cloud lists it again", async () => {
    const f = await fixture(rule());
    f.internals.applyRealtimeState(f.camera, { [AI_DETECT_TYPE]: String(NO_PERSON) });
    expect(f.stored()).toMatchObject({ ai_detect_type: NO_PERSON, ai_notification: 0x80030003 });
    f.cloud.value = rule({ ai_notification: 4 });
    const { params } = await f.internals.registry.pollChanges();
    expect(params).toEqual([expect.objectContaining({ paramType: AI_DETECT_TYPE, to: f.cloud.value })]);
  });

  it("keeps the known rule when the device refuses the write", async () => {
    const f = await fixture(rule());
    f.route.mockResolvedValue(false);
    await f.write(NO_PERSON).catch(() => {});
    expect(f.stored()).toMatchObject({ ai_detect_type: ALL });
  });

  it.each([
    ["only the bare mask is known", String(ALL), ALL, /complete detection rule is not known/],
    ["a field is missing", rule({ ai_notification: undefined }), NO_PERSON, /complete detection rule is not known/],
    ["the rule is a list per sensor", JSON.stringify({ ai_switch: 1, list: [] }), ALL, /rule is not known/],
    ["the camera follows the shared rule", rule({ ai_use_global: 1 }), NO_PERSON, /shared detection rule/],
    ["the mask holds half a type", rule(), ALL & ~0x2, /is not a valid value/],
  ])("sends nothing when %s", async (_why, stored, mask, message) => {
    const f = await fixture(stored);
    await expect(f.write(mask)).rejects.toThrow(message);
    expect(f.route).not.toHaveBeenCalled();
  });

  it.each([
    ["another model on the NVR", { model: "T8425" }],
    ["the same camera on another station", { station: "T9000P0000000000" }],
  ])("writes the mask alone for %s", async (_why, where) => {
    const f = await fixture(String(ALL), where);
    await f.write(NO_PERSON);
    expect(f.sent()).toEqual([
      expect.objectContaining({ channel: 0, payload: { ai_detect_type: NO_PERSON, channel: 2 } }),
    ]);
  });
});
