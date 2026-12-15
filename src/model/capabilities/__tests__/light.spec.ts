import { LIGHT, LIGHT_CMD, LIGHT_MEMBERS, type LightActions } from "../light.js";
import { actionSpecOf } from "../access.js";
import { unobservableMembers, propertiesOf } from "../members.js";
import { buildCommand, detectCapabilities } from "../index.js";
import { bind } from "./bind.js";
import type { CommandContext } from "../types.js";
import { DeviceType } from "../../device-types.js";
import { parseThingsList } from "../thing-description.js";
import { commandReflection, type Command } from "../../../core/contracts.js";

/**
 * Resolve an intent the way a device does. A control's write lives on the control, so the barrel — not
 * the module's own `buildCommand` — is where the property path resolves; pinning the capability keeps
 * the answer this module's alone.
 */
const intent = (action: string, value: boolean | number | string, c: CommandContext): Command | undefined =>
  buildCommand(action, value, { ...c, capabilities: new Set(["light"]) });

// Default ctx = an int-string-switch device (e.g. T8442 IndoorOutdoor). jsonCtx = a JSON-switch
// family (deviceType 47 = FloodlightCam T8425).
// Default ctx = an int-string family (deviceType 46 = IndoorOutdoor T8442). jsonCtx = JSON family
// (47 = FloodlightCam T8425). unknownCtx = a spotlight model not in either wire-format table.
const ctx = (channel = 0): CommandContext => ({
  channel,
  codec: "camera",
  deviceType: 46,
  paramIds: new Set<number>(),
});
const jsonCtx = (channel = 0): CommandContext => ({
  channel,
  codec: "camera",
  deviceType: 47,
  paramIds: new Set<number>(),
});
const unknownCtx = (channel = 0): CommandContext => ({
  channel,
  codec: "camera",
  deviceType: 99999,
  paramIds: new Set<number>(),
});

