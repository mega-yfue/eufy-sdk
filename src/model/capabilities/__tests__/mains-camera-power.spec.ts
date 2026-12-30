import { cameraPowerTier } from "../battery.js";
import { Device } from "../../device.js";
import { bind } from "./bind.js";
import { EufyMega } from "../../../client/eufy-mega.js";
import type { CameraActions } from "../camera.js";
import type { CommandContext } from "../types.js";
import type { Capability } from "../../types.js";
import type { MediaProvider } from "../../../core/contracts.js";
import type { EufyDevice } from "../../../core/types.js";
import { parseThingsList, type ThingDescription } from "../thing-description.js";

/** A synthetic description of `code`; a `[identifier, default]` pair lists one with its default. */
const described = (code: string, ...ids: (string | [string, string])[]) =>
  parseThingsList({
    things_list: [
      {
        profile: { product_code: code },
        properties: ids.map((id) =>
          typeof id === "string"
            ? { identifier: id }
            : { identifier: id[0], data_type: { type: "int", specs: { defaultValue: id[1] } } },
        ),
      },
    ],
  })[code]!;

/** The power tier of a camera described by `things`, reporting `params`. */
const tier = (
  things: ThingDescription | undefined,
  params: Record<number, string> = {},
  capabilities: ReadonlySet<Capability> = BATTERY_CAPS,
) => cameraPowerTier({ codec: "camera", things, capabilities, paramValue: (p) => params[p] });

/**
 * Issue #191: the T84A1 Wall Light Cam S100 is hardwired, but it reports battery-family params, so it
 * resolved `battery` and its standalone live stream was cut by the battery budget every ~57 s. A camera
 * whose description does not mark it battery-powered must stream unbounded, keep a persistent session and
 * show no cell reading.
 */
const SN = "T84A1P0000000001";
const BATTERY_CAPS = new Set<Capability>(["camera", "battery"]);

describe("PoE camera power tier behind T8N00 (#437)", () => {
  it.each([
    ["T8E00", "Synthetic PoE Bullet PTZ Cam S4"],
    ["T8P00", "Synthetic PoE Cam E40"],
    ["T8P10", "Synthetic PoE Cam E41"],
  ])("classifies %s as wired and withholds its sentinel battery reading", async (model, name) => {
    const sn = `${model}P0000000001`;
    const record = {
      model,
      name,
      category: "eufy_security",
      deviceClass: "camera",
      stationSn: "T8N00P0000000000",
      channel: 3,
      params: { 1101: "100" },
      raw: { parent_sn: "T8N00P0000000000", device_channel: 3 },
      things: described(model),
    };
    expect(tier(record.things)).toBe("wired");

    const seen: string[] = [];
    const media: MediaProvider = {
      snapshotLive: async (opts) => {
        seen.push(opts?.powered ?? "missing");
        return { jpeg: Buffer.alloc(0), width: 1, height: 1 };
      },
      live: async (opts) => (seen.push(opts?.powered ?? "missing"), {}) as never,
      record: async () => Buffer.alloc(0),
    };
    const { acts } = bind<CameraActions>(
      "camera",
      {
        channel: record.channel,
        codec: "camera",
        model,
        things: record.things,
        paramIds: new Set<number>([1101]),
        capabilities: BATTERY_CAPS,
      },
      { media },
    );
    await acts.snapshotLive!();
    await acts.live!();
    expect(seen).toEqual(["wired", "wired"]);
    expect(Device.fromRecord(sn, record).getProperty("battery")).toBeUndefined();
  });
});

describe("mains-powered station", () => {
  const level = (model: string, ...ids: Parameters<typeof described>[1][]) => {
    const record = { model, category: "eufy_security", params: { 1101: "0" }, things: described(model, ...ids) };
    const dev = Device.fromRecord(`${model}P0000000000`, record);
    expect(dev.codec).toBe("station");
    return dev.getProperty("battery")?.value;
  };

  it("shows no charge for a station whose description marks no cell, whatever 1101 holds", () => {
    expect(level("T8N00", ["device_is_battery_device", "false"])).toBeUndefined();
    expect(level("T8030"), "lists neither the flag nor a charge").toBeUndefined();
    expect(level("T9000", ["device_is_battery_device", "true"], "battery_value")).toBe(0);
  });
});

