import {
  MOTION,
  MOTION_CMD,
  MOTION_MEMBERS,
  AiDetectType,
  IndoorDetectType,
  encodeAiDetectType,
  decodeAiDetectType,
  decodeRadarWdSwitch,
} from "../motion.js";
import type { MotionActions } from "../motion.js";

import type { CommandContext } from "../types.js";
import { commandReflection, type Command } from "../../../core/contracts.js";
import { buildActions, buildCommand, describeCapabilities } from "../index.js";
import { parseThingsList, resolveThing } from "../thing-description.js";
import { propertiesOf } from "../members.js";
import { Device } from "../../device.js";
import { resolveDevice } from "../../registry.js";

/**
 * Bind the way a device does: a member's setter is derived in the barrel, not returned by `actions()`.
 * `sent` collects what reached the wire.
 */
const bindMotion = (c: CommandContext, sent: Command[] = []): MotionActions =>
  buildActions(["motion"], {
    ctx: c,
    sink: { dispatch: async (cmd) => void sent.push(cmd) },
    read: () => undefined,
  }).motion as unknown as MotionActions;

/** Resolve an intent the way a device does, pinned to this capability. */
const intent = (action: string, value: boolean | number | string, c: CommandContext): Command | undefined =>
  buildCommand(action, value, { ...c, capabilities: new Set(["motion"]) });

const ctx = (paramIds: number[], channel = 3): CommandContext => ({
  channel,
  codec: "camera",
  paramIds: new Set(paramIds),
});