describe("light capability module", () => {
  it("declares the capability + schema", () => {
    expect(LIGHT.capability).toBe("light");
    // `colorTemp` is absent: write-only, with no read measured. The master switch's own read evidence is
    // in the describe below.
    expect(LIGHT.properties.map((p) => p.name)).toEqual(["light", "brightness", "spotlightEnabled"]);
  });

  it("detects only from real SPOTLIGHT params (NOT 1045 status LED)", () => {
    // Exercise the detector rather than its internal evidence representation.
    expect(detectCapabilities({ params: { 1045: "1" } }, "camera")).not.toContain("light");
    for (const param of [1400, 1401, 1403, 6080, 6082, 1413]) {
      expect(detectCapabilities({ params: { [param]: "1" } }, "camera")).toContain("light");
    }
    expect(detectCapabilities({ name: "Floodlight Cam" }, "camera")).not.toContain("light");
  });

  it("detects from the product's description over its params when it has one", () => {
    const things = (...identifiers: string[]) =>
      parseThingsList({
        things_list: [
          { profile: { product_code: "T0000" }, properties: identifiers.map((identifier) => ({ identifier })) },
        ],
      }).T0000!;
    const params = { 1400: "0", 1401: "50", 1403: "1" };
    expect(detectCapabilities({ params, things: things("nightvision_type") }, "camera")).not.toContain("light");
    expect(detectCapabilities({ params: {}, things: things("spotlight_switch") }, "camera")).toContain("light");
    const named = { params, name: "Garage Spotlight", things: things("nightvision_type") };
    expect(detectCapabilities(named, "camera")).not.toContain("light");
  });

  describe("manual switch reports", () => {
    const on = Buffer.from("0100000000000000", "hex");
    const off = Buffer.alloc(8);
    const floodlight = DeviceType.FLOODLIGHT;
    const command = LIGHT_CMD.FLOODLIGHT_SWITCH;

    it.each([
      ["on", floodlight, command, on, { params: { 1400: "1" } }],
      ["off", floodlight, command, off, { params: { 1400: "0" } }],
      ["132-byte acknowledgement", floodlight, command, Buffer.alloc(132), null],
      ["other light-capable device", DeviceType.FLOODLIGHT_CAMERA_8425, command, on, null],
      ["other command", floodlight, LIGHT_CMD.SPOTLIGHT_BRIGHTNESS, on, null],
      ["truncated payload", floodlight, command, on.subarray(0, 4), null],
      ["invalid switch value", floodlight, command, Buffer.from("0200000000000000", "hex"), null],
      ["nonzero trailing word", floodlight, command, Buffer.from("0100000001000000", "hex"), null],
    ] as const)("%s", (_name, deviceType, commandId, data, expected) => {
      expect(
        LIGHT.decodeState!({
          source: "p2p-frame",
          stationSn: "T8420P0000000000",
          channel: 0,
          deviceType,
          commandId,
          data,
        }),
      ).toEqual(expected);
    });
  });

  describe("buildCommand — variant resolution", () => {
    it("on/off on a JSON-switch family (T8425) → set-json floodlight switch", () => {
      expect(intent("on", true, jsonCtx(3))).toEqual({
        kind: "set-json",
        param: LIGHT_CMD.FLOODLIGHT_SWITCH,
        data: { time: 0, type: 2, value: 1 },
        channel: 3,
      });
      expect((intent("off", false, jsonCtx()) as Extract<Command, { kind: "set-json" }>).data).toEqual({
        time: 0,
        type: 2,
        value: 0,
      });
    });

    it("on/off on an int-string family (T8442/default) → set-param pinned to int-string (1400)", () => {
      expect(intent("on", true, ctx(2))).toEqual({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.FLOODLIGHT_SWITCH,
        value: 1,
        channel: 2,
      });
      expect(intent("off", false, ctx())).toMatchObject({
        kind: "set-param",
        value: 0,
      });
    });

    it("on/off on a T8423 floodlight (deviceType 38) → set-param pinned to int-string (1400)", () => {
      expect(intent("on", true, { ...ctx(), deviceType: 38 })).toEqual({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.FLOODLIGHT_SWITCH,
        value: 1,
        channel: 0,
      });
    });

    it("on/off on an E330 Pro / T8600 (deviceType 24) → set-param pinned to int-string (1400)", () => {
      expect(intent("on", true, { ...ctx(2), deviceType: DeviceType.PROFESSIONAL_247 })).toEqual({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.FLOODLIGHT_SWITCH,
        value: 1,
        channel: 2,
      });
      expect(intent("off", false, { ...ctx(), deviceType: DeviceType.PROFESSIONAL_247 })).toMatchObject({
        kind: "set-param",
        value: 0,
      });
    });

    it("on/off on a Wall Light Cam S4 / T86C1 (deviceType 298) → set-json floodlight switch (1400)", () => {
      const t86c1 = { ...ctx(5), deviceType: DeviceType.WALL_LIGHT_CAM_T86C1 };
      expect(intent("on", true, t86c1)).toEqual({
        kind: "set-json",
        param: LIGHT_CMD.FLOODLIGHT_SWITCH,
        data: { time: 0, type: 2, value: 1 },
        channel: 5,
      });
      expect((intent("off", false, t86c1) as Extract<Command, { kind: "set-json" }>).data).toEqual({
        time: 0,
        type: 2,
        value: 0,
      });
    });

    it.each(["T8214", "T8217"])(
      "on/off on a HomeBase-attached %s doorbell → set-param pinned to int-string (1400)",
      (model) => {
        const e340 = { ...ctx(1), deviceType: undefined, model, homeBaseAttached: true };
        expect(intent("on", true, e340)).toEqual({
          kind: "set-param",
          stationAccount: true,
          param: LIGHT_CMD.FLOODLIGHT_SWITCH,
          value: 1,
          channel: 1,
        });
        expect(intent("off", false, e340)).toMatchObject({ value: 0 });
      },
    );

    it.each(["T8214", "T8217"])("leaves a standalone %s doorbell without a switch wire", (model) => {
      const standalone = { ...ctx(), deviceType: undefined, model, homeBaseAttached: false };
      expect(() => intent("on", true, standalone)).toThrow(/light: isOn write wire unverified/);
    });

    it("does not assign a spotlight switch wire to SoloCam E30", () => {
      expect(() => intent("on", true, { ...ctx(), deviceType: DeviceType.SOLO_CAMERA_E30 })).toThrow(
        /light: isOn write wire unverified/,
      );
    });

    it("spotlightEnabled on a T8423 (deviceType 38) → set-param 1403", () => {
      const t8423 = { ...ctx(), deviceType: 38 };
      expect(intent("spotlightEnabled", false, t8423)).toEqual({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.SPOTLIGHT_ENABLE,
        value: 0,
        channel: 0,
      });
    });

    it("brightness/colorTemp/enabled → set-param with the right param", () => {
      expect(intent("brightness", 50, ctx())).toEqual({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.SPOTLIGHT_BRIGHTNESS,
        value: 50,
        channel: 0,
      });
      expect(intent("colorTemp", 80, ctx())).toMatchObject({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.SPOTLIGHT_COLOR_TEMP,
        value: 80,
      });
      expect(intent("spotlightEnabled", true, ctx())).toMatchObject({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.SPOTLIGHT_ENABLE,
        value: 1,
      });
    });

    it("rejects a brightness outside 1..100 and a color-temp outside 0..100 rather than clamping", () => {
      expect(() => intent("brightness", 0, ctx())).toThrow(
        /brightness: 0 is not a valid value \(must be in 1\.\.100\)/,
      );
      expect(() => intent("brightness", 250, ctx())).toThrow(
        /brightness: 250 is not a valid value \(must be in 1\.\.100\)/,
      );
      expect(() => intent("colorTemp", -10, ctx())).toThrow(
        /colorTemp: -10 is not a valid value \(must be in 0\.\.100\)/,
      );
      expect(() => intent("colorTemp", 999, ctx())).toThrow(
        /colorTemp: 999 is not a valid value \(must be in 0\.\.100\)/,
      );
      expect(intent("brightness", 1, ctx())).toMatchObject({ value: 1 });
      expect(intent("colorTemp", 0, ctx())).toMatchObject({ value: 0 });
    });

    it("autoSpotlight is NOT a bare bool property or a buildCommand action (composite/write-only footgun)", () => {
      // A plain toggle would re-send hardcoded defaults and clobber the user's config, so it's ONLY the
      // explicit setAutoSpotlight(on, opts) setter — buildCommand/setProperty must not accept it.
      expect(LIGHT.properties.map((p) => p.name)).not.toContain("autoSpotlight");
      expect(intent("autoSpotlight", true, jsonCtx(3))).toBeUndefined();
    });

    it("returns undefined for an unknown action", () => {
      expect(intent("totally_unknown", 1, ctx())).toBeUndefined();
    });

    it("on/off on a model NOT in either wire-format table → throws unverified, naming the device (don't guess)", () => {
      expect(() => intent("on", true, unknownCtx())).toThrow(/light: isOn write wire unverified.*deviceType=99999/);
      expect(() => intent("light", false, unknownCtx())).toThrow(/light: isOn write wire unverified.*deviceType=99999/);
    });

    it("installs no switch on such a model and publishes its state read-only", () => {
      const unknown = { ...unknownCtx(), paramIds: new Set([LIGHT_CMD.FLOODLIGHT_SWITCH]) };
      const { acts } = bind<LightActions>("light", unknown);
      for (const name of ["on", "off", "set"]) expect(name in acts).toBe(false);
      expect(propertiesOf(LIGHT_MEMBERS, unknown).find((p) => p.name === "light")?.writable).toBe(false);
      expect(propertiesOf(LIGHT_MEMBERS, jsonCtx()).find((p) => p.name === "light")?.writable).toBe(true);
    });

    it("installs a described switch that reflects isOn on a model with a confirmed wire", () => {
      const json = { ...jsonCtx(), paramIds: new Set([LIGHT_CMD.FLOODLIGHT_SWITCH]) };
      const { acts } = bind<LightActions>("light", json);
      expect(actionSpecOf(acts.set)?.reflects).toBe("isOn");
    });
  });

  describe("actions → dispatch the resolved Command through the sink", () => {
    it.each([
      [DeviceType.FLOODLIGHT, "T8420"],
      [DeviceType.FLOODLIGHT, "T8420X"],
      [DeviceType.FLOODLIGHT, undefined],
      [DeviceType.FLOODLIGHT_CAMERA_8422, "T8422"],
      [DeviceType.FLOODLIGHT_CAMERA_8424, "T8424"],
    ])("uses the station-account scalar for type %s (model %s)", async (deviceType, model) => {
      const floodlight = {
        ...ctx(),
        model,
        deviceType,
        paramIds: new Set([LIGHT_CMD.FLOODLIGHT_SWITCH]),
      };
      const { acts, sent } = bind<LightActions>("light", floodlight);
      const on = {
        kind: "set-param",
        param: LIGHT_CMD.FLOODLIGHT_SWITCH,
        value: 1,
        channel: 0,
        stationAccount: true,
      };
      const off = { ...on, value: 0 };

      await acts.on!();
      await acts.off!();
      await acts.set!(true);
      await acts.set!(false);
      expect(sent).toEqual([on, off, on, off]);
      expect(intent("light", true, floodlight)).toEqual(on);
      expect(intent("light", false, floodlight)).toEqual(off);
    });

    it("on() dispatches the resolved switch command; the derived setBrightness → direct-binary", async () => {
      const { acts, sent } = bind<LightActions>("light", ctx(2)); // int-string family
      await acts.on!();
      await acts.setBrightness!(40);
      expect(sent[0]).toMatchObject({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.FLOODLIGHT_SWITCH,
        channel: 2,
      });
      expect(sent[1]).toMatchObject({
        kind: "set-param",
        stationAccount: true,
        param: LIGHT_CMD.SPOTLIGHT_BRIGHTNESS,
        value: 40,
      });
    });

    it.each([ctx(), jsonCtx()])("reflects successful on/off writes like set(boolean)", async (context) => {
      const { acts, sent } = bind<LightActions>("light", context);
      await acts.on!();
      await acts.off!();
      await acts.set!(true);
      await acts.set!(false);

      const on = { param: LIGHT_CMD.FLOODLIGHT_SWITCH, raw: "1" };
      const off = { param: LIGHT_CMD.FLOODLIGHT_SWITCH, raw: "0" };
      expect(sent.map(commandReflection)).toEqual([on, off, on, off]);
    });

    it("setAutoSpotlight(on) sends the 1422 composite; opts override the carried brightness/time/mode", async () => {
      const sent: Command[] = [];
      const acts = LIGHT.actions!({
        ctx: jsonCtx(3),
        sink: { dispatch: async (c) => void sent.push(c) },
        read: () => undefined,
      });
      await acts.setAutoSpotlight!(true); // no opts → captured defaults
      expect(sent[0]).toMatchObject({
        kind: "set-payload",
        cmd: LIGHT_CMD.MOTION_ACTIVATE_LIGHT, // 1422
        channel: 3,
        mValue3: 0,
        payload: { enable: 1, brightness: 50, time: 30, mode: 1 },
      });
      await acts.setAutoSpotlight!(false, { brightness: 80, time: 120 }); // caller preserves config
      expect((sent[1] as Extract<Command, { kind: "set-payload" }>).payload).toMatchObject({
        enable: 0,
        brightness: 80,
        time: 120,
      });
    });
  });
});