describe("mains-only camera power tier (T84A1 Wall Light Cam S100)", () => {
  it("classifies T84A1 as wired even with the battery capability resolved", () => {
    expect(tier(described("T84A1", ["device_is_battery_device", "false"]))).toBe("wired");
    expect(tier(described("T84A1")), "lists no battery flag").toBe("wired");
    const t8114 = described("T8114", ["device_is_battery_device", "true"], "battery_value");
    expect(tier(t8114), "lists the flag, no supply mode").toBe("battery");
    expect(tier(t8114, {}, new Set(["camera"]))).toBe("wired");
    expect(tier(undefined), "no description hides nothing").toBe("battery");
    expect(cameraPowerTier({ codec: "lock", things: described("T0000"), capabilities: BATTERY_CAPS })).toBe("battery");
  });

  it("reads the tier off a reported device_power_supply_mode as the live view does", () => {
    const supply = (flag: string, code = "T8171") =>
      described(code, ["device_is_battery_device", flag], ["device_power_supply_mode", "1"]);
    const doorbell = new Set<Capability>(["camera", "battery", "doorbell"]);
    expect(tier(supply("true")), "unreported follows the flag").toBe("battery");
    expect(tier(supply("false")), "unreported follows the flag").toBe("wired");
    expect(tier(supply("true", "T8203"), { 6445: '{"power_source":5}' }, doorbell)).toBe("wired");
    expect(tier(supply("true", "T8203"), { 6445: '{"power_source":2}' }, doorbell), "wired doorbell").toBe("wired");
    expect(tier(supply("false"), { 6445: '{"power_source":1}' }), "no cell").toBe("wired");
    expect(tier(supply("true"), { 6445: '{"power_source":3}' }), "USB solar charges the cell").toBe("battery");
  });

  it("falls back to power_source_mode on 2111 where the description lists no supply mode", () => {
    const cam = described("T8110", ["device_is_battery_device", "true"], "power_source_mode");
    expect(tier(cam, { 2111: "3" }), "on AC").toBe("wired");
    expect(tier(cam, { 2111: "1" })).toBe("battery");
    expect(tier(cam), "unreported").toBe("battery");
  });

  it("is wired and shows no level where the description lists battery_value but no battery flag", () => {
    const things = described("T8203", ["battery_value", "100"], "charging_status", ["device_power_supply_mode", "1"]);
    expect(tier(things)).toBe("wired");
    const record = { deviceType: 9, model: "T8203", params: { 1101: "100", 2111: "0" }, things };
    const dev = Device.fromRecord("T8203P0000000001", record);
    expect(dev.getProperty("battery")).toBeUndefined();
    expect(dev.getProperty("charging")).toBeUndefined();
  });

  it("keeps the level of a device that lists battery_value but neither the flag nor a supply mode", () => {
    const record = { model: "T90E0", params: { 1101: "90" }, things: described("T90E0", ["battery_value", "100"]) };
    expect(Device.fromRecord("T90E0P0000000001", record).getProperty("battery")?.value).toBe(90);
  });

  it("keeps the cell reads wherever device_is_battery_device reads true, whatever the supply mode", () => {
    const level = (flag: string, params: Record<number, string> = {}) =>
      Device.fromRecord("T8171P0000000001", {
        deviceType: 9,
        model: "T8171",
        params: { 1101: "90", ...params },
        things: described("T8171", ["device_is_battery_device", flag], ["device_power_supply_mode", "1"]),
      }).getProperty("battery")?.value;
    expect(level("true", { 6445: '{"power_source":5}' }), "a wired doorbell").toBe(90);
    expect(level("true", { 6445: '{"power_source":3}' }), "on USB solar").toBe(90);
    expect(level("false")).toBeUndefined();
  });

  it("offers each Customize-Recording setting only where the description lists it", () => {
    const record = (code: string, things?: ThingDescription) =>
      Device.fromRecord(`${code}P0000000001`, {
        deviceType: 9,
        model: code,
        params: { 1101: "90", 1249: "20", 1250: "10", 1251: "0" },
        things,
      });
    const reads = (dev: Device) =>
      ["recordDuration", "recordInterval", "recordAutoStop"].filter((n) => dev.getProperty(n) !== undefined);
    // The S100 lists only motion_stop_end_early; on it 1250 carries another setting.
    const s100 = described("T84A1", ["device_is_battery_device", "false"], "motion_stop_end_early");
    expect(reads(record("T84A1", s100))).toEqual(["recordAutoStop"]);
    const cell = described("T8170", "video_clip_length", "trigger_interval_time", "motion_stop_end_early");
    expect(reads(record("T8170", cell))).toEqual(["recordDuration", "recordInterval", "recordAutoStop"]);
    expect(reads(record("T8170")), "no description hides nothing").toEqual([
      "recordDuration",
      "recordInterval",
      "recordAutoStop",
    ]);
  });

  it("gives every media egress the wired tier, so no battery budget is armed", async () => {
    const seen: string[] = [];
    const media: MediaProvider = {
      snapshotLive: async (opts) => {
        seen.push(opts?.powered ?? "missing");
        return { jpeg: Buffer.alloc(0), width: 1, height: 1 };
      },
      live: async (opts) => (seen.push(opts?.powered ?? "missing"), {}) as never,
      record: async () => Buffer.alloc(0),
    };
    const ctx: CommandContext = {
      channel: 0,
      codec: "camera",
      model: "T84A1",
      things: described("T84A1"),
      paramIds: new Set<number>([1101]),
      capabilities: BATTERY_CAPS,
    };
    const { acts } = bind<CameraActions>("camera", ctx, { media });
    await acts.snapshotLive!();
    await acts.live!();
    expect(seen).toEqual(["wired", "wired"]);
  });

  it("withholds the sentinel battery level", () => {
    const record = { deviceType: 30, model: "T84A1", params: { 1101: "100" }, things: described("T84A1") };
    const dev = Device.fromRecord(SN, record);
    expect(dev.getProperty("battery")).toBeUndefined();
  });

  it("keeps a standalone T84A1's P2P session on the persistent wired tier", () => {
    const eufy = new EufyMega({ email: "synthetic@example.com", password: "synthetic", autoRealtime: false });
    const device = {
      sn: SN,
      stationSn: SN,
      model: "T84A1",
      category: "eufy_security",
      deviceClass: "camera",
      params: { 1101: "100" },
      raw: {},
    } as unknown as EufyDevice;
    vi.spyOn((eufy as any).registry, "list").mockReturnValue([device]);
    vi.spyOn((eufy as any).registry, "thingsOf").mockReturnValue(described("T84A1"));
    expect((eufy as any).stationPower(SN)).toBe("wired");
  });

  it("classifies a T8423 Floodlight S330 as wired despite battery-family parameters", async () => {
    const sn = "T8423P0000000001";
    const things = described("T8423");
    expect(tier(things)).toBe("wired");

    const seen: string[] = [];
    const media: MediaProvider = {
      snapshotLive: async (opts) => {
        seen.push(opts?.powered ?? "missing");
        return { jpeg: Buffer.alloc(0), width: 1, height: 1 };
      },
      live: async (opts) => (seen.push(opts?.powered ?? "missing"), {}) as never,
      record: async () => Buffer.alloc(0),
    };
    const { acts } = bind<CameraActions>(
      "camera",
      {
        channel: 0,
        codec: "camera",
        model: "T8423",
        things,
        paramIds: new Set<number>([1101]),
        capabilities: BATTERY_CAPS,
      },
      { media },
    );
    await acts.snapshotLive!();
    await acts.live!();
    expect(seen).toEqual(["wired", "wired"]);

    const eufy = new EufyMega({ email: "synthetic@example.com", password: "synthetic", autoRealtime: false });
    const device = {
      sn,
      stationSn: sn,
      model: "T8423",
      category: "eufy_security",
      deviceClass: "camera",
      params: { 1101: "100" },
      raw: {},
    } as unknown as EufyDevice;
    vi.spyOn((eufy as any).registry, "list").mockReturnValue([device]);
    vi.spyOn((eufy as any).registry, "thingsOf").mockReturnValue(things);
    expect((eufy as any).stationPower(sn)).toBe("wired");
    expect(
      Device.fromRecord(sn, { deviceType: 9, model: "T8423", params: { 1101: "100" }, things }).getProperty("battery"),
    ).toBeUndefined();
  });
});