describe("motion capability module", () => {
  it("declares the capability + schema", () => {
    expect(MOTION.capability).toBe("motion");
    expect(MOTION.properties.map((p) => p.name)).toEqual([
      "motionDetection",
      "motionSensitivity",
      "aiDetectType",
      "motionDetectionType",
      "indoorDetectionTypes",
      "soloSensitivity",
      "indoorSensitivity",
      "pirSensitivityRaw",
      "sensorPirSensitivity",
      "testMode",
      "snoozeTime",
      "humanOnlyAtNight",
      "loiteringDetection",
    ]);
  });

  describe("motionDetectionType (1252), as the product's bundle writes it", () => {
    const description = (options: Record<string, string>, identifier = "detection_type_set") => ({
      profile: { product_code: "T8142" },
      properties: [
        {
          identifier,
          access_mode: "RW",
          data_type: {
            type: "enum",
            specs: { eunmList: Object.entries(options).map(([value, desc]) => ({ value, desc })) },
          },
        },
      ],
    });
    const TWO_WAY = description({ 5: "Human Only", 6: "All Motions" });
    const camera = (stationSn: string | undefined, params: Record<number, string>, thing = TWO_WAY) => {
      const sent: Command[] = [];
      const things = parseThingsList({ things_list: [thing] }).T8142!;
      const dev = Device.fromRecord("T8142P0000000000", { model: "T8142", params, parentSn: stationSn, things });
      const c: CommandContext = {
        ...ctx(Object.keys(params).map(Number), 1),
        model: "T8142",
        things: resolveThing(things, {}),
        stationSerial: stationSn,
        homeBaseAttached: stationSn !== undefined,
      };
      dev.bindActions(c, { dispatch: async (cmd) => void sent.push(cmd) });
      return { dev, sent, c };
    };
    const HB2 = "T8010P0000000000";

    it("reads humans only and all motions apart", () => {
      expect(camera(HB2, { 1252: "0" }).dev.getProperty("motionDetectionType")?.value).toBe(5);
      const { dev } = camera(HB2, { 1252: "2" });
      expect(dev.getProperty("motionDetectionType")?.value).toBe(6);
      dev.applyParams({ 1252: 0 });
      expect(dev.getProperty("motionDetectionType")?.value).toBe(5);
    });

    it("offers the app's two options and writes their wire values", () => {
      const { c } = camera(HB2, { 1252: "0" });
      const property = propertiesOf(MOTION_MEMBERS, c).find((p) => p.name === "motionDetectionType");
      expect(property?.enumValues).toEqual({ 5: "Human Only", 6: "All Motions" });
      expect(intent("motionDetectionType", 5, c)).toMatchObject({ cmd: 1252, value: 0, channel: 1 });
      expect(intent("motionDetectionType", 6, c)).toMatchObject({ cmd: 1252, value: 2, channel: 1 });
      expect(() => intent("motionDetectionType", 2, c)).toThrow(/must be one of 5\/6/);
    });

    it("is absent without a description, and on a product whose bundle writes another param", () => {
      const offered = (c: CommandContext) =>
        propertiesOf(MOTION_MEMBERS, c).some((p) => p.name === "motionDetectionType" && p.writable);
      const { c } = camera(HB2, { 1252: "0" });
      expect(offered(c)).toBe(true);
      expect(offered({ ...c, things: undefined })).toBe(false);
      const standalone = { stationSerial: undefined, homeBaseAttached: false };
      expect(offered({ ...c, ...standalone })).toBe(true);
      const other = { ...standalone, model: "T8124R", things: { ...c.things!, productCode: "T8124R" } };
      expect(intent("motionDetectionType", 6, { ...c, ...other }), "1298 there").toBeUndefined();
      expect(offered({ ...c, ...other })).toBe(false);
    });
  });

  describe("indoorDetectionTypes (6045), as the product's bundle writes it", () => {
    const HB3 = "T8030P0000000000";
    const PARENT_IS_AI = {
      condition_list: [
        {
          conditions: [
            { qualifier: "RE", type: "parent_sn", value: "^T8030.*$" },
            { prop_id: "ai_empower", qualifier: "=", type: "associated_field", value: "1" },
          ],
        },
      ],
    };
    const option = (o: string) => {
      const [value, associatedValue, desc] = o.split("=");
      return { value, associatedValue, desc };
    };
    const camera = (model: string, options: string[], params: Record<number, string>, parentSn?: string) => {
      const types = (identifier: string, list: string[], read_conditions = {}) => ({
        identifier,
        access_mode: "RW",
        read_conditions,
        data_type: { type: "tenum", specs: { eunmList: list.map(option) } },
      });
      const things = parseThingsList({
        things_list: [
          {
            profile: { product_code: model },
            properties: [
              types("detection_type_set", options),
              types("detection_type_set__v1", ["1=3=Human Detection", "3=8=Pet"], PARENT_IS_AI),
              { identifier: "ai_empower", data_type: { type: "int", specs: { defaultValue: "0" } } },
            ],
          },
        ],
      })[model]!;
      const dev = Device.fromRecord(`${model}P0000000000`, { model, params, parentSn, things });
      const facts = { serial: `${model}P0000000000`, stationSerial: parentSn, params };
      const c: CommandContext = {
        ...ctx(Object.keys(params).map(Number), 1),
        model,
        things: resolveThing(things, facts),
        stationSerial: parentSn,
        homeBaseAttached: parentSn !== undefined,
      };
      const sent: Command[] = [];
      dev.bindActions(c, { dispatch: async (cmd) => void sent.push(cmd) });
      return { dev, c, sent };
    };
    const SEPARATE = ["1=1=Human Detection", "3=2=Pet", "4=4=All Other Motions"];
    const EITHER = ["5=1=Human Only", "6=5=All Motions"];
    const NO_PET = ["1=1=Human Detection", "4=4=All Other Motions"];

    it("reads the reported bits and writes any combination of separate types", async () => {
      const { dev, c, sent } = camera("T8410", SEPARATE, { 6045: "5" });
      const acts = dev.motion!()!;
      expect(acts.indoorDetectionTypes).toBe(IndoorDetectType.human | IndoorDetectType.otherMotions);
      for (const type of [1, 2, 3, 4, 5, 6, 7])
        expect(intent("indoorDetectionTypes", type, c)).toMatchObject({
          kind: "set-json",
          param: 6045,
          data: { type },
          channel: 1,
        });
      await acts.setIndoorDetectionTypes!(3);
      expect(commandReflection(sent[0]!)).toEqual({ param: 6045, raw: "3" });
    });

    it("refuses none, and a type the product does not list", () => {
      const refused = (model: string, options: string[], value: number) =>
        expect(() => intent("indoorDetectionTypes", value, camera(model, options, { 6045: "1" }).c)).toThrow();
      for (const value of [0, 8, 9, 1.5]) refused("T8410", SEPARATE, value);
      for (const value of [2, 3, 7]) refused("T8414", NO_PET, value);
      for (const value of [2, 4, 7]) refused("T8422", EITHER, value);
      for (const value of [1, 5])
        expect(intent("indoorDetectionTypes", value, camera("T8422", EITHER, { 6045: "1" }).c)).toBeDefined();
    });

    it("leaves a camera on an AI HomeBase to aiDetectType, and is absent where the bundle writes another param", () => {
      const offered = (c: CommandContext) =>
        propertiesOf(MOTION_MEMBERS, c).some((p) => p.name === "indoorDetectionTypes");
      const params = { 6045: "5", 1298: "196611" };
      expect(offered(camera("T8410", SEPARATE, params, "T8010P0000000000").c)).toBe(true);
      expect(offered(camera("T8410", SEPARATE, { ...params, 1299: "0" }, HB3).c)).toBe(true);
      expect(offered(camera("T8410", SEPARATE, { ...params, 1299: "1" }, HB3).c)).toBe(false);
      expect(offered(camera("T8425", SEPARATE, params).c)).toBe(false);
      expect(offered({ ...camera("T8410", SEPARATE, params).c, things: undefined })).toBe(false);
    });
  });

  describe("detection sub-switches (1719 / 2706)", () => {
    // 1350 SET_PAYLOAD, mChannel = device channel (setPayload's 4-arg form), mValue3 0. The writes are
    // evidence-gated on the device reporting the param, so ctx must include the id.
    const H = (ch: number) => ctx([MOTION_CMD.HUMAN_ONLY_AT_NIGHT], ch);
    const L = (ch: number) => ctx([MOTION_CMD.LOITERING_DETECTION], ch);

    it("humanOnlyAtNight emits 1350 {only_ai} on the DEVICE channel with mValue3 0", () => {
      expect(intent("humanOnlyAtNight", true, H(3))).toEqual({
        kind: "set-payload",
        cmd: MOTION_CMD.HUMAN_ONLY_AT_NIGHT, // 1719
        payload: { only_ai: 1 },
        channel: 3,
        mValue3: 0,
      });
      expect(intent("humanOnlyAtNight", false, H(3))).toMatchObject({ payload: { only_ai: 0 } });
    });

    it("loiteringDetection emits 1350 {radar_wd_switch} on the DEVICE channel with mValue3 0", () => {
      expect(intent("loiteringDetection", true, L(2))).toEqual({
        kind: "set-payload",
        cmd: MOTION_CMD.LOITERING_DETECTION, // 2706
        payload: { radar_wd_switch: 1 },
        channel: 2,
        mValue3: 0,
      });
      expect(intent("loiteringDetection", false, L(2))).toMatchObject({
        payload: { radar_wd_switch: 0 },
      });
    });

    it("both writes are gated: no frame on a device that doesn't report the param", () => {
      expect(intent("humanOnlyAtNight", true, ctx([], 3))).toBeUndefined();
      expect(intent("loiteringDetection", true, ctx([], 3))).toBeUndefined();
    });

    it("the fluent setters dispatch the identical frames, so the two paths cannot drift", async () => {
      const sent: any[] = [];
      const acts = bindMotion(H(3), sent);
      await acts.setHumanOnlyAtNight!(true);
      const acts2 = bindMotion(L(3), sent);
      await acts2.setLoiteringDetection!(false);
      expect(sent).toEqual([intent("humanOnlyAtNight", true, H(3)), intent("loiteringDetection", false, L(3))]);
    });

    it("the fluent setters are ABSENT when the device lacks the param — not a method that always fails", () => {
      const acts = bindMotion(ctx([], 3));
      expect(acts.setHumanOnlyAtNight).toBeUndefined();
      expect(acts.setLoiteringDetection).toBeUndefined();
      expect(bindMotion(H(3)).setHumanOnlyAtNight).toBeTypeOf("function");
      expect(bindMotion(L(3)).setLoiteringDetection).toBeTypeOf("function");
    });

    it("loitering READ decodes the object form, not just a scalar (decodeRadarWdSwitch)", () => {
      expect(decodeRadarWdSwitch("1")).toBe(true);
      expect(decodeRadarWdSwitch("0")).toBe(false);
      // The app stores it as {radar_wd_switch,…} on some devices; a plain bool coercion of that string
      // would be truthy-nonempty and wrong. The decode reads the field.
      expect(decodeRadarWdSwitch('{"radar_wd_switch":1,"other":9}')).toBe(true);
      expect(decodeRadarWdSwitch('{"radar_wd_switch":0}')).toBe(false);
    });
  });

  describe("motionDetection buildCommand", () => {
    it("emits the direct-binary 1011 scalar (on=1/off=0) — the capture-verified watermark-class wire", () => {
      expect(intent("motionDetection", true, ctx([], 3))).toEqual({
        kind: "set-param",
        stationAccount: true,
        param: MOTION_CMD.CAMERA_PIR, // 1011
        value: 1,
        channel: 3,
      });
      expect(intent("motionDetection", false, ctx([], 3))).toMatchObject({
        value: 0,
      });
    });
    it("actions.setDetection dispatches the same direct-binary 1011 scalar", async () => {
      const sent: any[] = [];
      const acts = bindMotion(ctx([], 3), sent);
      await acts.setDetection(true);
      expect(sent[0]).toMatchObject({
        kind: "set-param",
        stationAccount: true,
        param: MOTION_CMD.CAMERA_PIR,
        value: 1,
      });
    });
  });

  describe("motionDetection on a device reporting 6040", () => {
    const t8410 = (extra: Partial<CommandContext> = {}): CommandContext => ({
      ...ctx([MOTION_CMD.INDOOR_MOTION_ENABLE], 0),
      model: "T8410",
      ...extra,
    });

    it("reads 6040 into motionDetection and follows it both ways", () => {
      const dev = Device.fromRecord("T8410P0000000000", { model: "T8410", params: { 6040: "0" } });
      expect(dev.properties.find((p) => p.name === "motionDetection")).toMatchObject({
        paramType: MOTION_CMD.INDOOR_MOTION_ENABLE,
        writable: true,
      });
      expect(dev.getProperty("motionDetection")?.value).toBe(false);
      dev.applyParams({ 6040: "1" });
      expect(dev.getProperty("motionDetection")?.value).toBe(true);
    });

    it("writes the 1700 control payload on 6040, on and off", () => {
      expect(intent("motionDetection", true, t8410())).toEqual({
        kind: "set-json",
        param: MOTION_CMD.INDOOR_MOTION_ENABLE,
        data: { status: 1 },
        channel: 0,
      });
      expect(intent("motionDetection", false, t8410())).toMatchObject({ data: { status: 0 } });
    });

    it("actions.setDetection dispatches the same 6040 payload", async () => {
      const sent: Command[] = [];
      await bindMotion(t8410(), sent).setDetection(true);
      expect(sent).toEqual([
        {
          kind: "set-json",
          param: MOTION_CMD.INDOOR_MOTION_ENABLE,
          data: { status: 1 },
          channel: 0,
        },
      ]);
    });

    it("reads 6040 on a HomeBase-attached T8410 that also reports 1011", () => {
      const dev = Device.fromRecord("T8410P0000000000", {
        model: "T8410",
        parentSn: "T8030P0000000000",
        params: { 1011: "1", 6040: "0" },
      });
      expect(dev.properties.find((p) => p.name === "motionDetection")?.paramType).toBe(MOTION_CMD.INDOOR_MOTION_ENABLE);
      expect(dev.getProperty("motionDetection")?.value).toBe(false);
    });

    it("writes the same 6040 payload on a HomeBase-attached T8410", () => {
      const attached = t8410({ homeBaseAttached: true, paramIds: new Set([1011, MOTION_CMD.INDOOR_MOTION_ENABLE]) });
      expect(intent("motionDetection", false, attached)).toMatchObject({
        kind: "set-json",
        param: MOTION_CMD.INDOOR_MOTION_ENABLE,
        data: { status: 0 },
      });
    });

    it("reads and writes 6040 on any standalone camera that reports it, not only a T8410", () => {
      const dev = Device.fromRecord("T8170P0000000000", { model: "T8170", params: { 6040: "1" } });
      expect(dev.properties.find((p) => p.name === "motionDetection")?.paramType).toBe(MOTION_CMD.INDOOR_MOTION_ENABLE);
      expect(dev.getProperty("motionDetection")?.value).toBe(true);
      expect(
        intent("motionDetection", false, { ...ctx([MOTION_CMD.INDOOR_MOTION_ENABLE], 0), model: "T8170" }),
      ).toMatchObject({
        kind: "set-json",
        param: MOTION_CMD.INDOOR_MOTION_ENABLE,
        data: { status: 0 },
      });
    });

    it("a camera reporting only 1011 keeps the 1011 direct-binary switch", () => {
      expect(intent("motionDetection", true, { ...ctx([1011], 3), model: "T8425" })).toMatchObject({
        kind: "set-param",
        stationAccount: true,
        param: MOTION_CMD.CAMERA_PIR,
      });
    });
  });

  describe("aiDetectType buildCommand", () => {
    it("emits the 1350 SET_PAYLOAD envelope on cmd 1298 (mChannel 0, mValue3 0, channel in payload)", () => {
      // Live-observed: 1298 is the detailed bitmask; the value passes through raw (here 0x3000f).
      const cmd = intent("aiDetectType", 0x3000f, ctx([MOTION_CMD.AI_DETECT_TYPE], 3));
      expect(cmd).toMatchObject({
        kind: "set-payload",
        cmd: MOTION_CMD.AI_DETECT_TYPE, // 1298 — mirrors the night-vision envelope
        payload: { ai_detect_type: 0x3000f, channel: 3 },
        channel: 0,
        mValue3: 0,
      });
    });

    it("leaves the written mask on 1298 once the device answered, where the getter reads it", () => {
      const cmd = intent("aiDetectType", 0x3000b, ctx([MOTION_CMD.AI_DETECT_TYPE], 3))!;
      expect(commandReflection(cmd)).toEqual({ param: MOTION_CMD.AI_DETECT_TYPE, raw: "196619" });

      const dev = Device.fromRecord("T8416P0000000000", {
        model: "T8416",
        deviceType: 104,
        params: { [MOTION_CMD.AI_DETECT_TYPE]: "196611" },
      });
      dev.bindActions({ ...ctx([MOTION_CMD.AI_DETECT_TYPE], 3), codec: "camera" }, { dispatch: async () => {} });
      expect(dev.motion?.()?.aiDetectType).toBe(0x30003);
      dev.applyParams({ [MOTION_CMD.AI_DETECT_TYPE]: commandReflection(cmd)!.raw });
      expect(dev.motion?.()?.aiDetectType).toBe(0x3000b);
    });

    it("throws on a non-integer / negative value (no bogus bitmask on the wire)", () => {
      const reported = ctx([MOTION_CMD.AI_DETECT_TYPE]);
      expect(() => intent("aiDetectType", -1, reported)).toThrow(/aiDetectType: -1 is not a valid value/);
      expect(() => intent("aiDetectType", "x", reported)).toThrow(/aiDetectType: "x" is not a valid value/);
    });

    it("is offered only on a device that reports 1298", () => {
      expect(
        intent("aiDetectType", 0x3000f, { ...ctx([MOTION_CMD.MOTION_SENSITIVITY], 0), model: "T84A1" }),
      ).toBeUndefined();
    });

    it("lists aiDetectType in dev.properties only once the device reports 1298", () => {
      const record = { model: "T84A1", deviceType: 10005, params: { [MOTION_CMD.MOTION_SENSITIVITY]: "3" } };
      const dev = Device.fromRecord("T84A1R", record);
      expect(dev.properties.map((p) => p.name)).not.toContain("aiDetectType");
      dev.reresolve({ ...record, params: { ...record.params, [MOTION_CMD.AI_DETECT_TYPE]: "196623" } });
      expect(dev.properties.find((p) => p.name === "aiDetectType")?.reported).toBe(true);
    });
  });

  describe("aiDetectType encode/decode (bits confirmed live vs the app)", () => {
    it("encodes named types → the live-observed fleet values (always incl. the enabled base)", () => {
      // T8170: all four on = 0x3000f.
      expect(encodeAiDetectType({ humanRecognition: true, humanDetection: true, vehicle: true, pet: true })).toBe(
        0x3000f,
      );
      // T8124: vehicle off = 0x3000b.
      expect(encodeAiDetectType({ humanRecognition: true, humanDetection: true, vehicle: false, pet: true })).toBe(
        0x3000b,
      );
      // Base only (no types) still carries the enabled flag.
      expect(encodeAiDetectType({})).toBe(AiDetectType.enabledBase);
    });

    it("all other motions is 0x8000: the app's All motions over Humans only takes 0x3000f to 0x3800f", () => {
      expect(
        encodeAiDetectType({
          humanRecognition: true,
          humanDetection: true,
          vehicle: true,
          pet: true,
          otherMotions: true,
        }),
      ).toBe(0x3800f);
      expect(decodeAiDetectType(0x3800f).otherMotions).toBe(true);
      expect(decodeAiDetectType(0x3000f).otherMotions).toBe(false);
    });

    it("decode is the inverse (ignores the base + any unmodelled high bits like one hub's 0x180)", () => {
      expect(decodeAiDetectType(0x3000f)).toEqual({
        humanRecognition: true,
        humanDetection: true,
        vehicle: true,
        pet: true,
        otherMotions: false,
      });
      expect(decodeAiDetectType(0x3000b)).toEqual({
        humanRecognition: true,
        humanDetection: true,
        vehicle: false,
        pet: true,
        otherMotions: false,
      });
      // A hub reporting 0x3018f: the extra 0x180 bits aren't in our model → still decodes the 4 known types.
      expect(decodeAiDetectType(0x3018f)).toMatchObject({ vehicle: true, pet: true });
    });

    it("round-trips: encode(decode(v)) preserves the four known bits", () => {
      const flags = decodeAiDetectType(0x3000b);
      expect(encodeAiDetectType(flags)).toBe(0x3000b);
    });
  });

  describe("snoozeTime buildCommand (wire captured live on T8170 T8170, 2026-07-23)", () => {
    it("a positive duration → set-json-raw cmd 1271, bare plaintext (no 1350/1700 envelope)", () => {
      const cmd = intent("snoozeTime", 3600, ctx([], 2)) as Extract<
        ReturnType<NonNullable<typeof MOTION.buildCommand>>,
        { kind: "set-json-raw" }
      >;
      expect(cmd).toMatchObject({
        kind: "set-json-raw",
        stationAccount: true,
        cmd: MOTION_CMD.SNOOZE_TIME, // 1271
        channel: 2,
        data: { account_id: "$userId", snooze_time: 3600, chime_onoff: 0, homebase_onoff: 0, motion_notify_onoff: 1 },
      });
      // startTime is "now" (the app sends the current time, not a fixed capture timestamp).
      expect(cmd!.data.startTime).toBeCloseTo(Math.floor(Date.now() / 1000), -1);
    });

    it("0 (or omitted) → the bare captured clear/cancel shape, no extra fields", () => {
      expect(intent("snoozeTime", 0, ctx([], 2))).toEqual({
        kind: "set-json-raw",
        stationAccount: true,
        cmd: MOTION_CMD.SNOOZE_TIME,
        channel: 2,
        data: { account_id: "$userId", snooze_time: 0 },
      });
    });

    it("throws on a negative / non-finite value", () => {
      expect(() => intent("snoozeTime", -1, ctx([]))).toThrow(/snoozeTime: -1 is not a valid value \(must be >= 0\)/);
      expect(() => intent("snoozeTime", NaN, ctx([]))).toThrow(/snoozeTime: .* is not a valid value \(must be >= 0\)/);
    });

    it("actions.setSnoozeTime dispatches the same intent", async () => {
      const sent: any[] = [];
      const acts = bindMotion(ctx([], 2), sent);
      await acts.setSnoozeTime(0);
      expect(sent).toEqual([
        {
          kind: "set-json-raw",
          stationAccount: true,
          cmd: 1271,
          channel: 2,
          data: { account_id: "$userId", snooze_time: 0 },
        },
      ]);
    });

    it(
      "actions.setSnoozeTime rejects a negative/non-finite value with a descriptive error — same " +
        "guard as buildCommand, not a silent 'clear' or a null on the wire",
      async () => {
        const sent: any[] = [];
        const acts = bindMotion(ctx([], 2), sent);
        await expect(acts.setSnoozeTime(-1)).rejects.toThrow(/snoozeTime.*must be >= 0/);
        await expect(acts.setSnoozeTime(NaN)).rejects.toThrow(/snoozeTime.*must be >= 0/);
        expect(sent).toEqual([]);
      },
    );
  });

  describe("detection", () => {
    it("proves motion via the PIR switch param 1011", () => {
      expect(MOTION.detection?.evidenceParams).toContain(1011);
    });
    it("detects from the reported PIR switch, never the owner's name", () => {
      const caps = (rec: object) =>
        resolveDevice({ category: "eufy_security", model: "T0000", deviceType: 2, ...rec }).capabilities;
      expect(caps({ params: { 1011: "1" } })).toContain("motion");
      expect(caps({ params: {}, name: "Glass Break Sensor" })).not.toContain("motion");
    });
  });
});