/**
 * The spotlight MASTER switch is reported, so it is a read as well as a write.
 *
 * The read is what earns it a schema entry, a getter, and an announcement when its value moves. Measured
 * on a T8170: the cloud device list carries param 1403 and its value tracks the vendor app's "spotlight"
 * setting in both directions, `1 -> 0` when the setting is switched off and `0 -> 1` when it is switched
 * back on. `pollChanges` only reports a param whose PREVIOUS value differed, so the id was already in the
 * snapshot rather than newly appearing. The SDK's own param dictionary agrees, naming 1403
 * `floodlightTotalSwitch` (`app:FLOODLIGHT_TOTAL_SWITCH`) and listing the T8170 among its models.
 *
 * Distinct from `isOn` (1400), which is the momentary lighting and is bound to whichever client is
 * streaming — the vendor app lights the lamp for a live view and drops it on quitting. The master switch
 * is the SETTING a user changes and expects to stay changed, which is why it is the one a host has to be
 * told about.
 */
describe("the spotlight master switch is a read, not write-only", () => {
  const reporting = (): CommandContext => ({
    channel: 0,
    codec: "camera",
    deviceType: 46,
    paramIds: new Set([LIGHT_CMD.SPOTLIGHT_ENABLE]),
  });

  it("publishes a property for it, so a device reporting it can be read and announced", () => {
    const spec = LIGHT.properties.find((p) => p.name === "spotlightEnabled");
    expect(spec).toMatchObject({ paramType: LIGHT_CMD.SPOTLIGHT_ENABLE, type: "bool", kind: "boolean" });
    expect(spec!.writable).toBe(true);
  });

  it("installs a getter on a device that reported it, reading the polarity measured live", () => {
    const { acts } = bind<LightActions>("light", reporting(), {
      read: (name) => (name === "spotlightEnabled" ? { value: true } : undefined),
    });
    expect(acts.spotlightEnabled).toBe(true);
  });

  it("keeps its setter under the name the key would not derive", () => {
    const { acts } = bind<LightActions>("light", reporting());
    expect(typeof acts.setEnabled).toBe("function");
  });

  /**
   * `unobservableMembers` is a STATEMENT to a caller — "this is accepted and never reported back" — so
   * leaving it there would publish the very claim the measurement disproves.
   */
  it("no longer claims the device never reports it back", () => {
    const { acts } = bind<LightActions>("light", reporting());
    expect(unobservableMembers(acts as object)).not.toContain("spotlightEnabled");
  });
});