describe("mains-only camera power tier (T8416 Indoor Cam S350)", () => {
  const sn = "T8416P0000000001";
  const record = {
    deviceType: 104,
    model: "T8416",
    stationSn: "T8030P0000000000",
    channel: 4,
    params: { 1101: "100", 1138: "30" },
    things: described("T8416"),
  };

  it("withholds the sentinel battery level and cell temperature of a HomeBase-attached unit", () => {
    const dev = Device.fromRecord(sn, record);
    expect(dev.getProperty("battery")).toBeUndefined();
    expect(dev.getProperty("batteryTemperature")).toBeUndefined();
  });

  it("gives every media egress the wired tier, so no battery budget is armed", async () => {
    expect(tier(record.things)).toBe("wired");
    const seen: string[] = [];
    const media: MediaProvider = {
      snapshotLive: async (opts) => {
        seen.push(opts?.powered ?? "missing");
        return { jpeg: Buffer.alloc(0), width: 1, height: 1 };
      },
      live: async (opts) => (seen.push(opts?.powered ?? "missing"), {}) as never,
      record: async () => Buffer.alloc(0),
    };
    const { acts } = bind<CameraActions>(
      "camera",
      {
        channel: record.channel,
        codec: "camera",
        model: "T8416",
        things: record.things,
        paramIds: new Set<number>([1101, 1138]),
        capabilities: BATTERY_CAPS,
      },
      { media },
    );
    await acts.snapshotLive!();
    await acts.live!();
    expect(seen).toEqual(["wired", "wired"]);
  });
});