/** Where the product's thing description is held, it rather than the codec says which family a device is. */
describe("motion — the thing description over the codec", () => {
  const things = (properties: string[], actions: string[] = []) =>
    parseThingsList({
      things_list: [
        {
          profile: { product_code: "T0000" },
          properties: properties.map((identifier) => ({ identifier })),
          actions: actions.map((identifier) => ({ identifier })),
        },
      ],
    }).T0000!;

  it("claims and admits writes by the identifiers the description lists", async () => {
    const pet = (description?: ReturnType<typeof things>) =>
      describeCapabilities(
        buildActions(["motion"], {
          ctx: { ...ctx([1011]), things: description },
          sink: { dispatch: async () => undefined },
          read: () => undefined,
        }),
        {
          codec: "camera",
          capabilities: new Set(["motion"]),
          things: description,
        },
      )[0]!.events.includes("petDetection");
    expect(pet()).toBe(true);
    expect(pet(things(["detection_type_set"]))).toBe(true);
    expect(pet(things(["motion_detection_status"]))).toBe(false);

    const sensorDescribed = { ...ctx([]), things: things([], ["sensor_entry_test_mode"]) };
    await expect(bindMotion(sensorDescribed).setTestMode(true)).resolves.toBeUndefined();
    await expect(bindMotion(sensorDescribed).setDetection(true)).rejects.toThrow(/verified only on a camera/);
  });
});

