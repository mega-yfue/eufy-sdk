import { bundled, frameCommand, qualityOf, thingRead, thingReadback, thingWrite, type BundleFrame } from "../bundle.js";
import { parseThingsList, type ThingDescription } from "../thing-description.js";
import { power } from "./bundle-fixture.js";
import type { CommandContext } from "../types.js";
import type { Command } from "../../../core/contracts.js";

const NOW = 1_700_000_000_000;
beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(NOW));
afterEach(() => vi.restoreAllMocks());

/** A description listing each identifier `RW`, a `bool` or an enum of the given UI values. */
const things = (props: Record<string, "bool" | readonly string[]>): ThingDescription =>
  parseThingsList({
    things_list: [
      {
        profile: { product_code: "T0000" },
        properties: Object.entries(props).map(([identifier, values]) => ({
          identifier,
          access_mode: "RW",
          data_type:
            values === "bool"
              ? { type: "bool", specs: { defaultValue: "1" } }
              : { type: "enum", specs: { defaultValue: values[0], eunmList: values.map((value) => ({ value })) } },
        })),
      },
    ],
  }).T0000!;

const ctx = (model: string, extra: Partial<CommandContext> = {}): CommandContext => ({
  channel: 3,
  codec: "camera",
  model,
  serial: `${model}P0000000000`,
  paramIds: new Set<number>(),
  capabilities: new Set(["camera"]),
  ...extra,
  ...(extra.things ? { things: { ...extra.things, productCode: model } } : {}),
});
const attached = { homeBaseAttached: true, stationSerial: "T8030P0000000000" };

