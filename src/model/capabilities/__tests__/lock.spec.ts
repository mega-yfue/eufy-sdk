import { LOCK, type KeypadValidity, type LockActions } from "../lock.js";
import { isBluetoothLock, isClassicWifiLock } from "../../device-family.js";
import { parseThingsList } from "../thing-description.js";
import { resolveDevice } from "../../registry.js";
import { DeviceType } from "../../device-types.js";
import { bind } from "./bind.js";
import { Device } from "../../device.js";
import type { CommandContext } from "../types.js";
import {
  commandReflection,
  type CommandSink,
  type DeviceUserDirectory,
  type Ff09Reply,
  type Ff09SettingsReader,
} from "../../../core/contracts.js";

/** The bound `dev.lock()` object — every method is a member, derived in the barrel. */
const lockOf = (
  ctx: CommandContext,
  ff09Settings?: Ff09SettingsReader,
  read?: (name: string) => { value: unknown } | undefined,
) => bind<LockActions>("lock", ctx, { ff09Settings, read });

// A P2P-reachable video smart lock (T8531): full member identity + a p2p_did.
const p2pCtx: CommandContext = {
  channel: 1,
  codec: "lock",
  serial: "T8531K0000000000",
  paramIds: new Set(),
  adminUserId: "0000000000000000000000000000000000000000",
  shortUserId: "0003",
  accountName: "someone+tag",
  hasP2p: true,
};
// A standalone garage/lock (T85D0): no P2P endpoint → MQTT-only, same identity shape as the P2P lock.
const mqttCtx: CommandContext = {
  channel: 0,
  codec: "lock",
  model: "T85D0",
  serial: "T85D0K0000000000",
  paramIds: new Set(),
  adminUserId: "0000000000000000000000000000000000000000",
  shortUserId: "0003",
  accountName: "someone+tag",
  hasP2p: false,
};

// The classic Wi-Fi lock: DeviceType 51 in the driven T8520 serial range, seventh character 2.
const classicCtx: CommandContext = {
  channel: 0,
  codec: "lock",
  deviceType: 51,
  model: "T8520N",
  serial: "T8520Q2000000000",
  paramIds: new Set([6000, 6001]),
  adminUserId: "0000000000000000000000000000000000000000",
  shortUserId: "0003",
  accountName: "someone+tag",
  hasP2p: true,
};

// A Bluetooth lock, DeviceType 50, paired to a station.
const bluetoothCtx: CommandContext = {
  channel: 0,
  codec: "lock",
  deviceType: 50,
  model: "T8510",
  serial: "T8510P0000000000",
  stationSerial: "T8000P0000000000",
  paramIds: new Set(),
  adminUserId: "0000000000000000000000000000000000000000",
  shortUserId: "0004",
  accountName: "someone",
  hasP2p: true,
};

describe("lock capability — Bluetooth lock family", () => {
  it("classifies DeviceType 50 as the Bluetooth lock, and nothing else", () => {
    expect(isBluetoothLock(bluetoothCtx)).toBe(true);
    expect(isBluetoothLock({ deviceType: 52 })).toBe(false);
    expect(isBluetoothLock({ deviceType: 51 })).toBe(false);
    expect(isBluetoothLock({})).toBe(false);
  });

  it("lock/unlock emit the door-lock pass-through intent", async () => {
    const { acts, sent } = lockOf(bluetoothCtx);
    await acts.lock!();
    await acts.unlock!();
    expect(sent.map((c) => c.kind)).toEqual(["doorlock-pass-through-actuate", "doorlock-pass-through-actuate"]);
    expect(sent[0]).toMatchObject({ engage: true, shortUserId: "0004" });
    expect(sent[1]).toMatchObject({ engage: false, deviceSn: bluetoothCtx.serial });
  });

  it("withholds the ff09 auto-lock members, which its bridge has no key to send", () => {
    const ff09Settings = { getAutoLockState: vi.fn() } as unknown as Ff09SettingsReader;
    const { acts } = lockOf(bluetoothCtx, ff09Settings);
    expect("setAutoLock" in acts).toBe(false);
    expect(acts.getAutoLockState).toBeUndefined();
    expect(lockOf(p2pCtx, ff09Settings).acts.getAutoLockState).toBeTypeOf("function");
  });
});