/**
 * A standalone motion sensor is the capability by device type, but shares only ONE verified wire with
 * a camera's motion controls — and even that one under a different id.
 */

describe("motion — sensor test mode", () => {
  const ctx = (codec: string) =>
    ({ channel: 33, codec, paramIds: new Set<number>(), accountId: "0".repeat(40) }) as never;
  const bind = (codec: string) => {
    const sent: Command[] = [];
    return { actions: bindMotion(ctx(codec), sent), sent };
  };

  it("enters with the channel inside the payload, which is what the device requires", async () => {
    const { actions, sent } = bind("sensor");
    await actions.setTestMode(true);
    expect(sent[0]).toMatchObject({
      kind: "set-payload",
      cmd: MOTION_CMD.SENSOR_ENTER_TEST_MODE,
      payload: { channel: 33 },
    });
  });

  it("leaves through the direct-binary shape, not the payload one", async () => {
    const { actions, sent } = bind("sensor");
    await actions.setTestMode(false);
    expect(sent[0]).toMatchObject({
      kind: "set-param",
      stationAccount: true,
      param: MOTION_CMD.SENSOR_EXIT_TEST_MODE,
    });
  });

  /**
   * A REJECTION, not a synchronous throw: `requireFamily` throws while building the command, and
   * `bindMembers` converts that so every derived setter keeps one Promise contract — a caller chaining
   * `.catch()` would miss a sync throw entirely.
   */
  it("refuses both on a camera — the pair exists only on sensors", async () => {
    const { actions } = bind("camera");
    await expect(actions.setTestMode(true)).rejects.toThrow(/verified only on a sensor/);
    await expect(actions.setTestMode(false)).rejects.toThrow(/verified only on a sensor/);
  });
});