describe("frameCommand", () => {
  it("T8217 device_motion_detection: each selection's bits over its cached param's others, nothing without ai_notification", () => {
    const sent = (value: object) =>
      thingWrite(
        "device_motion_detection",
        JSON.stringify(value),
        ctx("T8217", { paramValue: (p) => (p === 1298 ? "7" : undefined) }),
      ) as { cmd?: number; payload?: object } | undefined;
    expect(sent({ ai_detect_type: "5,4", ai_notification: "5" })).toMatchObject({
      cmd: 1298,
      payload: { ai_detect_type: 32775, push_detect_type: 3, ai_notification: 3 },
    });
    expect(sent({ ai_detect_type: "5,4" })).toBeUndefined();
  });
  it("fills $param tokens from the device's cached params: a JSON field, bits, the fallback, nothing without one", () => {
    const frame: BundleFrame = {
      cmd: 1350,
      body: "json1350",
      channel: "$channel",
      subCmd: 1710,
      mValue3: 0,
      payload: {
        notification_motion_onoff: "$param:1710.notification_motion_onoff",
        notification_ring_onoff: "$param:1710.notification_ring_onoff",
        notification_style: 2,
      },
    };
    const cached = JSON.stringify({ notification_motion_onoff: 1, notification_ring_onoff: 1, notification_style: 3 });
    const sent = (f: BundleFrame, params: Record<number, string>) =>
      (frameCommand(f, 2, ctx("T8425", { paramValue: (p) => params[p] })) as { payload?: object } | undefined)?.payload;
    expect(sent(frame, { 1710: cached })).toEqual({
      notification_motion_onoff: 1,
      notification_ring_onoff: 1,
      notification_style: 2,
    });
    expect(sent(frame, { 1710: Buffer.from(cached).toString("base64") })).toMatchObject({ notification_ring_onoff: 1 });
    expect(sent(frame, {})).toBeUndefined();
    const guarded: BundleFrame = { ...frame, subCmd: 1298, payload: { ai_use_global: "$param:1298.ai_use_global??1" } };
    expect(sent(guarded, {})).toEqual({ ai_use_global: 1 });
    const lock: BundleFrame = { ...frame, subCmd: 1919, payload: { mode: "$param:1919|4" } };
    expect(sent(lock, { 1919: "3" })).toEqual({ mode: 7 });
    expect(sent({ ...lock, payload: { mode: "$param:1919&~2" } }, { 1919: "3" })).toEqual({ mode: 1 });
    expect(sent(lock, {})).toBeUndefined();
  });
  it("sends a json1350 frame in the 1350 envelope, mValue3 and the channel from the frame, the tokens filled", () => {
    const frame: BundleFrame = {
      cmd: 1350,
      body: "json1350",
      channel: "$channel",
      payload: { night_sion: 2, channel: "$channel", transaction: "$now" },
      subCmd: 1277,
      mValue3: 0,
    };
    expect(frameCommand(frame, "103", ctx("T8162"))).toEqual({
      kind: "set-payload",
      cmd: 1277,
      payload: { night_sion: 2, channel: 3, transaction: String(NOW) },
      channel: 3,
      mValue3: 0,
    });
  });
  it("carries a json1350 frame's notify, the one that confirms its 0 answer", () => {
    const frame: BundleFrame = {
      cmd: 1350,
      body: "json1350",
      channel: "$channel",
      payload: { transaction: "$now" },
      subCmd: 9502,
      mValue3: 0,
      notify: { cmd: 1351, subCmd: 9502 },
    };
    expect(frameCommand(frame, "1", ctx("T8162"))).toMatchObject({ cmd: 9502, notify: { cmd: 1351, subCmd: 9502 } });
  });
  it("sends a json1700 frame in the 1700 wrapper, and the frame after it as next", () => {
    const frame: BundleFrame = {
      cmd: 1700,
      body: "json1700",
      channel: "$channel",
      payload: { value: 1, transaction: "$now" },
      subCmd: 6014,
      next: [
        {
          cmd: 1045,
          body: "groupA",
          channel: "$channel",
          payload: { ledStatus: 1 },
          valueKey: "ledStatus",
          coerce: "int",
        },
      ],
    };
    expect(frameCommand(frame, true, ctx("T8124"))).toEqual({
      kind: "set-json",
      param: 6014,
      data: { value: 1, transaction: String(NOW) },
      channel: 3,
      next: { kind: "set-param", param: 1045, value: 1, channel: 3 },
    });
  });
  it("sends group A as an auto scalar, coercing a boolean switch as the app does", () => {
    const frame: BundleFrame = {
      cmd: 1035,
      body: "groupA",
      channel: "$channel",
      payload: { switch: "$value" },
      valueKey: "switch",
      coerce: "bool1",
    };
    expect(frameCommand(frame, true, ctx("T8410"))).toEqual({
      kind: "set-param",
      param: 1035,
      value: 1,
      channel: 3,
    });
    expect(frameCommand({ ...frame, payload: { switch: 2 } }, 2, ctx("T8410"))).toMatchObject({ value: 0 });
  });
  it("sends a pair as the level-1 int pair and group B as a station scalar on channel 255", () => {
    const pair: BundleFrame = {
      cmd: 1013,
      body: "pair",
      channel: "$channel",
      payload: { value: 1, channel: "$channel" },
      valueKey: "value",
      coerce: "int",
    };
    expect(frameCommand(pair, "102", ctx("T8111"))).toEqual({
      kind: "set-param",
      param: 1013,
      value: 1,
      form: "int-pair",
      channel: 3,
    });
    const b: BundleFrame = {
      cmd: 1235,
      body: "groupB",
      channel: 255,
      payload: { volume: "$value" },
      valueKey: "volume",
      coerce: "int",
    };
    expect(frameCommand(b, 7, ctx("T8010", { codec: "station" }))).toEqual({
      kind: "p2p-station-scalar",
      cmd: 1235,
      value: 7,
      channel: 255,
    });
  });
  it("fills $now as epoch milliseconds and $nowS as epoch seconds", () => {
    const frame: BundleFrame = {
      cmd: 1700,
      subCmd: 6014,
      body: "json1700",
      channel: "$channel",
      payload: { ms: "$now", s: "$nowS" },
    };
    expect(frameCommand(frame, 1, ctx("T8124"))).toMatchObject({ data: { ms: String(NOW), s: NOW / 1000 } });
  });
  it("sends a bare JSON body with the value as its object, the serial and a station's 255 channel filled", () => {
    const raw: BundleFrame = { cmd: 1254, body: "json", channel: 255, payload: "$value" };
    expect(frameCommand(raw, { schedules: [] }, ctx("T8010"))).toEqual({
      kind: "set-json-raw",
      cmd: 1254,
      data: { schedules: [] },
      channel: 255,
    });
    const sn: BundleFrame = {
      cmd: 1350,
      body: "json1350",
      channel: "$channel",
      payload: { deviceSn: "$sn", enable: 1, transaction: "$now" },
      subCmd: 6450,
      mValue3: 0,
    };
    expect(frameCommand(sn, true, ctx("T8030", { codec: "station" }))).toMatchObject({
      channel: 255,
      payload: { deviceSn: "T8030P0000000000" },
    });
  });
  it("pins an ecb-sealed JSON frame to level 1, as the app seals 1060 and 1350/1001", () => {
    const envelope: BundleFrame = {
      cmd: 1350,
      subCmd: 1001,
      mValue3: 0,
      body: "json1350",
      channel: "$channel",
      payload: {},
      seal: "ecb",
    };
    expect(frameCommand(envelope, 1, ctx("T8114"))).toMatchObject({
      kind: "set-payload",
      cmd: 1001,
    });
    const raw: BundleFrame = { cmd: 1060, body: "json", channel: 255, payload: { a: 1 }, seal: "ecb" };
    expect(frameCommand(raw, 1, ctx("T8114"))).toMatchObject({ kind: "set-json-raw", cmd: 1060 });
  });
  it("carries a 1350 frame's list payload, unzipped keys and header counter, and a 1700 frame's param_data", () => {
    const envelope: BundleFrame = { cmd: 1350, subCmd: 1961, mValue3: 0, body: "json1350", channel: "$channel" };
    expect(frameCommand({ ...envelope, payload: { version: "3" }, unzipParams: true }, 1, ctx("T8114"))).toMatchObject({
      cmd: 1961,
      payload: { version: "3" },
      unzip: true,
    });
    expect(frameCommand({ ...envelope, subCmd: 1308, payload: [{ a: "$value" }] }, 7, ctx("T8114"))).toMatchObject({
      cmd: 1308,
      payload: [{ a: 7 }],
    });
    expect(
      frameCommand({ ...envelope, subCmd: 1025, mValue3: 1025, payload: {}, counter: "bump" }, 1, ctx("T8114")),
    ).toMatchObject({ cmd: 1025, mValue3: 1025, counter: "bump" });
    const control: BundleFrame = { cmd: 1700, subCmd: 6001, body: "json1700", channel: "$channel", payload: 3 };
    expect(frameCommand(control, 1, ctx("T8114"))).toMatchObject({ kind: "set-json", param: 6001, data: 3 });
  });
  it("refuses another session than the device's own, a 1003 raw-params frame and a 1700 live start", () => {
    const envelope: BundleFrame = {
      cmd: 1350,
      subCmd: 6250,
      mValue3: 0,
      body: "json1350",
      channel: "$channel",
      payload: {},
    };
    expect(frameCommand({ ...envelope, session: { targetSn: "$sn" } }, 1, ctx("T8114")), "own").toBeDefined();
    expect(frameCommand({ ...envelope, session: { targetSn: "$sn" } }, 1, ctx("T8114", attached))).toBeUndefined();
    expect(frameCommand({ ...envelope, session: { p2pDid: "x" } }, 1, ctx("T8114"))).toBeUndefined();
    expect(frameCommand({ ...envelope, payload: { cmd: 1003 } }, 1, ctx("T8114"))).toBeUndefined();
    const live: BundleFrame = {
      cmd: 1700,
      subCmd: 1000,
      body: "json1700",
      channel: "$channel",
      payload: { extValue: 1 },
    };
    expect(frameCommand(live, 1, ctx("T8114"))).toBeUndefined();
    expect(frameCommand({ ...envelope, counter: "other" }, 1, ctx("T8114"))).toBeUndefined();
  });
  it("sends a native body: the string layout as p2p-string, the int-pair layout as a bare p2p-int-string", () => {
    const name: BundleFrame = {
      cmd: 1217,
      body: "native",
      layout: 0x2d9cb4,
      channel: 255,
      payload: { deviceName: "$value" },
      valueKey: "deviceName",
      coerce: "string",
    };
    expect(frameCommand(name, "Garden", ctx("T8114"))).toEqual({
      kind: "p2p-string",
      cmd: 1217,
      value: "Garden",
      channel: 3,
    });
    expect(frameCommand(name, "Garden", ctx("T8010", { codec: "station" }))).toMatchObject({ channel: 255 });
    expect(frameCommand(name, "x".repeat(128), ctx("T8114")), "longer than the app sends").toBeUndefined();
    const alarm: BundleFrame = {
      cmd: 1201,
      body: "native",
      layout: "0x2da458",
      channel: 255,
      payload: { type: 2, time_out: 30, channel: "$channel" },
      valueKey: "type",
      subKey: "time_out",
      coerce: "int",
    };
    expect(frameCommand(alarm, 1, ctx("T8010"))).toEqual({
      kind: "p2p-int-string",
      cmd: 1201,
      value: 30,
      valueSub: 2,
      channel: 255,
      form: "int-pair",
    });
    expect(frameCommand({ ...alarm, layout: 0x2d9999 }, 1, ctx("T8010")), "another layout").toBeUndefined();
  });
  it("refuses a frame no builder carries: another transport, a pinned seal, an unknown body, a scalar with no integer, a bad next", () => {
    const a: BundleFrame = {
      cmd: 1035,
      body: "groupA",
      channel: "$channel",
      payload: { switch: 1 },
      valueKey: "switch",
    };
    expect(frameCommand({ ...a, seal: "ecb" }, 1, ctx("T8114")), "an ecb scalar").toBeUndefined();
    expect(frameCommand({ ...a, seal: "gcm" }, 1, ctx("T8114"))).toBeUndefined();
    expect(frameCommand({ ...a, transport: "dp" }, 1, ctx("T8114"))).toBeUndefined();
    expect(frameCommand({ ...a, transport: "p2p" }, 1, ctx("T8114"))).toMatchObject({ param: 1035 });
    expect(frameCommand({ ...a, body: "other" }, 1, ctx("T8114"))).toBeUndefined();
    expect(frameCommand({ ...a, payload: { switch: "x" } }, 1, ctx("T8114"))).toBeUndefined();
    expect(frameCommand({ ...a, next: [{ ...a, seal: "ecb" }] }, 1, ctx("T8114"))).toBeUndefined();
  });
});