describe("lock capability — classic Wi-Fi lock family", () => {
  it("classifies the classic lock as DeviceType 51 with a T8520 serial outside the 8520P/8510P range, and nothing else", () => {
    expect(isClassicWifiLock(classicCtx)).toBe(true);
    expect(isClassicWifiLock({ deviceType: 51, serial: "T8520Q1000000000" })).toBe(true);
    // The T8520P (`9`) and T8510P (`8`) keep the ff09 path, and so does type 53, on which no unit has
    // answered this wire.
    expect(isClassicWifiLock({ deviceType: 51, serial: "T8520Q8000000000" })).toBe(false);
    expect(isClassicWifiLock({ deviceType: 51, serial: "T8520Q9000000000" })).toBe(false);
    expect(isClassicWifiLock({ deviceType: 51, serial: "T8500K2000000000" })).toBe(false);
    expect(isClassicWifiLock({ deviceType: 53, serial: "T8520Q2000000000" })).toBe(false);
    expect(isClassicWifiLock({ deviceType: 189, serial: "T8531K0000000000" })).toBe(false);
    expect(isClassicWifiLock({ deviceType: 51 })).toBe(false);
    expect(isClassicWifiLock({ deviceType: 51, serial: "T852" })).toBe(false);
  });

  it("lock/unlock emit the keyed-payload intent on the classic lock, and ff09 elsewhere", async () => {
    const classic = lockOf(classicCtx);
    await classic.acts.lock!();
    await classic.acts.unlock!();
    expect(classic.sent.map((c) => c.kind)).toEqual(["keyed-payload-actuate", "keyed-payload-actuate"]);
    expect(classic.sent[0]).toMatchObject({ engage: true, adminUserId: classicCtx.adminUserId, shortUserId: "0003" });
    expect(classic.sent[1]).toMatchObject({ engage: false, deviceSn: classicCtx.serial });
    expect(commandReflection(classic.sent[0])).toEqual({ param: 6000, raw: "4" });
    expect(commandReflection(classic.sent[1])).toEqual({ param: 6000, raw: "3" });
    const video = lockOf(p2pCtx);
    await video.acts.lock!();
    expect(video.sent[0].kind).toBe("ff09-actuate");
  });

  it("lock/unlock on a T8501/T8503 emit the keyed intent with lockV12, and keep ff09 where param 6610 is 1", async () => {
    const v12Ctx = { ...p2pCtx, deviceType: 53, model: "T8501", serial: "T8501Q0000000000" };
    const v12 = lockOf(v12Ctx);
    await v12.acts.lock!();
    expect(v12.sent[0]).toEqual({
      kind: "keyed-payload-actuate",
      lockV12: true,
      engage: true,
      adminUserId: v12Ctx.adminUserId,
      username: v12Ctx.accountName,
      shortUserId: "0003",
      deviceSn: v12Ctx.serial,
    });
    expect(commandReflection(v12.sent[0])).toEqual({ param: 6000, raw: "4" });
    const g3 = lockOf({ ...v12Ctx, serial: "T8503Q0000000000", paramValue: (p) => (p === 6610 ? "1" : undefined) });
    await g3.acts.unlock!();
    expect(g3.sent[0].kind).toBe("ff09-actuate");
  });

  it("withholds the ff09 settings writes on the classic lock, which never takes that frame", () => {
    const { acts } = lockOf(classicCtx);
    expect(acts.setAutoLock).toBeUndefined();
    expect("setAutoLock" in acts).toBe(false);
    expect(lockOf(p2pCtx).acts.setAutoLock).toBeTypeOf("function");
  });

  it("withholds setAutoLock on the bound device object itself, through Device.bindActions", () => {
    // The gate reads the serial, which only a command context carries: binding a real device with the
    // context the facade builds is the path a caller's `dev.lock()` object comes from.
    const noopSink: CommandSink = { dispatch: async () => undefined };
    const classic = Device.fromRecord("T8520Q2000000000", {
      model: "T8520",
      name: "Smart Lock",
      params: { 6000: "4", 6001: "66" },
    });
    classic.bindActions(classicCtx, noopSink);
    expect(classic.lock?.()?.lock).toBeTypeOf("function");
    expect(classic.lock?.()?.setAutoLock).toBeUndefined();
    const video = Device.fromRecord("T8531K0000000000", { model: "T8531", name: "Smart Lock", params: { 6000: "4" } });
    video.bindActions(p2pCtx, noopSink);
    expect(video.lock?.()?.setAutoLock).toBeTypeOf("function");
  });
});