describe("motion — the sensor's work-mode report", () => {
  const frame = (json: unknown) =>
    ({ source: "p2p-frame" as const, stationSn: "T8000P0000000000", commandId: 1351, channel: 33, json }) as never;

  it("lands the reported mode under the id the property reads", () => {
    expect(MOTION.decodeState?.(frame({ cmd: MOTION_CMD.SENSOR_WORK_MODE, payload: { workmode: 1 } }))).toEqual({
      params: { [MOTION_CMD.SENSOR_WORK_MODE]: "1" },
    });
  });

  it("lands the off report too, rather than treating 0 as nothing said", () => {
    expect(MOTION.decodeState?.(frame({ cmd: MOTION_CMD.SENSOR_WORK_MODE, payload: { workmode: 0 } }))?.params).toEqual(
      { [MOTION_CMD.SENSOR_WORK_MODE]: "0" },
    );
  });

  it("ignores a frame carrying no mode, and any other command", () => {
    expect(MOTION.decodeState?.(frame({ cmd: MOTION_CMD.SENSOR_WORK_MODE, payload: {} }))).toBeNull();
    expect(MOTION.decodeState?.(frame({ cmd: 1829, payload: { params: [] } }))).toBeNull();
  });

  it("ignores a poll signal — this value only exists on the frame path", () => {
    const poll = { source: "poll" as const, deviceSn: "T8000P0000000000", paramType: 1612, to: "1", params: {} };
    expect(MOTION.decodeState?.(poll as never)).toBeNull();
  });
});