describe("frameCommand on the other transports", () => {
  it("sends a dp frame as a data-point write, a hex value as base64", () => {
    expect(frameCommand({ transport: "dp", dp: 152, value: "$value" }, true, ctx("T2351"))).toEqual({
      kind: "aiot-dp",
      dp: 152,
      value: true,
    });
    expect(frameCommand({ transport: "dp", dp: 154, value: "0a02", encoding: "hex" }, 1, ctx("T2351"))).toEqual({
      kind: "aiot-dp",
      dp: 154,
      value: "CgI=",
    });
  });
  it("sets a templated data point's fields per write: the clock, and a key of the written value", () => {
    const json = { mode: 1, timestamp: 0 };
    const hex = Buffer.from(JSON.stringify(json)).toString("hex");
    expect(
      frameCommand(
        { transport: "dp", dp: 124, value: hex, encoding: "hex-json", template: { timestamp: "$now", id: "$sn" } },
        1,
        ctx("T2261A"),
      ),
    ).toEqual({
      kind: "aiot-dp",
      dp: 124,
      value: Buffer.from(JSON.stringify({ mode: 1, timestamp: NOW, id: "T2261AP0000000000" })).toString("base64"),
    });
    expect(
      frameCommand(
        { transport: "dp", dp: 152, value: { seq: 0, t: 0 }, template: { seq: "$input.seq", t: "$nowS" } },
        '{"seq":7}',
        ctx("T2351"),
      ),
    ).toEqual({ kind: "aiot-dp", dp: 152, value: JSON.stringify({ seq: 7, t: NOW / 1000 }) });
    expect(
      frameCommand(
        { transport: "dp", dp: 103, value: 1, template: { "": "$input.ifFindMe" } },
        '{"ifFindMe":0}',
        ctx("T2261A"),
      ),
      "the whole value",
    ).toEqual({ kind: "aiot-dp", dp: 103, value: 0 });
  });
  it("sends an http frame as a cloud call, after the session frame where it follows one", () => {
    const rename = { transport: "http", method: "POST", path: "/v1/app/device/rename", body: { device_sn: "$sn" } };
    const frame: BundleFrame = {
      cmd: 1217,
      body: "groupB",
      channel: 255,
      payload: { value: 0 },
      valueKey: "value",
      after: rename,
    };
    expect(frameCommand(frame, "x", ctx("T8114"))).toEqual({
      kind: "p2p-station-scalar",
      cmd: 1217,
      value: 0,
      channel: 255,
      next: {
        kind: "cloud-request",
        method: "POST",
        domain: "eufy_security",
        path: "/v1/app/device/rename",
        body: { device_sn: "T8114P0000000000" },
      },
    });
  });
  it("sends an mqtt ble frame as the bundle's TLV fields after A1 and A2, with its ff09 header", () => {
    const frame: BundleFrame = {
      transport: "mqtt",
      type: "ble",
      mqttCmdCode: 9,
      cmdCode: 0x23,
      subVersion: 3,
      functionType: 2,
      needEncrypt: true,
      payload: "A104{nowS:u32le}A228{userId}A301{value:u8}A4022c01",
    };
    expect(frameCommand(frame, 1, ctx("T8531"))).toEqual({
      kind: "mqtt-dp",
      mqttCmdCode: 9,
      cmdCode: 0x23,
      fields: [
        { tag: 0xa3, value: Buffer.from([1]) },
        { tag: 0xa4, value: Buffer.from([0x2c, 0x01]) },
      ],
      subVersion: 3,
      functionType: 2,
      encrypt: true,
    });
    expect(
      frameCommand({ ...frame, payload: "A502{shortUserId}" }, 1, ctx("T8531")),
      "a user id past A2",
    ).toBeUndefined();
    expect(frameCommand({ ...frame, payload: "A30201" }, 1, ctx("T8531")), "short of its length").toBeUndefined();
    expect(frameCommand({ ...frame, type: "json" }, 1, ctx("T8531")), "json").toBeUndefined();
  });
  it("follows a P2P rename with the app's own update_device_info call", () => {
    const name: BundleFrame = {
      cmd: 1217,
      body: "native",
      layout: 0x2d9cb4,
      channel: 255,
      payload: { deviceName: "$value" },
      valueKey: "deviceName",
      after: { transport: "http", path: "app/devicemanage/update_device_info" },
    };
    expect(frameCommand(name, "Garden", ctx("T8114", { stationSerial: "T8010P0000000000" }))).toMatchObject({
      kind: "p2p-string",
      next: {
        kind: "cloud-request",
        method: "POST",
        domain: "DeviceManage",
        path: "/app/devicemanage/update_device_info",
        headers: { "app-tab": "eufy_security" },
        body: {
          device_sn: "T8114P0000000000",
          parent_sn: "T8010P0000000000",
          station_sn: "T8010P0000000000",
          device_name: "Garden",
          category: "eufy_security",
          is_integrated: false,
        },
      },
    });
    expect(frameCommand(name, "Hub", ctx("T8114"))).toMatchObject({ next: { body: { is_integrated: true } } });
  });
  it("carries a cloud call's method, domain, query and headers", () => {
    const frame: BundleFrame = {
      transport: "http",
      method: "get",
      domain: "DeviceManage",
      path: "/v1/x",
      query: { sn: "$sn" },
      headers: { a: "b" },
    };
    expect(frameCommand(frame, 1, ctx("T8114"))).toEqual({
      kind: "cloud-request",
      method: "GET",
      domain: "DeviceManage",
      path: "/v1/x",
      query: { sn: "T8114P0000000000" },
      headers: { a: "b" },
    });
  });
  it("refuses an mqtt, ble or unknown transport, a templated data point and a cloud write it cannot sign", () => {
    for (const transport of ["mqtt", "ble", "other"])
      expect(frameCommand({ transport, cmd: 1, payload: {} }, 1, ctx("T8114")), transport).toBeUndefined();
    expect(
      frameCommand(
        { transport: "dp", dp: 1, value: "0a02", encoding: "hex", template: { seq: "$now" } },
        1,
        ctx("T2351"),
      ),
      "a path the protobuf lacks",
    ).toBeUndefined();
    expect(
      frameCommand({ transport: "dp", dp: 1, value: {}, template: { seq: "$input.seq" } }, "{}", ctx("T2351")),
      "no seq given",
    ).toBeUndefined();
    expect(
      frameCommand({ transport: "http", path: "/v1/x", method: "patch" }, 1, ctx("T8114")),
      "patch",
    ).toBeUndefined();
    expect(
      frameCommand({ transport: "http", path: "/v1/x", body: "x" }, 1, ctx("T8114")),
      "a body not JSON",
    ).toBeUndefined();
  });
});

/** The bundle module (and the barrel, the device) over a synthetic `wires` table instead of the shipped data. */
async function over(wires: object) {
  vi.resetModules();
  vi.doMock("../bundle-wires.generated.json", () => ({ default: { wires } }));
  const modules = {
    bundle: await import("../bundle.js"),
    index: await import("../index.js"),
    device: await import("../../device.js"),
  };
  vi.doUnmock("../bundle-wires.generated.json");
  return modules;
}

/** Power as `bundle-fixture` writes it on T0001, 2001 read after 1035; T0002 reads it but writes nothing. */
const POWER = { camera_on_off: { T0001: power("1035>2001"), T0002: { read: { standalone: { order: "1035" } } } } };