describe("lock capability module", () => {
  it("declares the capability + schema", () => {
    expect(LOCK.capability).toBe("lock");
    expect(LOCK.properties.map((p) => p.name)).toEqual(["locked", "battery"]);
  });

  it("lock/unlock on a P2P lock dispatch a transport-neutral ff09-actuate intent (no wire bytes, no routing key)", async () => {
    // The model layer never builds the ff09 frame itself (that's the transport routers' job, per the
    // capability↔transport decorrelation invariant) — it only supplies identity, no transport, no
    // channel/model routing key (the sink routes by topology, the router re-resolves its own tail).
    const { acts, sent } = lockOf(p2pCtx);
    await acts.unlock!();
    await acts.lock!();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({
      kind: "ff09-actuate",
      engage: false, // unlock (release)
      adminUserId: p2pCtx.adminUserId,
      username: p2pCtx.accountName,
      shortUserId: p2pCtx.shortUserId,
      deviceSn: p2pCtx.serial,
    });
    expect(sent[1]).toEqual({ ...sent[0], engage: true }); // lock (engage)
  });

  it("lock/unlock on a lock its bundle drives over MQTT dispatch the SAME transport-neutral ff09-actuate intent", async () => {
    const own = { ...mqttCtx, model: "T85M0", serial: "T85M0K0000000000", homeBaseAttached: false };
    const { acts, sent } = lockOf(own);
    await acts.unlock!();
    await acts.lock!();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({
      kind: "ff09-actuate",
      engage: false, // unlock (release)
      adminUserId: own.adminUserId,
      username: own.accountName,
      shortUserId: own.shortUserId,
      deviceSn: own.serial,
    });
    expect(sent[1]).toEqual({ ...sent[0], engage: true }); // lock (engage)
  });

  it("lock/unlock reject on missing member identity, on either transport", async () => {
    await expect(lockOf({ ...p2pCtx, adminUserId: undefined }).acts.lock!()).rejects.toThrow(/member identity/);
    await expect(lockOf({ ...mqttCtx, shortUserId: undefined }).acts.unlock!()).rejects.toThrow(/member identity/);
  });

  it("lock/unlock go without an admin id where the app's frame does: keyed (userId left out) and pass-through", async () => {
    for (const ctx of [classicCtx, bluetoothCtx]) {
      const { acts, sent } = lockOf({ ...ctx, adminUserId: undefined });
      await acts.lock!();
      expect(sent).toHaveLength(1);
      expect((sent[0] as { adminUserId?: string }).adminUserId).toBeUndefined();
    }
  });

  it("getAutoLockState delegates to the injected ff09Settings reader, on either transport", async () => {
    const snapshot = {
      enabled: true,
      delaySeconds: 60,
      isSchedule: false,
      scheduleStartTime: [0, 0] as [number, number],
      scheduleEndTime: [0, 0] as [number, number],
    };
    const ff09Settings = { getAutoLockState: vi.fn().mockResolvedValue(snapshot) } as unknown as Ff09SettingsReader;
    await expect(lockOf(p2pCtx, ff09Settings).acts.getAutoLockState!()).resolves.toEqual(snapshot);
    await expect(lockOf(mqttCtx, ff09Settings).acts.getAutoLockState!()).resolves.toEqual(snapshot);
    expect(ff09Settings.getAutoLockState).toHaveBeenCalledTimes(2);
  });

  /**
   * The member is built FROM the ff09 reader, so without one there is nothing to install. A caller learns
   * from the object's own shape, at compile time, instead of from a runtime rejection.
   */
  it("getAutoLockState is ABSENT when unbound — a provider-backed member declines rather than rejecting", () => {
    const { acts } = lockOf(p2pCtx);
    expect(acts.getAutoLockState).toBeUndefined();
    expect("getAutoLockState" in acts).toBe(false);
  });

  it("detects from the product's description over codec and params, never the owner's name", () => {
    const things = (...ids: string[]) =>
      parseThingsList({
        things_list: [{ profile: { product_code: "T0000" }, properties: ids.map((identifier) => ({ identifier })) }],
      }).T0000!;
    const caps = (rec: object) => resolveDevice({ category: "eufy_security", model: "T0000", ...rec }).capabilities;
    const video = { deviceType: DeviceType.LOCK_85V0, params: {} };
    expect(caps({ ...video, things: things("smart_lock_onoff_status", "live_streaming_resolution") })).toContain(
      "lock",
    );
    expect(
      caps({ deviceType: DeviceType.LOCK_WIFI, params: { 6000: "4" }, things: things("battery_value") }),
    ).not.toContain("lock");
    expect(caps({ params: {}, name: "Front Door Lock", things: things("nightvision_type") })).not.toContain("lock");
    expect(caps({ params: {}, name: "Smart Safe" })).not.toContain("lock");
    expect(caps({ deviceType: DeviceType.LOCK_WIFI, params: {} })).toContain("lock");
    expect(caps({ params: { 6000: "3" } })).toContain("lock");
  });

  it("maps locked property to verified param 6000 and battery to param 1101 with alias 6001", () => {
    const locked = LOCK.properties.find((p) => p.name === "locked");
    expect(locked).toMatchObject({
      paramType: 6000,
      type: "bool",
      kind: "boolean",
      writable: true,
    });

    const battery = LOCK.properties.find((p) => p.name === "battery");
    expect(battery).toMatchObject({
      paramType: 1101,
      type: "number",
      kind: "percent",
      readAliases: [{ paramType: 6001 }],
    });
  });

  describe("device integration: state and battery properties", () => {
    const noopSink: CommandSink = { dispatch: async () => undefined };

    it("decodes param 6000 ('4'=locked, '3'=unlocked) and lock battery 6001", () => {
      const dev = Device.fromRecord("T8531K0000000000", {
        model: "T8531",
        name: "Smart Lock",
        params: {
          6000: "4",
          6001: "85",
        },
      });
      dev.bindActions(
        {
          channel: 1,
          codec: "lock",
          serial: "T8531K0000000000",
          paramIds: new Set([6000, 6001]),
        },
        noopSink,
      );

      expect(dev.lock?.()?.locked).toBe(true);
      expect(dev.lock?.()?.battery).toBe(85);
      expect(dev.getProperties().locked.value).toBe(true);
      expect(dev.getProperties().battery.value).toBe(85);
      expect(dev.getProperties().battery.paramType).toBe(6001);

      // Update to unlocked ("3")
      dev.applyParams({ 6000: "3" });
      expect(dev.lock?.()?.locked).toBe(false);
      expect(dev.getProperties().locked.value).toBe(false);
    });

    const attached = (params: Record<number, string>) => {
      const dev = Device.fromRecord("T8531K0000000000", {
        model: "T8531",
        name: "Smart Lock",
        parentSn: "T8030P0000000000",
        params,
      });
      dev.bindActions(
        {
          channel: 1,
          codec: "lock",
          serial: "T8531K0000000000",
          stationSerial: "T8030P0000000000",
          homeBaseAttached: true,
          paramIds: new Set(Object.keys(params).map(Number)),
        },
        noopSink,
      );
      return dev.lock?.()?.locked;
    };

    it("reads a station-attached lock's state from param 1912", () => {
      expect(attached({ 1912: "4" })).toBe(true);
    });

    it("lets param 6000 win over 1912 when an attached lock reports both", () => {
      expect(attached({ 1912: "4", 6000: "3" })).toBe(false);
    });

    it("falls back to standard param 1101 for battery if reported instead of 6001", () => {
      const dev = Device.fromRecord("T8531K0000000000", {
        model: "T8531",
        name: "Smart Lock",
        params: {
          6000: "3",
          1101: "92",
        },
      });
      dev.bindActions(
        {
          channel: 1,
          codec: "lock",
          serial: "T8531K0000000000",
          paramIds: new Set([6000, 1101]),
        },
        noopSink,
      );

      expect(dev.lock?.()?.battery).toBe(92);
      expect(dev.getProperties().battery.value).toBe(92);
    });

    it("reads a standalone lock's battery on 6001 alone, and a lock behind a station on both", () => {
      const lockAt = (parentSn?: string) =>
        Device.fromRecord("T85L0K0000000000", {
          model: "T85L0",
          ...(parentSn && { parentSn }),
          params: { 6000: "3", 1101: "20", 6001: "95" },
        });
      const standalone = lockAt();
      standalone.applyParams({ 6001: "94" });
      standalone.applyParams({ 1101: "20" });
      expect(standalone.getProperties().battery.value).toBe(94);
      const behind = lockAt("T8010K0000000000");
      behind.applyParams({ 1101: "21" });
      expect(behind.getProperties().battery.value).toBe(21);
    });

    it("ignores stale 1101 after a standalone lock first reports 6001 over realtime", () => {
      const record = { model: "T85L0", params: { 6000: "3", 1101: "10" } };
      const dev = Device.fromRecord("T85L0K0000000000", record);
      const dpParams = { 6001: "94" };
      dev.reresolve({ ...record, dpParams });
      dev.applyParams(dpParams);
      dev.applyParams(record.params);
      expect(dev.getProperties().battery.value).toBe(94);
    });

    it("detects lock capability when a device reports param 6000", () => {
      const dev = Device.fromRecord("T8500K0000000000", {
        model: "T8500",
        params: {
          6000: "4",
        },
      });
      expect(dev.capabilities).toContain("lock");
    });
  });
});