/**
 * The sensor's detection level. The wire counts DOWN as the sensor gets more sensitive, so the level
 * is named — a caller passing a number would reasonably pick the wrong end.
 */

/**
 * Detection sensitivity is a STEP, never a device value: five families use four command ids, three
 * frame shapes and two opposite numeric directions, so the same number means the opposite thing
 * depending on what it reaches. Step 1 is always the least sensitive.
 */

/**
 * Sensitivity is resolved from what a device REPORTS, never from its model — an SDK that needed a new
 * table row per device would be a catalogue. These drive the resolution with reported params and
 * values only; no test names a model.
 */
describe("motion — sensitivity scales resolved from reported state", () => {
  const bind = (params: number[], values: Record<string, string> = {}, codec = "camera") => {
    const sent: Record<string, unknown>[] = [];
    const a = MOTION.actions?.({
      ctx: { channel: 2, codec, paramIds: new Set(params), accountId: "0".repeat(40) } as never,
      sink: { dispatch: (c: unknown) => (sent.push(c as never), Promise.resolve()) } as never,
      read: ((n: string) => (values[n] === undefined ? undefined : { value: values[n] })) as never,
    });
    return { actions: a as never as MotionActions, sent };
  };

  it("recognises an inverted five-step scale by a value only it can hold", () => {
    const d = bind([1609], { sensorPirSensitivity: "37" }, "sensor");
    expect(d.actions.sensitivitySteps()).toBe(5);
    expect(d.actions.sensitivityStep()).toBe(3);
  });

  it("recognises an inverted seven-step scale the same way", () => {
    const d = bind([1210, 1276, 6041], { pirSensitivityRaw: "46" });
    expect(d.actions.sensitivitySteps()).toBe(7);
    expect(d.actions.sensitivityStep()).toBe(4);
  });

  it("does not mistake a device that merely mirrors that id for the scale that owns it (same three ids, value on no distinctive ladder)", () => {
    const d = bind([1210, 1276, 6041], { pirSensitivityRaw: "112", motionSensitivity: "3" });
    expect(d.actions.sensitivitySteps()).toBe(5);
    expect(d.actions.sensitivityStep()).toBe(3);
  });

  it("falls back to which id is present when no ladder is a fingerprint", () => {
    expect(bind([6070], { soloSensitivity: "7" }).actions.sensitivitySteps()).toBe(7);
    expect(bind([6041], { indoorSensitivity: "2" }).actions.sensitivityStep()).toBe(2);
  });

  it("drives a device it has never been told about, on the strength of what it reports", async () => {
    const unknown = bind([6041], { indoorSensitivity: "1" });
    expect(unknown.actions.sensitivitySteps()).toBe(5);
    await unknown.actions.setSensitivityStep(5);
    expect(unknown.sent[0]).toMatchObject({ kind: "set-json", param: 6041, data: { index: 5 } });
  });

  it("sends each scale its own id and shape, counting down where the ladder does", async () => {
    const sensor = bind([1609], { sensorPirSensitivity: "37" }, "sensor");
    await sensor.actions.setSensitivityStep(1);
    await sensor.actions.setSensitivityStep(5);
    expect(sensor.sent.map((c) => c.value)).toEqual([80, 8]);

    const solo = bind([6070], { soloSensitivity: "7" });
    await solo.actions.setSensitivityStep(7);
    expect(solo.sent[0]).toMatchObject({ kind: "set-payload", cmd: 1276, payload: { sensitivity: 7 } });
  });

  it("reports nothing, and refuses to write, for a device on no known scale", async () => {
    const d = bind([9999], { motionSensitivity: "1" });
    expect(d.actions.sensitivitySteps()).toBeUndefined();
    await expect(d.actions.setSensitivityStep(1)).rejects.toThrow(/no .*scale/i);
    expect(d.sent).toEqual([]);
  });

  it("rejects a step past the resolved scale's own range", async () => {
    const d = bind([1276], { motionSensitivity: "3" });
    await expect(d.actions.setSensitivityStep(6)).rejects.toThrow(/1\.\.5/);
    expect(d.sent).toEqual([]);
  });
});

/**
 * 6041 arrives as a scalar on some devices and as a base64 JSON per-sensor list on others. The list is
 * stored as reported and is not a misdeclared number. The payload below is synthetic.
 */
describe("motion — indoor sensitivity reported as a per-sensor list", () => {
  const spec = MOTION.properties.find((p) => p.name === "indoorSensitivity")!;
  const device = () => {
    const warn = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    const dev = new Device(
      "T8000P0000000000",
      { codec: "camera", capabilities: ["motion"], properties: [spec], name: "cam", source: "category" },
      logger,
    );
    return { dev, warn };
  };

  it("stores the list verbatim without warning", () => {
    const { dev, warn } = device();
    const list = Buffer.from(JSON.stringify({ list: [{ sensor_id: 0, sensitivity: 3 }] })).toString("base64");

    dev.applyParams({ 6041: list });

    expect(dev.getProperty("indoorSensitivity")?.value).toBe(list);
    expect(warn).not.toHaveBeenCalled();
  });

  it("still stores the scalar form as a number", () => {
    const { dev } = device();

    dev.applyParams({ 6041: "2" });

    expect(dev.getProperty("indoorSensitivity")?.value).toBe(2);
  });
});