describe("bundled", () => {
  const described = things({ camera_on_off: "bool" });

  it("reads each param with the polarity its map gives it, on the topology that reads it", async () => {
    const { bundle } = await over(POWER);
    const onOff = bundle.bundled(["camera_on_off"], 1035);
    const standalone = ctx("T0001", { things: described, paramIds: new Set([2001]) });
    expect(onOff.invertFor(standalone), "1035 maps 0 to on").toBe(true);
    const alias = onOff.readAliases.find((a) => a.paramType === 2001)!;
    expect([alias.invert, alias.available(standalone)]).toEqual([false, true]);
    expect(alias.available(ctx("T0001", { things: described, ...attached })), "not read on a HomeBase").toBe(false);
    expect(
      onOff.readAliases.find((a) => a.paramType === 6250)!.available(ctx("T0001", { things: described, ...attached })),
    ).toBe(true);
  });
  it("takes the topology the bundles' getConnectType gives, and nothing on one the data lacks", async () => {
    const { bundle } = await over(POWER);
    const onOff = bundle.bundled(["camera_on_off"], 1035);
    const behind = (stationSerial: string, outdoor?: string) =>
      onOff.write(
        true,
        ctx("T0001", { things: described, stationSerial, paramValue: (p) => (p === 6271 ? outdoor : undefined) }),
      );
    expect(behind("T8010P0000000000")).toMatchObject({ cmd: 6250 });
    expect(behind("T8010P0000000000", "1"), "outdoor mode").toMatchObject({ param: 1035 });
    expect(behind("T8040P0000000000"), "HomeBase 4").toBeUndefined();
    expect(behind("T8030P0100000000"), "HomeBase 3E").toBeUndefined();
  });
  it("writes the frame of the topology the device is on", async () => {
    const { bundle } = await over(POWER);
    const onOff = bundle.bundled(["camera_on_off"], 1035);
    expect(onOff.write(true, ctx("T0001", { things: described }))).toMatchObject({ param: 1035, value: 0 });
    expect(onOff.write(true, ctx("T0001", { things: described, ...attached }))).toMatchObject({
      cmd: 6250,
      payload: { switch: 0 },
    });
  });
  it("is absent without a description, and where the bundle writes nothing", async () => {
    const { bundle } = await over(POWER);
    const onOff = bundle.bundled(["camera_on_off"], 1035);
    expect(onOff.available(ctx("T0001"))).toBe(false);
    expect(onOff.available(ctx("T0002", { things: described }))).toBe(false);
    expect(onOff.available(ctx("T0001", { things: described }))).toBe(true);
  });
  it("is absent where every frame the bundle sends is one the SDK cannot send", async () => {
    const ble = { transport: "ble" };
    const { bundle } = await over({ led_on_off: { T0001: { write: { standalone: { "0": ble, "1": ble } } } } });
    expect(
      bundle.bundled(["led_on_off"], 1045).available(ctx("T0001", { things: things({ led_on_off: "bool" }) })),
    ).toBe(false);
  });
  it("sends a type json MQTT frame as the app's sendRequestWithJson: its cmd and the JSON its payload holds", async () => {
    const json = (on: number) => ({
      transport: "mqtt",
      type: "json",
      mqttCmdCode: 9,
      cmd: 1235,
      payload: `{"on":${on}}`,
      needAck: false,
    });
    const { bundle } = await over({ led_on_off: { T0001: { write: { standalone: { "0": json(0), "1": json(1) } } } } });
    const c = ctx("T0001", { things: things({ led_on_off: "bool" }) });
    expect(bundle.bundled(["led_on_off"], 1045).available(c)).toBe(true);
    expect(bundle.thingWrite("led_on_off", "1", c)).toMatchObject({
      kind: "mqtt-json",
      mqttCmdCode: 9,
      cmd: 1235,
      payload: { on: 1 },
      needAck: false,
    });
  });
  it("offers the app's values and writes only those with a frame; a raw reads as the app's value", async () => {
    const frame = (night_sion: number) => ({
      cmd: 1350,
      subCmd: 1277,
      mValue3: 0,
      body: "json1350",
      channel: "$channel",
      payload: { night_sion },
    });
    const { bundle } = await over({
      nightvision_type_new: {
        T0001: {
          write: { standalone: { "100": frame(0), "102": frame(1), "103": frame(2) } },
          read: { standalone: { order: "1277", map: { 1277: { "0": "100", "1": "102", "2": "103" } } } },
        },
      },
    });
    const nv = bundle.bundled(["nightvision_type_new"], 1277, true);
    const c = ctx("T0001", { things: things({ nightvision_type_new: ["100", "101", "102", "103"] }) });
    expect(nv.enumValuesFor(c), "values the description leaves unnamed are not offered").toBeUndefined();
    expect(nv.writeDomainFor(c)).toEqual([100, 102, 103]);
    expect(nv.write(101, c), "listed, no frame").toBeUndefined();
    expect(nv.write(103, c)).toMatchObject({ cmd: 1277, payload: { night_sion: 2 } });
    expect(nv.coerceFor(c)!("2", 1277)).toBe(103);
  });
  it.each(["T81A0", "T84A1"])("%s: the night-vision switch's on is the infrared mode its list leaves out", (model) => {
    const nv = bundled(["nightvision_type_new", "nightvision_type"], 1277, true);
    const listed = { nightvision_type_new: ["100", "103"] } as const;
    const c = ctx(model, { ...attached, things: things({ ...listed, nightvision_type: "bool" }) });
    expect(nv.writeDomainFor(c)).toEqual([100, 102, 103]);
    expect(nv.enumValuesFor(c)).toEqual({ 102: "night_vision_infrared" });
    expect([0, 1, 2].map((raw) => nv.coerceFor(c)!(String(raw), 1277))).toEqual([100, 102, 103]);
    const sent = (value: number) => (nv.write(value, c) as { payload?: object } | undefined)?.payload;
    expect([100, 102, 103].map(sent)).toMatchObject([{ night_sion: 0 }, { night_sion: 1 }, { night_sion: 2 }]);
    expect(nv.writeDomainFor(ctx(model, { ...attached, things: things(listed) })), "no switch").toEqual([100, 103]);
    const standalone = ctx(model, { things: things({ ...listed, nightvision_type: "bool" }) });
    expect(nv.write(102, standalone)).toMatchObject({ kind: "set-json", param: 1277, data: 1 });
  });
  it("offers a bool property's 0/1 as Off/On", async () => {
    const frame = (osd: number) => ({
      cmd: 1214,
      body: "groupA",
      channel: "$channel",
      payload: { value: osd },
      valueKey: "value",
      coerce: "int",
    });
    const { bundle } = await over({
      watermark_set: {
        T0001: {
          write: { standalone: { "0": frame(0), "1": frame(2) } },
          read: { standalone: { order: "1214", map: { 1214: { "0": "0", "2": "1" } } } },
        },
      },
    });
    const wm = bundle.bundled(["watermark_set"], 1214, true);
    const c = ctx("T0001", { things: things({ watermark_set: "bool" }) });
    expect(wm.enumValuesFor(c)).toEqual({ 0: "Off", 1: "On" });
    expect(wm.writeDomainFor(c)).toEqual([0, 1]);
    expect(wm.coerceFor(c)!("2", 1214)).toBe(1);
  });
});

describe("an identifier no member claims", () => {
  const WIRES = {
    voice_expulsion_switch: {
      T0001: {
        write: {
          standalone: {
            "*": {
              cmd: 1350,
              subCmd: 6450,
              mValue3: 0,
              body: "json1350",
              channel: "$channel",
              payload: { deviceSn: "$sn", enable: "$value", transaction: "$now" },
            },
          },
        },
        read: { standalone: { order: "6450" } },
      },
    },
  };
  const td = things({ voice_expulsion_switch: "bool", led_on_off: "bool" });

  it("is written by its identifier as the product's bundle sends it", async () => {
    const { index } = await over(WIRES);
    expect(index.buildCommand("voice_expulsion_switch", true, ctx("T0001", { things: td }))).toEqual({
      kind: "set-payload",
      cmd: 6450,
      payload: { deviceSn: "T0001P0000000000", enable: true, transaction: String(NOW) },
      channel: 3,
      mValue3: 0,
    });
  });
  it("is refused when a member claims it, or the description does not list it", async () => {
    const { index } = await over(WIRES);
    expect(index.buildCommand("led_on_off", true, ctx("T0001", { things: td }))).toBeUndefined();
    expect(index.buildCommand("voice_expulsion_switch", true, ctx("T0001"))).toBeUndefined();
  });
  it("is read as the bundle reads it, the description's default until reported", async () => {
    const { device } = await over(WIRES);
    const dev = device.Device.fromRecord("T0001P0000000000", { model: "T0001", category: "eufy_security", params: {} });
    dev.bindActions(ctx("T0001", { things: td }), { dispatch: async () => undefined });
    expect(dev.thingValue("voice_expulsion_switch")).toBe("1");
    dev.applyParams({ 6450: "0" });
    expect(dev.thingValue("voice_expulsion_switch")).toBe("0");
    expect(dev.thingValue("not_listed")).toBeUndefined();
  });
  it("reads device_is_online as worked out live, never its description default", async () => {
    const { device } = await over(WIRES);
    const dev = device.Device.fromRecord("T0001P0000000000", { model: "T0001", category: "eufy_security", params: {} });
    let online = false;
    dev.bindActions(ctx("T0001", { things: things({ device_is_online: "bool" }), online: () => online }), {
      dispatch: async () => undefined,
    });
    expect(dev.thingValue("device_is_online")).toBe("false");
    online = true;
    expect(dev.thingValue("device_is_online")).toBe("true");
  });
});

test("reads a hex-encoded data point by the base64 the SDK holds it in", async () => {
  vi.resetModules();
  vi.doMock("../bundle-wires.generated.json", () => ({
    default: {
      wires: {
        clean_mode: {
          T0001: {
            write: { standalone: { "1": { transport: "dp", dp: 154, value: "0a02", encoding: "hex" } } },
            read: { standalone: { order: "154", map: { 154: { "0a02": "1", "0a00": "0" } } } },
          },
        },
      },
    },
  }));
  const bundle = await import("../bundle.js");
  const c = ctx("T0001", { codec: undefined, things: things({ clean_mode: ["0", "1"] }) });
  expect(bundle.thingRead("clean_mode", c, (p) => (p === 154 ? "CgI=" : undefined))).toBe("1");
  expect(bundle.thingReadback("clean_mode", "1", c)).toEqual({ param: 154, raw: "CgI=" });
  vi.doUnmock("../bundle-wires.generated.json");
});