describe("lock capability — keypad passcodes", () => {
  const c33Ctx: CommandContext = {
    ...mqttCtx,
    deviceType: DeviceType.LOCK_85L0,
    model: "T85L0",
    serial: "T85L0K0000000000",
  };
  const answer = (status: number, a1?: string): Ff09Reply => ({
    status,
    fields: new Map(a1 ? [[0xa1, Buffer.from(a1, "hex")]] : []),
    run: a1 ? [{ tag: 0xa1, value: Buffer.from(a1, "hex") }] : [],
  });
  const s3Ctx: CommandContext = {
    ...c33Ctx,
    deviceType: DeviceType.LOCK_85V0,
    model: "T85V0",
    serial: "T85V0K0000000000",
  };
  const NEW_YORK = "EST5EDT,M3.2.0,M11.1.0|1.1159";
  const keypad = (
    reply: Ff09Reply | ((code: number) => Promise<Ff09Reply>),
    timezone?: string,
    ctx: CommandContext = c33Ctx,
  ) => {
    const order: string[] = [];
    const deviceUsers: DeviceUserDirectory = {
      addUser: vi.fn(async () => (order.push("addUser"), "0007")),
      savePassword: vi.fn(async () => void order.push("savePassword")),
      deleteUser: vi.fn(async () => void order.push("deleteUser")),
    };
    const ff09Settings: Ff09SettingsReader = {
      getAutoLockState: vi.fn(),
      exchange: vi.fn(
        async (code: number) => (order.push("exchange"), typeof reply === "function" ? reply(code) : reply),
      ),
    };
    const { acts } = bind<LockActions>("lock", { ...ctx, deviceTimezone: timezone }, { ff09Settings, deviceUsers });
    return { acts, deviceUsers, ff09Settings, order };
  };

  it("creates the cloud user, sends the lock the code under its short id, then records the code", async () => {
    const { acts, deviceUsers, ff09Settings, order } = keypad(answer(0, "000c"));

    await expect(acts.addPasscode!("Guest", "13572468")).resolves.toEqual({ shortUserId: "0007", passwordId: "000C" });
    expect(order).toEqual(["addUser", "exchange", "savePassword"]);
    expect(deviceUsers.addUser).toHaveBeenCalledWith("Guest");
    const [code, apiCommand, fields] = vi.mocked(ff09Settings.exchange!).mock.calls[0]!;
    expect([code, apiCommand]).toEqual([0x24, 6002]);
    expect(fields.map((f) => f.toString("hex"))).toEqual([
      Buffer.from("13572468").toString("hex"),
      "04",
      "00000000",
      "ffffffff",
      "7f",
      "0000",
      "ffff",
      "00",
      Buffer.from("Guest").toString("hex"),
      "0007",
      "00",
    ]);
    expect(deviceUsers.savePassword).toHaveBeenCalledWith(
      "0007",
      "000C",
      JSON.stringify({
        startDate: 0,
        endDate: -1,
        timePeriodNum: 1,
        timePeriods: [{ periodic: 127, startTime: "0:0", endTime: "-1:-1" }],
      }),
    );
  });

  it("adds a time span with its dates and times on the lock's clock, and records its days on that clock", async () => {
    const { acts, deviceUsers, ff09Settings } = keypad(answer(0, "000c"), NEW_YORK);

    await acts.addPasscode!("Guest", "13572468", { starts: "2026-12-01T10:00", ends: "2026-12-02T10:30" });
    const fields = vi.mocked(ff09Settings.exchange!).mock.calls[0]![2].map((f) => f.toString("hex"));
    expect(fields.slice(2, 7)).toEqual(["ea070c01", "ea070c02", "ff", "0a00", "0a1e"]);
    expect(fields[10]).toBe("02");
    expect(deviceUsers.savePassword).toHaveBeenCalledWith(
      "0007",
      "000C",
      JSON.stringify({
        startDate: 1796101200,
        endDate: 1796273999,
        timePeriodNum: 1,
        timePeriods: [{ periodic: 255, startTime: "10:00", endTime: "10:30" }],
      }),
    );
  });

  it.each([
    [NEW_YORK, "2026-03-01T09:30", "2026-03-20T17:45", 1772341200, 1774065599],
    ["AEST-10AEDT,M10.1.0,M4.1.0/3|1.1348", "2027-01-15T08:00", "2027-04-10T12:00", 1799931600, 1807365599],
    ["IST-5:30|1.1241", "2026-07-04T08:00", "2026-07-05T20:00", 1783103400, 1783276199],
  ])("records a span's days on the lock's clock %s", async (timezone, starts, ends, startDate, endDate) => {
    const { acts, deviceUsers } = keypad(answer(0, "000c"), timezone);

    await acts.addPasscode!("Guest", "13572468", { starts, ends });
    expect(JSON.parse(vi.mocked(deviceUsers.savePassword).mock.calls[0]![2])).toMatchObject({ startDate, endDate });
  });

  it("records an S3's code as the frame's window in hex, with no zone needed", async () => {
    const permanent = keypad(answer(0, "000c"), undefined, s3Ctx);
    await permanent.acts.addPasscode!("Guest", "13572468");
    expect(vi.mocked(permanent.deviceUsers.savePassword).mock.calls[0]![2]).toBe(
      JSON.stringify({ startDay: "00000000", endDay: "FFFFFFFF", week: "FF", startTime: "0000", endTime: "FFFF" }),
    );

    const span = keypad(answer(0, "000c"), undefined, s3Ctx);
    await span.acts.addPasscode!("Guest", "13572468", { starts: "2026-11-10T10:00", ends: "2026-12-10T09:00" });
    const fields = vi.mocked(span.ff09Settings.exchange!).mock.calls[0]![2].map((f) => f.toString("hex"));
    expect(fields.slice(2, 7)).toEqual(["ea070b0a", "ea070c0a", "ff", "0a00", "0900"]);
    expect(fields[10]).toBe("02");
    expect(vi.mocked(span.deviceUsers.savePassword).mock.calls[0]![2]).toBe(
      JSON.stringify({ startDay: "EA070B0A", endDay: "EA070C0A", week: "FF", startTime: "0A00", endTime: "0900" }),
    );
  });

  it("adds a Repeated Entry on its weekdays all day, and records its weekday byte and days on the lock's clock", async () => {
    const { acts, deviceUsers, ff09Settings } = keypad(answer(0, "000c"), NEW_YORK);

    const days = ["monday", "wednesday", "friday"] as const;
    await acts.addPasscode!("Guest", "13572468", { starts: "2026-12-01", ends: "2026-12-31", days });
    const fields = vi.mocked(ff09Settings.exchange!).mock.calls[0]![2].map((f) => f.toString("hex"));
    expect([fields[1], ...fields.slice(2, 8), fields[10]]).toEqual([
      "04",
      "ea070c01",
      "ea070c1f",
      "aa",
      "0000",
      "ffff",
      "00",
      "01",
    ]);
    expect(deviceUsers.savePassword).toHaveBeenCalledWith(
      "0007",
      "000C",
      JSON.stringify({
        startDate: 1796101200,
        endDate: 1798779599,
        timePeriodNum: 1,
        timePeriods: [{ periodic: 170, startTime: "0:0", endTime: "-1:-1" }],
      }),
    );
  });

  it("adds a One-Time code as user type 5, single use, and records it unbounded; an S3's starts today on its clock", async () => {
    const c33 = keypad(answer(0, "000c"));
    await c33.acts.addPasscode!("Guest", "13572468", { once: true });
    const fields = vi.mocked(c33.ff09Settings.exchange!).mock.calls[0]![2].map((f) => f.toString("hex"));
    expect([fields[1], ...fields.slice(2, 8), fields[10]]).toEqual([
      "05",
      "00000000",
      "ffffffff",
      "ff",
      "0000",
      "ffff",
      "01",
      "00",
    ]);
    expect(JSON.parse(vi.mocked(c33.deviceUsers.savePassword).mock.calls[0]![2])).toMatchObject({
      startDate: 0,
      endDate: -1,
    });

    vi.useFakeTimers({ now: Date.parse("2026-12-21T03:00:00Z"), toFake: ["Date"] });
    try {
      const s3 = keypad(answer(0, "000c"), NEW_YORK, s3Ctx);
      await s3.acts.addPasscode!("Guest", "13572468", { once: true });
      expect(vi.mocked(s3.ff09Settings.exchange!).mock.calls[0]![2][2]!.toString("hex")).toBe("ea070c14");
      expect(vi.mocked(s3.deviceUsers.savePassword).mock.calls[0]![2]).toBe(
        JSON.stringify({ startDay: "EA070C14", endDay: "FFFFFFFF", week: "FF", startTime: "0000", endTime: "FFFF" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts an S3 One-Time code today even when en-CA formats in another order", async () => {
    const RealDateTimeFormat = Intl.DateTimeFormat;
    Intl.DateTimeFormat = function (locales, options) {
      return new RealDateTimeFormat(locales === "en-CA" ? "en-US" : locales, options);
    } as typeof Intl.DateTimeFormat;
    vi.useFakeTimers({ now: Date.parse("2026-12-21T03:00:00Z"), toFake: ["Date"] });
    try {
      const s3 = keypad(answer(0, "000c"), NEW_YORK, s3Ctx);
      await s3.acts.addPasscode!("Guest", "13572468", { once: true });
      expect(vi.mocked(s3.ff09Settings.exchange!).mock.calls[0]![2][2]!.toString("hex")).toBe("ea070c14");
      expect(vi.mocked(s3.deviceUsers.savePassword).mock.calls[0]![2]).toBe(
        JSON.stringify({ startDay: "EA070C14", endDay: "FFFFFFFF", week: "FF", startTime: "0000", endTime: "FFFF" }),
      );
    } finally {
      Intl.DateTimeFormat = RealDateTimeFormat;
      vi.useRealTimers();
    }
  });

  it("sends nothing for a repeated entry it cannot send, or an S3 One-Time code with no zone", async () => {
    const { acts, order } = keypad(answer(0, "000c"), NEW_YORK);
    for (const entry of [
      { starts: "2026-12-31", ends: "2026-12-01", days: ["monday"] },
      { starts: "2026-02-30", ends: "2026-03-01", days: ["monday"] },
      { starts: "2026-12-01T00:00", ends: "2026-12-31", days: ["monday"] },
      { starts: "2026-12-01", ends: "2026-12-31", days: [] },
      { starts: "2026-12-01", ends: "2026-12-31", days: ["Monday"] },
    ]) {
      await expect(acts.addPasscode!("Guest", "1357", entry as never)).rejects.toThrow(/not a repeated entry/);
    }
    expect(order).toEqual([]);

    const noZone = keypad(answer(0, "000c"), undefined, s3Ctx);
    await expect(noZone.acts.addPasscode!("Guest", "1357", { once: true })).rejects.toThrow(/zone/);
    expect(noZone.order).toEqual([]);
  });

  it("names the cloud user a refusal leaves, and sends nothing for a code or span it cannot send", async () => {
    const refused = keypad(answer(17));
    await expect(refused.acts.addPasscode!("Guest", "13572468")).rejects.toThrow(
      "device result 17 (cloud user 0007 remains)",
    );
    expect(refused.deviceUsers.savePassword).not.toHaveBeenCalled();

    const typo = keypad(answer(0, "0007"), NEW_YORK);
    await expect(typo.acts.addPasscode!("Guest", "12a4")).rejects.toThrow(/digits only/);
    for (const [starts, ends] of [
      ["2026-12-02T10:00", "2026-12-01T10:00"],
      ["2026-02-30T10:00", "2026-03-01T10:00"],
      ["2026-12-01 10:00", "2026-12-02T10:00"],
      ["2026-12-01", "2026-12-02T10:00"],
      ["2026-12-01T10:00", "2026-12-02T10:00:00"],
    ]) {
      await expect(typo.acts.addPasscode!("Guest", "1357", { starts: starts!, ends: ends! })).rejects.toThrow(
        /not a time span/,
      );
    }
    expect(typo.order).toEqual([]);

    const noZone = keypad(answer(0, "0007"));
    const span = { starts: "2026-12-01T10:00", ends: "2026-12-02T10:00" };
    await expect(noZone.acts.addPasscode!("Guest", "1357", span)).rejects.toThrow(/zone/);
    expect(noZone.order).toEqual([]);
  });

  it("rejects an add the lock did not answer without querying it, keeping the cloud user", async () => {
    const lost = keypad(() => Promise.reject(new Error("no ff09 0x24 reply")));
    await expect(lost.acts.addPasscode!("Guest", "13572468")).rejects.toThrow(
      "no ff09 0x24 reply; the lock may hold the code (cloud user 0007 remains)",
    );
    expect(lost.order).toEqual(["addUser", "exchange"]);
  });

  it("is present only on a C33, C30, C220 or S3 bound to the cloud's users and an ff09 exchange", () => {
    const { ff09Settings, deviceUsers } = keypad(answer(0));
    const { exchange: _exchange, ...readOnly } = ff09Settings;
    const has = (ctx: CommandContext, deps: Parameters<typeof bind>[2]) =>
      "addPasscode" in bind<LockActions>("lock", ctx, deps).acts;

    expect(has(c33Ctx, { ff09Settings, deviceUsers })).toBe(true);
    expect(has({ ...mqttCtx, deviceType: DeviceType.LOCK_85D0 }, { ff09Settings, deviceUsers })).toBe(true);
    expect(has(mqttCtx, { ff09Settings, deviceUsers })).toBe(false);
    expect(has(s3Ctx, { ff09Settings, deviceUsers })).toBe(true);
    expect(has({ ...c33Ctx, deviceType: DeviceType.LOCK_8506, model: "T8506" }, { ff09Settings, deviceUsers })).toBe(
      true,
    );
    expect(has(c33Ctx, { ff09Settings })).toBe(false);
    expect(has(c33Ctx, { ff09Settings: readOnly, deviceUsers })).toBe(false);
  });

  /**
   * One listed entry as the lock sends it: credential type (`02` a code), user type, password id, window `a4`–`a8`,
   * name, short user id, single-use flag and validity.
   */
  const listed = (
    userType: string,
    [passwordId, shortUserId]: [string, string],
    window: string[],
    name: string,
    { once = "00", validity, credential = "02" }: { once?: string; validity?: string; credential?: string } = {},
  ) =>
    [
      [0xa1, credential],
      [0xa2, userType],
      [0xa3, passwordId],
      ...window.map((v, i) => [0xa4 + i, v] as const),
      [0xa9, Buffer.from(name).toString("hex")],
      [0xaa, shortUserId],
      [0xab, once],
      [0xac, "01"],
      ...(validity ? [[0xad, validity] as const] : []),
    ].map(([tag, hex]) => ({ tag: tag as number, value: Buffer.from(hex as string, "hex") }));
  const page = (status: number, ...entries: Ff09Reply["run"][]): Ff09Reply => ({
    status,
    fields: new Map(),
    run: entries.flat(),
  });
  const pages = (...replies: Ff09Reply[]) => keypad(async () => replies.shift()!);
  const ALWAYS = ["00000000", "ffffffff", "ff", "0000", "ffff"];
  const own = listed("01", ["0000", "0000"], ALWAYS, "Owner");
  const cleaner = listed("04", ["0007", "0003"], ALWAYS, "Cleaner");
  const fingerprint = listed("01", ["0000", "0000"], ALWAYS, "Finger", { credential: "01" });

  it("lists every code the lock holds under its own ids, each window as addPasscode takes it", async () => {
    const { acts, ff09Settings, order } = keypad(
      page(
        5,
        own,
        listed("04", ["0007", "0003"], ["00000000", "ffffffff", "7f", "0000", "ffff"], "Cleaner"),
        listed("04", ["000a", "0004"], ["ea070c01", "ea070c04", "ff", "0f00", "0b1e"], "Guést", { validity: "02" }),
        listed("04", ["000b", "0005"], ["ea070c01", "eb07021c", "aa", "0000", "ffff"], "Staff", { validity: "01" }),
        listed("05", ["000c", "0006"], ["ea070c01", "ffffffff", "ff", "0000", "ffff"], "Courier", { once: "01" }),
      ),
    );

    await expect(acts.listPasscodes!()).resolves.toEqual([
      { shortUserId: "0000", passwordId: "0000", name: "Owner" },
      { shortUserId: "0003", passwordId: "0007", name: "Cleaner" },
      {
        shortUserId: "0004",
        passwordId: "000A",
        name: "Guést",
        when: { starts: "2026-12-01T15:00", ends: "2026-12-04T11:30" },
      },
      {
        shortUserId: "0005",
        passwordId: "000B",
        name: "Staff",
        when: { starts: "2026-12-01", ends: "2027-02-28", days: ["monday", "wednesday", "friday"] },
      },
      { shortUserId: "0006", passwordId: "000C", name: "Courier", when: { once: true } },
    ]);
    expect(ff09Settings.exchange).toHaveBeenCalledExactlyOnceWith(0x2c, 6007, [Buffer.from([0])]);
    expect(order).toEqual(["exchange"]);
  });

  it.each([
    [
      "a time span",
      ["ea070c1c", "ea070c1d", "ff", "0e32", "0e33"],
      { starts: "2026-12-28T14:50", ends: "2026-12-29T14:51" },
    ],
    [
      "a repeated entry on some weekdays",
      ["ea070c1c", "eb07011b", "be", "0000", "ffff"],
      { starts: "2026-12-28", ends: "2027-01-27", days: ["monday", "tuesday", "wednesday", "thursday", "friday"] },
    ],
    [
      "a repeated entry on all seven days",
      ["ea070c1c", "eb07011b", "ff", "0000", "ffff"],
      {
        starts: "2026-12-28",
        ends: "2027-01-27",
        days: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
      },
    ],
  ])("lists %s a C30 reports without a validity", async (_, window, when) => {
    const { acts } = keypad(page(5, own, listed("04", ["000a", "0004"], window, "Guest")));

    await expect(acts.listPasscodes!()).resolves.toEqual([
      { shortUserId: "0000", passwordId: "0000", name: "Owner" },
      { shortUserId: "0004", passwordId: "000A", name: "Guest", when },
    ]);
  });

  it("asks for the next page by the entries received so far, and lists the codes among them", async () => {
    const { acts, ff09Settings } = pages(page(0, own, fingerprint), page(5, cleaner));

    await expect(acts.listPasscodes!()).resolves.toEqual([
      { shortUserId: "0000", passwordId: "0000", name: "Owner" },
      { shortUserId: "0003", passwordId: "0007", name: "Cleaner" },
    ]);
    expect(vi.mocked(ff09Settings.exchange!).mock.calls).toEqual([
      [0x2c, 6007, [Buffer.from([0])]],
      [0x2c, 6007, [Buffer.from([2])]],
    ]);
  });

  it("ends the list on an empty last page", async () => {
    const { acts, ff09Settings } = pages(page(0, own), page(5));
    await expect(acts.listPasscodes!()).resolves.toHaveLength(1);
    expect(ff09Settings.exchange).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a refusal", [page(1)], "device result 1 after 0 entries"],
    ["a refused later page", [page(0, own), page(1)], "device result 1 after 1 entries"],
    ["a page that promises more and holds none", [page(0, own), page(0)], "device result 0 after 1 entries"],
  ])("rejects %s with its status rather than list a part", async (_, replies, message) => {
    await expect(pages(...replies).acts.listPasscodes!()).rejects.toThrow(`lock.listPasscodes: ${message}`);
  });

  it.each([
    ["an unknown validity", ["ea070c01", "ea070c04", "ff", "0f00", "0b1e"], "03"],
    ["a start date and no end, without a validity", ["ea070c01", "ffffffff", "7f", "0000", "ffff"], undefined],
    ["a time span on some weekdays only", ["ea070c01", "ea070c04", "aa", "0f00", "0b1e"], "02"],
    ["a repeated entry with hours", ["ea070c01", "ea070c04", "aa", "0f00", "0b1e"], "01"],
  ])("rejects a list holding %s rather than misstate the code's window", async (_, window, validity) => {
    const reply = page(5, own, listed("04", ["000a", "0004"], window, "Guest", { validity }));
    await expect(keypad(reply).acts.listPasscodes!()).rejects.toThrow(/code 000A has an unknown window ea070c01/);
  });

  it("rejects a list whose last code is cut short", async () => {
    await expect(keypad(page(5, own, cleaner.slice(0, 4))).acts.listPasscodes!()).rejects.toThrow(
      /carries no usable field/,
    );
  });

  it("offers listPasscodes on a C33, C30, C220 or S3 bound to an ff09 exchange, cloud users or not", () => {
    const { ff09Settings } = keypad(answer(0));
    const { exchange: _exchange, ...readOnly } = ff09Settings;
    const has = (deviceType: number, settings: Ff09SettingsReader) =>
      "listPasscodes" in bind<LockActions>("lock", { ...c33Ctx, deviceType }, { ff09Settings: settings }).acts;

    for (const type of [DeviceType.LOCK_85L0, DeviceType.LOCK_85D0, DeviceType.LOCK_8506, DeviceType.LOCK_85V0])
      expect(has(type, ff09Settings)).toBe(true);
    expect(has(mqttCtx.deviceType!, ff09Settings)).toBe(false);
    expect(has(DeviceType.LOCK_85L0, readOnly)).toBe(false);
  });

  it("changes a code with one frame under its password id, leaving the cloud as it is", async () => {
    const { acts, ff09Settings, order } = keypad(answer(0));

    await acts.changePasscode!("000a", "24681357");

    expect(ff09Settings.exchange).toHaveBeenCalledWith(0x26, 6014, [
      Buffer.from([0x00, 0x0a]),
      Buffer.from("24681357", "ascii"),
    ]);
    expect(order).toEqual(["exchange"]);
  });

  it("rejects a change the lock refuses, and sends nothing for a bad password id or a bad code", async () => {
    await expect(keypad(answer(5)).acts.changePasscode!("000a", "2468")).rejects.toThrow(
      "lock.changePasscode: device result 5",
    );

    const { acts, order } = keypad(answer(0));
    await expect(acts.changePasscode!("0a", "2468")).rejects.toThrow(/4 hex digits/);
    await expect(acts.changePasscode!("000a", "24a8")).rejects.toThrow(/digits only/);
    expect(order).toEqual([]);
  });

  it("deletes a user on the lock, then its cloud record", async () => {
    const { acts, deviceUsers, ff09Settings, order } = keypad(answer(0));

    await acts.deleteUser!("000a");

    expect(ff09Settings.exchange).toHaveBeenCalledWith(0x2d, 6004, [Buffer.from([0x00, 0x0a])]);
    expect(deviceUsers.deleteUser).toHaveBeenCalledWith("000a");
    expect(order).toEqual(["exchange", "deleteUser"]);
  });

  it("keeps the cloud record when the lock refuses, and sends nothing for a bad short id or the account's own", async () => {
    const refused = keypad(answer(5));
    await expect(refused.acts.deleteUser!("000a")).rejects.toThrow("lock.deleteUser: device result 5");
    expect(refused.deviceUsers.deleteUser).not.toHaveBeenCalled();

    const { acts, ff09Settings, deviceUsers } = keypad(answer(0));
    await expect(acts.deleteUser!("0a")).rejects.toThrow(/4 hex digits/);
    await expect(acts.deleteUser!(c33Ctx.shortUserId!)).rejects.toThrow(/account's own user/);
    expect(ff09Settings.exchange).not.toHaveBeenCalled();
    expect(deviceUsers.deleteUser).not.toHaveBeenCalled();
  });

  it("offers deleteUser on a C33, C30, C220 or S3 bound to the cloud's users and an ff09 exchange, once the account's own id is known", () => {
    const { ff09Settings, deviceUsers } = keypad(answer(0));
    const { exchange: _exchange, ...readOnly } = ff09Settings;
    const has = (ctx: CommandContext, deps: Parameters<typeof bind>[2]) =>
      "deleteUser" in bind<LockActions>("lock", ctx, deps).acts;

    expect(has(c33Ctx, { ff09Settings, deviceUsers })).toBe(true);
    expect(has({ ...c33Ctx, deviceType: DeviceType.LOCK_85D0, model: "T85D0" }, { ff09Settings, deviceUsers })).toBe(
      true,
    );
    expect(has({ ...c33Ctx, deviceType: DeviceType.LOCK_85V0, model: "T85V0" }, { ff09Settings, deviceUsers })).toBe(
      true,
    );
    expect(has({ ...c33Ctx, deviceType: DeviceType.LOCK_8506, model: "T8506" }, { ff09Settings, deviceUsers })).toBe(
      true,
    );
    expect(has(mqttCtx, { ff09Settings, deviceUsers })).toBe(false);
    expect(has({ ...c33Ctx, shortUserId: undefined }, { ff09Settings, deviceUsers })).toBe(false);
    expect(has(c33Ctx, { ff09Settings: readOnly, deviceUsers })).toBe(false);
  });
});

describe("lock capability — SmartDrop lid", () => {
  const things = parseThingsList({
    things_list: [{ profile: { product_code: "T8790" }, properties: [{ identifier: "smart_lock_onoff_status" }] }],
  }).T8790!;
  const record = { model: "T8790", deviceType: DeviceType.SMART_DROP, params: {}, things };
  const ctx: CommandContext = {
    channel: 0,
    codec: "camera",
    deviceType: DeviceType.SMART_DROP,
    paramIds: new Set(),
    hasP2p: true,
  };

  it("is a lock opened with the level-2 set-payload 2100, never locked", async () => {
    const sent: unknown[] = [];
    const dev = Device.fromRecord("T8790P0000000000", record);
    dev.bindActions(ctx, { dispatch: async (c) => void sent.push(c) });
    const lid = dev.lock!()!;
    await lid.unlock!();
    expect(sent).toEqual([
      {
        kind: "set-payload",
        cmd: 2100,
        payload: { isOpen: 1, userIndex: 0 },
        channel: 0,
        mValue3: 0,
      },
    ]);
    expect(lid.lock).toBeUndefined();
    expect(lid.setAutoLock).toBeUndefined();
    const ff09 = { getAutoLockState: vi.fn() } as unknown as Ff09SettingsReader;
    expect("getAutoLockState" in lockOf(ctx, ff09).acts).toBe(false);
  });

  it("reads no lid state: no wire seen on a standalone box fills it", () => {
    const dev = Device.fromRecord("T8790P0000000000", record);
    dev.bindActions(ctx, { dispatch: async () => {} });
    dev.applyParams({ 2105: "0" });
    expect(dev.lock!()!.locked).toBeUndefined();
    const lid = { source: "p2p-frame", stationSn: "T8790P0000000000", commandId: 1351, channel: 0 } as const;
    const evt = { cmd: 2108, payload: { evt: 2 } };
    expect(LOCK.decodeState!({ ...lid, deviceType: DeviceType.SMART_DROP, json: evt })).toBeNull();
  });

  it("is opened standalone only", () => {
    expect(lockOf({ ...ctx, stationSerial: "T8030P0000000000" }).acts.unlock).toBeUndefined();
  });
});

/**
 * The derived surface, pinned at COMPILE time. The honesty rule made type-level: an uncaptured wire is
 * declared but not installed, so a caller learns from the compiler — not a runtime rejection — which
 * settings are writable today.
 */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
declare const lk: LockActions;

const _locked: Exact<typeof lk.locked, boolean | undefined> = true;
const _battery: Exact<typeof lk.battery, number | undefined> = true;

// A read-only member gets no setter — `locked` has no confirmed write param.
const _noSetLocked: Exact<"setLocked" extends keyof LockActions ? true : false, false> = true;

// Native actuation is absent on unverified station routes.
const _lockRequired: Exact<undefined extends typeof lk.lock ? true : false, true> = true;
const _lockArgs: Exact<Parameters<NonNullable<typeof lk.lock>>, []> = true;

// A provider-backed member is optional (absent unbound) and keeps the provider's own signature.
// setAutoLock dispatches to the sink, not the ff09 reader, and is absent on the T8530 and on the classic
// Wi-Fi lock, which never takes the ff09 settings frame — family-gated, it lands optional.
const _autoLockRequired: Exact<undefined extends typeof lk.setAutoLock ? true : false, true> = true;
const _autoLockArgs: Exact<
  Parameters<NonNullable<typeof lk.setAutoLock>>,
  [
    boolean,
    (number | undefined)?,
    Pick<
      import("../../../core/contracts.js").AutoLockSnapshot,
      "isSchedule" | "scheduleStartTime" | "scheduleEndTime"
    >?,
  ]
> = true;
const _snapshot: Exact<
  ReturnType<NonNullable<typeof lk.getAutoLockState>>,
  Promise<import("../../../core/contracts.js").AutoLockSnapshot>
> = true;

// Present only where it is bound, so optional; it answers the cloud's ids for the new user and code.
const _passcode: Exact<
  typeof lk.addPasscode,
  | ((name: string, passcode: string, when?: KeypadValidity) => Promise<{ shortUserId: string; passwordId: string }>)
  | undefined
> = true;

export const _surfaceAssertions = [
  _locked,
  _battery,
  _noSetLocked,
  _lockRequired,
  _lockArgs,
  _autoLockRequired,
  _autoLockArgs,
  _snapshot,
  _passcode,
];

/** A T8531 that is its own station, or a T85D0: lock/unlock and auto-lock go through the lock's MQTT settings service. */
describe("lock capability — a lock that is its own station", () => {
  const own: CommandContext = { ...p2pCtx, model: "T8531", deviceType: DeviceType.LOCK_8531, homeBaseAttached: false };
  const service = { kind: "mqtt-dp", mqttCmdCode: 9, lockService: true, subVersion: 3, functionType: 2, encrypt: true };
  const fields = (c: unknown) =>
    (c as { fields: { tag: number; value: Buffer }[] }).fields.map((f) => [f.tag, f.value.toString("hex")]);

  it("sends lock/unlock as opcode 35 under apiCommand 6018, the user's name and short id after the operation", async () => {
    for (const ctx of [own, mqttCtx]) {
      const { acts, sent } = lockOf(ctx);
      await acts.lock!();
      await acts.unlock!();
      expect(sent[0]).toMatchObject({ ...service, cmdCode: 35, apiCommand: 6018, timeoutS: 20 });
      expect(fields(sent[0])).toEqual([
        [0xa3, "00"],
        [0xa4, Buffer.from("someone+tag").toString("hex")],
        [0xa5, "0003"],
      ]);
      expect(fields(sent[1])[0]).toEqual([0xa3, "01"]);
    }
  });

  it("writes auto-lock as its settings frame, re-sending the schedule, door-state check and, unless given, the delay", async () => {
    const { acts, sent } = lockOf(own);
    await acts.setAutoLock!(true);
    await acts.setAutoLock!(false, 60);
    expect(sent[0]).toMatchObject({
      ...service,
      cmdCode: 52,
      apiCommand: 6015,
      preserve: [0xa2, 0xa3, 0xa4, 0xa5, 0xb4],
    });
    expect(fields(sent[0])).toEqual([
      [0xa3, "00"],
      [0xa4, "01"],
    ]);
    expect(sent[1]).toMatchObject({ preserve: [Buffer.from("3c00", "hex"), 0xa3, 0xa4, 0xa5, 0xb4] });
    expect(fields(sent[1])).toEqual([
      [0xa3, "00"],
      [0xa4, "00"],
    ]);
  });

  it("writes the schedule flag, start and end [hour, minute] in the same frame, the delay and door-state check read", async () => {
    const { acts, sent } = lockOf(own);
    const at = (start: [number, number]) => ({
      isSchedule: true,
      scheduleStartTime: start,
      scheduleEndTime: [6, 30] as [number, number],
    });
    await acts.setAutoLock!(true, undefined, at([23, 0]));
    expect(sent[0]).toMatchObject({
      cmdCode: 52,
      apiCommand: 6015,
      preserve: [0xa2, Buffer.from([1]), Buffer.from([23, 0]), Buffer.from([6, 30]), 0xb4],
    });
    await expect(acts.setAutoLock!(true, 30, at([24, 0]))).rejects.toThrow();
    const { acts: hb } = lockOf({ ...own, homeBaseAttached: true, stationSerial: "T8030P0000000000" });
    await expect(hb.setAutoLock!(true, 30, at([23, 0]))).rejects.toThrow();
    expect(sent).toHaveLength(1);
  });
});