it("reads a raw its table does not list as the table's default, and never writes the default key", async () => {
  const { bundle } = await over({
    view_mode: {
      T0001: { read: { standalone: { order: "6243", map: { 6243: { "12": "0", "0": "1", default: "1" } } } } },
    },
  });
  const c = ctx("T0001", { things: things({ view_mode: ["0", "1"] }) });
  const read = (raw: string) => bundle.thingRead("view_mode", c, (p) => (p === 6243 ? raw : undefined));
  expect([read("12"), read("0"), read("5")]).toEqual(["0", "1", "1"]);
  expect(bundle.thingReadback("view_mode", "1", c)).toEqual({ param: 6243, raw: "0" });
});

describe("the regenerated data's forms", () => {
  it("picks a quality config's tier as the app does: base64 JSON by cur_mode or mode_0, a bare int as is", () => {
    const b64 = (cfg: unknown) => Buffer.from(JSON.stringify(cfg)).toString("base64");
    const cfg = { cur_mode: 2, mode_0: { quality: 2 }, mode_1: { quality: 3 } };
    expect(qualityOf(b64(cfg), "cur_mode")).toBe(3);
    expect(qualityOf(b64({ ...cfg, cur_mode: 1 }), "cur_mode")).toBe(2);
    expect(qualityOf(b64(cfg), "mode_0")).toBe(2);
    expect(qualityOf("3", "cur_mode")).toBe(3);
    expect(qualityOf(b64({ mode_0: { quality: 2 } }), "cur_mode"), "no cur_mode").toBeUndefined();
  });

  it("reads a base64 config as the text the bundle decodes, url-safe or standard", () => {
    const dnd = JSON.stringify({ enable: 1, start_time: "22:00", end_time: "07:00" });
    const raw = { 6495: Buffer.from(dnd).toString("base64url"), 1254: Buffer.from('{"plans":[]}').toString("base64") };
    const read = (id: string) => thingRead(id, ctx("T8024"), (p) => raw[p as keyof typeof raw]);
    expect(read("device_not_disturb_config")).toBe(dnd);
    expect(read("arming_schedule_config")).toBe('{"plans":[]}');
    expect(
      thingRead("arming_schedule_config", ctx("T8024"), () => "{}"),
      "no base64: as is",
    ).toBe("{}");
  });

  it("reads the cross-camera group without its NULs, as the bundle strips them", () => {
    const raw = Buffer.from('[{"group":1}]\0\0').toString("base64");
    expect(thingRead("device_cross_cam_group", ctx("T8N00"), (p) => (p === 1073 ? raw : undefined))).toBe(
      '[{"group":1}]',
    );
  });

  it("reads the cross-camera list without the sensors, re-stringified as the bundle filters it", () => {
    const read = (text: string) =>
      thingRead("device_cross_cam_list", ctx("T8N00"), (p) =>
        p === 1072 ? Buffer.from(text).toString("base64") : undefined,
      );
    expect(read('["T8900X0000000000", "T8410X0000000000"]')).toBe('["T8410X0000000000"]');
    expect(read("{}"), "no list: as is").toBe("{}");
  });

  it("writes a zone as the device's ZoneInfo: each 0-1 point x1000 rounded up from .5, its rect's bounds, the index as is", () => {
    const pots = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.6, y: 0.15 },
          { x: 0.7, y: 1 },
          { x: 0.05, y: 0.75 },
        ],
      },
    ];
    const sent = (zone: object) => thingWrite("activityzone_config", JSON.stringify(zone), ctx("T8425"));
    expect(sent({ index: 2, pots: [...pots, { points: [{ x: 0, y: 0 }] }] })).toMatchObject({
      cmd: 6201,
      payload: {
        activezone: {
          account: "$userId",
          DetSensitivity: 0,
          MoveDetStatus: 1,
          Normalized: 0,
          zonecount: 1,
          polygens: [
            {
              points: [
                { x: 101, y: 201 },
                { x: 601, y: 151 },
                { x: 701, y: 1000 },
                { x: 51, y: 751 },
              ],
            },
          ],
          points: [{ LeftPointX: 51, LeftPointY: 151, RightPointX: 701, RightPointY: 1000 }],
        },
        index: 2,
      },
    });
    expect(sent({ index: 0 }), "no pots: the bundle throws").toBeUndefined();
  });

  it("writes the T8425/T8426 out-of-view zone as the app's Java: 1350/6266, x1000 rounded, truncated on delete, cached on 6266", () => {
    const pots = [
      {
        points: [
          { x: 0.1004, y: 0.2006 },
          { x: 0.5, y: 0.2006 },
          { x: 0.5, y: 0.9 },
        ],
      },
    ];
    const id = "detection_range_area_activityzone_config";
    const zone = (value: object, model = "T8426") => thingWrite(id, JSON.stringify(value), ctx(model));
    const polygen = (points: object[]) => ({ isDetectZone: true, isEditable: false, isSaved: true, points });
    expect(zone({ index: 2, pots })).toEqual({
      kind: "set-payload",
      cmd: 6266,
      payload: {
        activezone: {
          polygens: [
            polygen([
              { x: 100, y: 201 },
              { x: 500, y: 201 },
              { x: 500, y: 900 },
            ]),
          ],
        },
        index: 2,
      },
      channel: 3,
      stationAccount: true,
    });
    expect(zone({ index: 2, pots, delete: true })).toMatchObject({
      payload: {
        activezone: {
          polygens: [
            polygen([
              { x: 100, y: 200 },
              { x: 500, y: 200 },
              { x: 500, y: 900 },
            ]),
          ],
        },
      },
    });
    expect(zone({ index: 2, pots }, "T8214"), "a product whose screen does not send it").toBeUndefined();
    const cached = thingReadback(id, JSON.stringify({ index: 0, pots: [] }), ctx("T8425"));
    expect(cached).toEqual({ param: 6266, raw: Buffer.from('{"polygens":[],"zonecount":0}').toString("base64") });
  });

  it("reads the T8425/T8426 out-of-view zones off 6266 as the app's list, each position as the write's {index, pots}", () => {
    const id = "detection_range_area_activityzone_config";
    const pot = { isDetectZone: true, isEditable: false, isSaved: true, points: [{ x: 100, y: 250 }] };
    const list = [
      { position: 1, active: [pot], privacy: [] },
      { position: 3, active: [] },
    ];
    const read = (v: unknown, model = "T8425") =>
      thingRead(id, ctx(model), (p) => (p === 6266 ? Buffer.from(JSON.stringify(v)).toString("base64") : undefined));
    expect(read(list)).toBe(
      JSON.stringify([
        { index: 1, pots: [{ points: [{ x: 0.1, y: 0.25 }] }] },
        { index: 3, pots: [] },
      ]),
    );
    expect(read({ polygens: [pot], zonecount: 1 }), "the object the app caches on its own answer is no list").toBe(
      "[]",
    );
    expect(read(list, "T8214")).toBeUndefined();
  });

  it("writes an unpacked zone as the ZoneInfo itself, spread in the data (T8214 1700/6042)", () => {
    const pots = [
      {
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ],
      },
    ];
    const cmd = thingWrite("activityzone_config", JSON.stringify({ index: 0, pots }), ctx("T8214"));
    expect(cmd).toMatchObject({
      kind: "set-json",
      param: 6042,
      data: {
        account: "$userId",
        zonecount: 1,
        polygens: [
          {
            points: [
              { x: 1, y: 1 },
              { x: 1000, y: 1 },
              { x: 1000, y: 1000 },
              { x: 1, y: 1000 },
            ],
          },
        ],
        points: [{ LeftPointX: 1, LeftPointY: 1, RightPointX: 1000, RightPointY: 1000 }],
      },
    });
    expect((cmd as { data: object }).data).not.toHaveProperty("pots");
  });

  it("writes a privacy zone as its two-point rects x1000, the host's own fields over the defaults (1350/1295)", () => {
    const pots = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.6, y: 0.75 },
          { x: 0, y: 0 },
          { x: 0, y: 0 },
        ],
      },
    ];
    const sent = (zone: object) => thingWrite("set_privacy_zone", JSON.stringify(zone), ctx("T6310"));
    expect(sent({ pots })).toMatchObject({
      cmd: 1295,
      payload: {
        account: "$userId",
        DetSensitivity: 500,
        MoveDetStatus: 1,
        Normalized: 1,
        points: [{ LeftPointX: 100, LeftPointY: 200, RightPointX: 600, RightPointY: 750 }],
      },
    });
    expect(sent({ pots: [], DetSensitivity: 3 })).toMatchObject({ payload: { DetSensitivity: 3, MoveDetStatus: 0 } });
    expect(sent({ pots: [{ points: [{ x: 0, y: 0 }] }] }), "one point: the bundle throws").toBeUndefined();
  });

  it("scales a zone on the description's geometry, as each parser reads it (pixel, forced pixel, inverted)", () => {
    const pots = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.6, y: 0.15 },
          { x: 0.7, y: 0.8 },
          { x: 0.05, y: 0.75 },
        ],
      },
    ];
    const sent = (model: string, identifier: string, geometry: string) => {
      const eunmList = geometry
        .split(" ")
        .map((m) => ((value, desc) => ({ value, desc }))(...(m.split("=") as [string, string])));
      const things = parseThingsList({
        things_list: [
          {
            profile: { product_code: model },
            properties: [{ identifier, access_mode: "RW", data_type: { type: "string", specs: { eunmList } } }],
          },
        ],
      })[model];
      return thingWrite(identifier, JSON.stringify({ index: 0, pots }), ctx(model, { things }));
    };
    const px = [
      { x: 192, y: 216 },
      { x: 1152, y: 162 },
      { x: 1344, y: 864 },
      { x: 96, y: 810 },
    ];
    expect(
      sent("T8122", "activityzone_config", "normalized=0 zoneWidth=1920 zoneHeight=1080"),
      "1700/6042",
    ).toMatchObject({
      data: {
        polygens: [{ points: px }],
        points: [{ LeftPointX: 96, LeftPointY: 162, RightPointX: 1344, RightPointY: 864 }],
      },
    });
    expect(sent("T8122", "set_privacy_zone", "normalized=0 zoneWidth=1920 zoneHeight=1080"), "1295").toMatchObject({
      payload: { Normalized: 1, points: [{ LeftPointX: 192, LeftPointY: 216, RightPointX: 1152, RightPointY: 162 }] },
    });
    expect(
      sent("T8111", "activityzone_config", "normalized=1 zoneWidth=1280 zoneHeight=720"),
      "V2 v4: pixel whatever",
    ).toMatchObject({
      cmd: 1204,
      data: { DetSensitivity: 500, points: [{ LeftPointX: 128, LeftPointY: 144, RightPointX: 768, RightPointY: 108 }] },
    });
    expect(
      sent("T8113", "set_privacy_zone", "normalized=1 zoneWidth=1920 zoneHeight=1080"),
      "1295Percent: the rects alone",
    ).toMatchObject({
      payload: { points: [{ LeftPointX: 192, LeftPointY: 216, RightPointX: 1152, RightPointY: 162 }] },
    });
    expect(
      sent("T86P2", "activityzone_config", "normalized=1 zoneWidth=1280 zoneHeight=720"),
      "6021: inverted",
    ).toMatchObject({
      payload: {
        activezone: {
          polygens: [
            {
              points: [
                { x: 128, y: 144 },
                { x: 768, y: 108 },
                { x: 896, y: 576 },
                { x: 64, y: 540 },
              ],
            },
          ],
        },
        index: 0,
      },
    });
    expect(
      sent("T8W11C", "activityzone_config", "Normalized=1 zoneWidth=1280 zoneHeight=720"),
      "no `normalized`: pixel",
    ).toMatchObject({
      cmd: 6201,
      payload: { activezone: { points: [{ LeftPointX: 64, LeftPointY: 108, RightPointX: 896, RightPointY: 576 }] } },
    });
  });

  it("writes T8203's zone with its polygons' points flattened into points (1204)", () => {
    const pots = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.6, y: 0.15 },
          { x: 0.7, y: 0.8 },
          { x: 0.05, y: 0.75 },
        ],
      },
    ];
    const cmd = thingWrite("activityzone_config", JSON.stringify({ index: 0, pots }), ctx("T8203"));
    expect(cmd).toMatchObject({
      cmd: 1204,
      data: {
        zonecount: 1,
        points: [
          { x: 101, y: 201 },
          { x: 601, y: 151 },
          { x: 701, y: 801 },
          { x: 51, y: 751 },
        ],
      },
    });
    expect((cmd as { data: object }).data).not.toHaveProperty("polygens");
  });

  it("writes an IPC zone as the lens's ZoneInfoIPC: active pots 4- or 6-point, privacy pots all (6497, 6477)", () => {
    const pots = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.6, y: 0.15 },
          { x: 0.7, y: 0.8 },
          { x: 0.05, y: 0.75 },
        ],
      },
      {
        points: [
          { x: 0.3, y: 0.3 },
          { x: 0.4, y: 0.3 },
          { x: 0.4, y: 0.4 },
        ],
      },
    ];
    const [rect, tri] = [
      {
        points: [
          { x: 101, y: 201 },
          { x: 601, y: 151 },
          { x: 701, y: 801 },
          { x: 51, y: 751 },
        ],
      },
      {
        points: [
          { x: 301, y: 301 },
          { x: 401, y: 301 },
          { x: 401, y: 401 },
        ],
      },
    ];
    const sent = (model: string, identifier: string, zone: object) =>
      thingWrite(identifier, JSON.stringify(zone), ctx(model));
    expect(sent("T8170", "aic_activityzone_config", { index: 2, sensor_id: 1, pots })).toMatchObject({
      cmd: 6497,
      payload: {
        originSubCmd: 6201,
        is_preset_position: 1,
        list: [{ sensor_id: 1, posZoneList: [{ index: 2, activezone: { polygens: [rect] } }] }],
      },
    });
    expect(sent("T8217", "set_privacy_zone", { sensor_id: 0, pots })).toMatchObject({
      cmd: 6477,
      payload: { list: [{ sensor_id: 0, privacyzone: { polygens: [rect, tri] } }] },
    });
  });

  it("writes a dual-lens zone on the command its sensor_id picks (6476 / 6487)", () => {
    const pots = [
      {
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.6, y: 0.15 },
          { x: 0.7, y: 0.8 },
          { x: 0.05, y: 0.75 },
        ],
      },
    ];
    const activezone = {
      polygens: [
        {
          points: [
            { x: 101, y: 201 },
            { x: 601, y: 151 },
            { x: 701, y: 801 },
            { x: 51, y: 751 },
          ],
        },
      ],
    };
    const sent = (identifier: string, sensor_id: number) =>
      thingWrite(identifier, JSON.stringify({ index: 2, sensor_id, pots }), ctx("T8172"));
    expect(sent("activityzone_config", 0)).toMatchObject({
      cmd: 6476,
      payload: { list: [{ sensor_id: 0, activezone }] },
    });
    expect(sent("activityzone_config", 1)).toMatchObject({
      cmd: 6487,
      payload: { list: [{ sensor_id: 1, posZoneList: [{ index: 2, activezone }] }] },
    });
    expect(sent("aic_activityzone_config", 0)).toMatchObject({
      cmd: 6497,
      payload: {
        originSubCmd: 6476,
        is_preset_position: 0,
        list: [{ sensor_id: 0, posZoneList: [{ index: 2, activezone }] }],
      },
    });
    expect(sent("aic_activityzone_config", 1)).toMatchObject({
      payload: {
        originSubCmd: 6487,
        is_preset_position: 1,
        list: [{ sensor_id: 1, posZoneList: [{ index: 2, activezone }] }],
      },
    });
  });

  it("writes the second lens's privacy from its privacyZoneList (T8172 6478, T8217 6477), nothing from pots", () => {
    const points = [
      { x: 0.1, y: 0.2 },
      { x: 0.6, y: 0.15 },
      { x: 0.7, y: 0.8 },
    ];
    const sent = (zone: object, model = "T8172") =>
      thingWrite("set_privacy_zone", JSON.stringify({ index: 0, sensor_id: 1, ...zone }), ctx(model));
    expect(sent({ privacyZoneList: [{ index: 2, pots: [{ points }, { points: [points[0]] }] }] })).toMatchObject({
      cmd: 6478,
      payload: {
        list: [
          {
            sensor_id: 1,
            privacyzone: {
              polygens: [
                {
                  index: 2,
                  points: [
                    { x: 101, y: 201 },
                    { x: 601, y: 151 },
                    { x: 701, y: 801 },
                    { x: 101, y: 201 },
                  ],
                },
              ],
            },
          },
        ],
      },
    });
    const list = { privacyZoneList: [] };
    expect(sent(list, "T8217"), "SetPrivacyZoneIPC_0Parser").toMatchObject({
      cmd: 6477,
      payload: { list: [{ sensor_id: 1 }] },
    });
    expect(sent({ pots: [{ points }] }), "the {pots} shape: the bundle throws").toBeUndefined();
  });

  it("reads the response-timeout schedule as the bundle re-stringifies it, a looping one unwrapped", () => {
    const read = (o: unknown) =>
      thingRead("device_response_timeout_schedule", ctx("T8214"), (p) =>
        p === 6440 ? Buffer.from(JSON.stringify(o)).toString("base64") : undefined,
      );
    expect(read({ count: 1, schedules: { loop: 1, week: [1] } })).toBe('{"loop":1,"week":[1]}');
    expect(read({ count: 1, schedules: { loop: 0 } })).toBe('{"count":1,"schedules":{"loop":0}}');
  });

  it("reads a mower data point as its message's toObject: 160 at passwd.value, 180 whole", () => {
    const read = (id: string, param: number, hex: string) =>
      thingRead(id, ctx("T2880"), (p) => (p === param ? Buffer.from(hex, "hex").toString("base64") : undefined));
    const pw = (hex: string) => read("ecl_mow_get_home_assistant_config_passwd", 160, hex);
    expect(pw("0a020801" + "1204" + "0a02" + Buffer.from("pw").toString("hex"))).toBe("pw");
    expect(pw("1200"), "set, empty").toBe("");
    expect(pw("0a020801"), "no passwd").toBeUndefined();
    const fn = "0a0166" + "1001" + "1a0146";
    const list = "0a04" + Buffer.from("core").toString("hex") + "1208" + fn + "1203" + "0a0167";
    expect(read("ecl_mow_debug_panel_ack_result", 180, "08b219" + "1001" + "2215" + list)).toBe(
      JSON.stringify({
        seq: 3250,
        type: 1,
        getFunctionListResult: {
          moduleName: "core",
          functionListList: [
            { name: "f", hasAlias: true, alias: "F" },
            { name: "g", hasAlias: false, alias: "" },
          ],
        },
      }),
    );
    expect(read("ecl_mow_debug_panel_ack_result", 180, "00"), "the app's cut prefix").toBe('{"seq":0,"type":0}');
  });

  it("gives every frame of one write the write's transaction", () => {
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(NOW)
      .mockReturnValue(NOW + 7);
    const frame = (subCmd: number): BundleFrame => ({
      cmd: 1350,
      body: "json1350",
      channel: "$channel",
      subCmd,
      mValue3: 0,
      payload: { value: "$value", transaction: "$now" },
    });
    const cmd = frameCommand({ ...frame(1277), next: [frame(6252)] }, 1, ctx("T8214")) as Command & { next: Command };
    expect([cmd, cmd.next].map((c) => (c as { payload: { transaction: string } }).payload.transaction)).toEqual([
      String(NOW),
      String(NOW),
    ]);
  });
  it("keeps a $userId account_id where the bundle puts it, for the transport to fill", () => {
    const frame: BundleFrame = {
      cmd: 1700,
      body: "json1700",
      channel: "$channel",
      subCmd: 6013,
      payload: { account_id: "$userId", schedules: { loop: "$input.loop" }, transaction: "$now" },
    };
    expect(frameCommand(frame, JSON.stringify({ loop: [] }), ctx("T8214"))).toEqual({
      kind: "set-json",
      param: 6013,
      data: { account_id: "$userId", schedules: { loop: [] }, transaction: String(NOW) },
      channel: 3,
    });
  });
});

test("the live quality selector can fall back to the app tier and use the table's default", async () => {
  vi.resetModules();
  const read = (select: string) => ({
    order: "2730",
    quality: { param: 2730, select, map: { "0": "0", "2": "8", "4": "10", "6": "14", default: "8" } },
  });
  vi.doMock("../bundle-wires.generated.json", () => ({
    default: {
      wires: {
        live_streaming_resolution: {
          T0001: { read: { standalone: read("cur_mode_or_app"), nvr: read("cur_mode") } },
        },
      },
    },
  }));
  try {
    const { thingRead, bundleEntry } = await import("../bundle.js");
    const id = "live_streaming_resolution";
    const c = ctx("T0001", { things: things({ [id]: ["0", "8", "10", "14"] }) });
    const tier = (config: object) => thingRead(id, c, () => JSON.stringify(config));
    const raw = JSON.stringify({ app_video_quality: 4, web_video_quality_0: 2 });
    expect(thingRead(id, c, () => Buffer.from(raw).toString("base64"))).toBe("10");
    expect(tier({ app_video_quality: 6 })).toBe("14");
    expect(tier({ app_video_quality: 3 })).toBe("8");
    expect(tier({ app_video_quality: 4, cur_mode: 1, mode_0: { quality: 0 } })).toBe("0");
    expect(tier({ app_video_quality: "4" })).toBe("10");
    expect(tier({ app_video_quality: "3" })).toBe("8");
    expect(qualityOf({ app_video_quality: "4x" }, "cur_mode_or_app")).toBeUndefined();
    expect(qualityOf({ web_video_quality_0: 2 }, "cur_mode_or_app")).toBeUndefined();
    const nvr = { ...c, stationSerial: "T8N00P0000000000" };
    expect(bundleEntry(id, nvr)?.read?.quality?.select).toBe("cur_mode");
  } finally {
    vi.doUnmock("../bundle-wires.generated.json");
  }
});

test("names a shared frame by its index, and reads a quality config through its decoder", async () => {
  vi.resetModules();
  vi.doMock("../bundle-wires.generated.json", () => ({
    default: {
      frames: [{ cmd: 1350, subCmd: 2731, mValue3: 0, body: "json1350", channel: "$channel", payload: { quality: 3 } }],
      wires: {
        record_resolution: {
          T0001: {
            write: { standalone: { "5": 0 } },
            read: {
              standalone: {
                order: "2731",
                quality: { param: 2731, select: "cur_mode", map: { "3": "5", default: "2" } },
              },
            },
          },
        },
      },
    },
  }));
  const bundle = await import("../bundle.js");
  const c = ctx("T0001", { things: things({ record_resolution: ["2", "5"] }) });
  expect(bundle.thingWrite("record_resolution", "5", c)).toMatchObject({ cmd: 2731, payload: { quality: 3 } });
  const config = Buffer.from(JSON.stringify({ cur_mode: 0, mode_0: { quality: 3 } })).toString("base64");
  expect(bundle.thingRead("record_resolution", c, () => config)).toBe("5");
  expect(
    bundle.thingRead("record_resolution", c, () => "1"),
    "another tier",
  ).toBe("2");
  vi.doUnmock("../bundle-wires.generated.json");
});

test("timezone_set: written, read and reflected as the app's own code does, redirected over MQTT on T8028", async () => {
  vi.resetModules();
  const index = await import("../index.js");
  const { commandReflection } = await import("../../../core/contracts.js");
  const td = things({ timezone_set: ["0"] });
  const berlin = "CET-1CEST,M3.5.0,M10.5.0/3|1.1375|Europe/Berlin";
  const standalone = ctx("T8410", { things: td });
  const cmd = index.buildCommand("timezone_set", "Europe/Berlin", standalone)!;
  expect(cmd).toEqual({ kind: "p2p-string", cmd: 1215, value: berlin, channel: 3, stationAccount: true });
  expect(commandReflection(cmd)).toEqual({ param: 1215, raw: "Europe/Berlin" });
  expect(index.buildCommand("timezone_set", "Europe/Berlin", ctx("T8410", { things: td, ...attached }))).toEqual({
    kind: "p2p-string",
    cmd: 1215,
    value: berlin,
    channel: 255,
    stationAccount: true,
  });
  expect(index.buildCommand("timezone_set", "Mars/Olympus", standalone)).toMatchObject({ value: "" });
  const underCamera = { ...standalone, stationSerial: "T8214P0000000000", stationChannel: 1 };
  expect(index.buildCommand("timezone_set", "Europe/Berlin", underCamera), "parent's channel").toMatchObject({
    channel: 1,
  });
  const redirect = ctx("T8028", { things: things({ timezone_set: ["0"], timezone_set_redirect: ["0"] }) });
  const sent = (zone: string) => {
    const { payload, ...rest } = index.buildCommand("timezone_set", zone, redirect) as any;
    return { ...rest, inner: JSON.parse(Buffer.from(payload.data, "base64").toString()) };
  };
  expect(sent("Europe/Berlin")).toEqual({
    kind: "mqtt-json",
    mqttCmdCode: 9,
    cmd: 1215,
    needAck: false,
    timeoutS: 15,
    inner: { cmd: 1215, payload: { timezone: berlin } },
  });
  expect(sent("Mars/Olympus").inner).toEqual({ cmd: 1215, payload: { timezone: "" } });
  const read = (raw?: string) => index.thingValue("timezone_set", standalone, (p) => (p === 1215 ? raw : undefined));
  expect(read(berlin)).toBe("Europe/Berlin");
  expect(read("PST8PDT,M3.2.0,M11.1.0|1.1361|US/Pacific"), "first sn wins").toBe("Canada/Pacific");
  expect(read("CET-1CEST,M3.5.0,M10.5.0/3"), "first rule wins").toBe("Africa/Ceuta");
  expect(read("Japan")).toBe("Japan");
  expect(read("x|Asia/Tokyo"), "last part").toBe("Asia/Tokyo");
  expect(read(undefined)).toBeUndefined();
  const own = index.thingValue("timezone_set", { ...standalone, deviceTimezone: berlin }, () => undefined);
  expect(own, "the device record's zone when 1215 is unreported").toBe("Europe/Berlin");
});

test("timezone_set: the rule is the one the cloud answers app/help/dst with, else the table's", async () => {
  vi.resetModules();
  const index = await import("../index.js");
  const { commandCompletion } = await import("../../../core/contracts.js");
  const cmd = index.buildCommand(
    "timezone_set",
    "Europe/Berlin",
    ctx("T8410", { things: things({ timezone_set: ["0"] }) }),
  )!;
  const complete = commandCompletion(cmd)!;
  const asked: unknown[] = [];
  const sent = await complete(async (req) => (asked.push(req), { timezone: "XST-1XDT,M4.1.0,M9.1.0/3" }));
  expect(asked).toEqual([
    { kind: "cloud-request", method: "POST", domain: "help", path: "app/help/dst", body: { city: "Europe/Berlin" } },
  ]);
  expect(sent).toMatchObject({ cmd: 1215, value: "XST-1XDT,M4.1.0,M9.1.0/3|1.1375|Europe/Berlin", channel: 3 });
  expect(await complete(async () => ({ timezone: " " }))).toBe(cmd);
  expect(await complete(() => Promise.reject(new Error("offline")))).toBe(cmd);
});

describe("legacy floodlight writes the app sends in Java", () => {
  const load = async () => {
    vi.resetModules();
    return { index: await import("../index.js"), ...(await import("../../../core/contracts.js")) };
  };
  test("timer_for_lights: the UI value's seconds on 1409, read back as the UI value", async () => {
    const { index, commandReflection } = await load();
    const td = things({ timer_for_lights: ["0", "1", "2", "3", "4"] });
    const cmd = index.buildCommand("timer_for_lights", 2, ctx("T8423", { things: td }))!;
    expect(cmd).toEqual({ kind: "set-param", param: 1409, value: 180, channel: 3, stationAccount: true });
    expect(commandReflection(cmd)).toEqual({ param: 1409, raw: "180" });
    expect(index.buildCommand("timer_for_lights", 2, ctx("T8422", { things: td })), "T8422 own PR").toBeUndefined();
    expect(index.buildCommand("timer_for_lights", 2, ctx("T8110", { things: td })), "RN-routed").toBeUndefined();
    const read = (raw: string) => index.thingValue("timer_for_lights", ctx("T8420", { things: td }), () => raw);
    expect(read("900")).toBe("4");
    expect(read("5"), "unknown seconds").toBe("0");
  });
  test("spotlight_schedule_switch: the string body with the reported location and the switch as its int", async () => {
    const { index } = await load();
    const td = things({ spotlight_schedule_switch: "bool" });
    const located = ctx("T8424", {
      things: td,
      paramValue: (p) => (p === 1415 ? '{"lat":"48.85","lng":"2"}' : undefined),
    });
    expect(index.buildCommand("spotlight_schedule_switch", true, located)).toEqual({
      kind: "p2p-string",
      cmd: 1414,
      value: '{"lat": "48.85","lng": "2.0"}',
      channel: 0,
      int: 1,
      stationAccount: true,
    });
    const unlocated = ctx("T8424", { things: td });
    expect(index.buildCommand("spotlight_schedule_switch", true, unlocated), "no location").toBeUndefined();
    expect(index.buildCommand("spotlight_schedule_switch", false, unlocated)).toMatchObject({ value: "", int: 0 });
    expect(index.buildCommand("spotlight_schedule_switch", true, { ...located, model: "T8425" })).toBeUndefined();
    expect(index.thingValue("spotlight_schedule_switch", unlocated, (p) => (p === 1414 ? "1" : undefined))).toBe(
      "true",
    );
  });
  test("spotlight_schedule_config: the schedules as JSON on 255, read back from 1404's base64 JSON", async () => {
    const { index, commandReflection } = await load();
    const td = things({ spotlight_schedule_config: [""] });
    const loop = [{ enable: 1, start_h: 18, start_m: 0, end_h: 6, end_m: 0, cross_day: 1, week: [0, 6] }];
    const value = JSON.stringify({ loop });
    const schedules = { loop: [{ ...loop[0], week: [{ day: 0 }, { day: 6 }] }], once: [] };
    const cmd = index.buildCommand("spotlight_schedule_config", value, ctx("T8420", { things: td }))!;
    expect(cmd).toEqual({
      kind: "set-json-raw",
      cmd: 1404,
      data: { account_id: "$userId", schedules },
      channel: 255,
      stationAccount: true,
    });
    const reported = Buffer.from(JSON.stringify({ account_id: "", schedules })).toString("base64");
    expect(commandReflection(cmd)).toEqual({ param: 1404, raw: reported });
    const read = (raw?: string) =>
      index.thingValue("spotlight_schedule_config", ctx("T8420", { things: td }), () => raw);
    expect(read(reported)).toBe(JSON.stringify({ loop: schedules.loop }));
    expect(read(Buffer.from("{}").toString("base64")), "no schedules").toBe('{"loop":[]}');
    expect(
      index.buildCommand("spotlight_schedule_config", value, ctx("T8110", { things: td })),
      "RN-routed",
    ).toBeUndefined();
  });
});
