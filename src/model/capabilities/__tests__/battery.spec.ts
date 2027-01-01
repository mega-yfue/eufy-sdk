import {
  BATTERY,
  BATTERY_PARAM,
  CELL_PARAMS,
  PowerSource,
  type BatteryActions,
  type PowerSourceName,
} from "../battery.js";
import { buildCommand } from "../index.js";
import { propertiesOf } from "../members.js";
import type { AvailabilityContext } from "../types.js";
import { Device } from "../../device.js";
import { parseThingsList, type ThingDescription } from "../thing-description.js";
import { bind } from "./bind.js";
import type { CommandContext } from "../types.js";
import type { Capability } from "../../types.js";

/** A camera described without a battery flag, so on mains. */
const MAINS = parseThingsList({ things_list: [{ profile: { product_code: "T0000" }, properties: [] }] }).T0000!;
/** A camera whose `device_is_battery_device` defaults to true. */
const CELL = parseThingsList({
  things_list: [
    {
      profile: { product_code: "T0000" },
      properties: [
        { identifier: "device_is_battery_device", data_type: { type: "bool", specs: { defaultValue: "true" } } },
      ],
    },
  ],
}).T0000!;

/**
 * Product `code` described with the three working modes battery cameras list, UI 0/1/3 on wire 0/1/2, and the
 * `listed` identifiers beside.
 */
const MODES = (code: string, ...listed: string[]) =>
  parseThingsList({
    things_list: [
      {
        profile: { product_code: code },
        properties: [
          {
            identifier: "power_manager_mode",
            access_mode: "RW",
            data_type: {
              type: "ienum",
              specs: {
                eunmList: [
                  { value: "0", desc: "OPTIMAL_BATTERY_LIFE", associatedValue: "0" },
                  { value: "1", desc: "OPTIMAL_SURVEILLANCE", associatedValue: "1" },
                  { value: "3", desc: "CUSTOMIZE_RECORDING", associatedValue: "2" },
                ],
              },
            },
          },
          ...listed.map((identifier) => ({ identifier })),
        ],
      },
    ],
  })[code]!;

/**
 * A ctx for a fully-reporting battery camera. Every write is now gated on the device reporting the
 * param it reads back, so a bare `paramIds` resolves no command at all — which is the point: a T8900
 * entry sensor reports a level and nothing else, and must not be handed a power-source frame.
 */
const evidenced = (over: Partial<CommandContext> = {}): CommandContext => ({
  channel: 0,
  model: "T8140",
  codec: "camera",
  capabilities: new Set<Capability>(["battery"]),
  paramIds: new Set(BATTERY.properties.map((p) => p.paramType)),
  ...over,
});

describe("battery capability module", () => {
  it("exposes the PowerSource enum with the app's canonical values", () => {
    expect(PowerSource.Battery).toBe("battery");
    expect(PowerSource.ExternalSolarPanel).toBe("external");
  });

  it("declares the capability + schema", () => {
    expect(BATTERY.capability).toBe("battery");
    expect(BATTERY.properties.map((p) => p.name)).toEqual([
      "battery",
      "charging",
      "powerSource",
      "workingMode",
      "recordDuration",
      "recordInterval",
      "recordAutoStop",
      "batteryTemperature",
      "batteryHealth",
      "solarIntensity",
      "solarConnected24h",
      "batteryPowerStats",
      "cameraInfo",
      "batteryLow",
    ]);
  });

  it("proves battery via the reported battery-level param 1101", () => {
    expect(BATTERY.detection?.evidenceParams).toContain(1101);
  });

  it("names exactly seven cell params, pinned independently of the list itself", () => {
    // The one place duplication is right. Every other assertion here iterates CELL_PARAMS, so dropping
    // an entry drops its own check with it — and since `cellGated` applies the gate FROM that list, a
    // deletion would silently un-gate a read and stay green. A test that takes its expectation from the
    // thing under test proves nothing about it, so the expected set is written out.
    expect([...CELL_PARAMS].sort((a, b) => a - b)).toEqual(
      [1101, 1138, 1198, 2111, 3100, 6482, 1309].sort((a, b) => a - b),
    );
  });

  it("publishes NO physical-cell read on a mains camera, whichever sentinel it reports", () => {
    // A mains camera reports the whole family as sentinels, so gating the level alone left it a cell
    // temperature, a state of health and a solar harvest — on a device with no cell and, for the last
    // two, no panel to attach one to. The temperature is the one that showed: a constant 30 everywhere.
    //
    // Driven off CELL_PARAMS rather than a second list of names, because `cellGated` applies the gate
    // from exactly that list: naming them again here would test the copy instead of the thing.
    const published = (things: ThingDescription, model?: string) =>
      new Set(
        propertiesOf(BATTERY.members!, { codec: "camera", things, model } as AvailabilityContext).map(
          (p) => p.paramType,
        ),
      );

    for (const param of CELL_PARAMS) {
      expect(published(MAINS), `a mains camera still publishes ${param}`).not.toContain(param);
      expect(published(MAINS, "T8114"), `not from the model: ${param}`).not.toContain(param);
    }
    // The settings its description lists stay, which is the whole reason the capability remains attached;
    // one it does not list goes.
    const autoStop = {
      ...MAINS,
      properties: {
        ...MAINS.properties,
        motion_stop_end_early: {
          identifier: "motion_stop_end_early",
          accessMode: "RW",
          type: "bool",
          members: [],
          readConditions: [],
          availableConditions: [],
        },
      },
    } as ThingDescription;
    expect(published(autoStop)).toContain(BATTERY_PARAM.RECORD_AUTO_STOP);
    expect(published(MAINS)).not.toContain(BATTERY_PARAM.RECORD_DURATION);
    // A battery cam keeps every one of them, whatever its model.
    for (const param of CELL_PARAMS) expect(published(CELL, "T8410")).toContain(param);
  });

  it("fails OPEN: a device with no description keeps every cell read", () => {
    // No description hides nothing: a battery camera never loses its charge while its description is
    // still loading; a mains camera shows the sentinels for that one refresh.
    const published = (ctx: AvailabilityContext) =>
      new Set(propertiesOf(BATTERY.members!, ctx).map((p) => p.paramType));
    for (const param of CELL_PARAMS) {
      expect(published({} as AvailabilityContext), `no description should publish ${param}`).toContain(param);
      expect(published({ model: "T8410" } as AvailabilityContext)).toContain(param);
    }
  });

  it("gates the BINDER too, not just the published schema", () => {
    // `propertiesOf` is one projection; `bindMembers` makes its own `available` decision, and a caller
    // holding `dev.battery()` goes through that one. Covering only the schema would leave the surface a
    // caller actually touches unpinned — and it is the surface the original symptom was reported from.
    const ctx = (things: ThingDescription): CommandContext => ({
      channel: 0,
      model: "T8140",
      codec: "camera",
      capabilities: new Set<Capability>(["battery"]),
      paramIds: new Set(CELL_PARAMS.concat([BATTERY_PARAM.POWER_CHARGE, BATTERY_PARAM.WORKING_MODE])),
      things,
    });
    // Member names, not property names: the bound object is keyed by the table's own keys.
    const bound = (things: ThingDescription) =>
      Object.keys(bind<BatteryActions>("battery", ctx(things)).acts as object).sort();

    // Everything a mains camera binds, pinned whole rather than as absences — so a cell getter that
    // starts installing shows up here even if nobody thought to name it.
    expect(bound({ ...MODES("T8140"), productCode: "T8140" })).toEqual(["setWorkingMode", "workingMode"]);
    // And the same context on a battery cam binds the cell reads beside them.
    for (const name of ["level", "charging", "temperature", "health", "solarIntensity", "solarConnected24h"]) {
      expect(bound(CELL), `a battery camera lost ${name}`).toContain(name);
    }
  });

  it("withholds the reading from getProperty too, not just from the typed surface", () => {
    // The gate has to hold on the surface a host actually reads, and `propertiesOf` is not that surface.
    // `applyParams` names by precedence — curated spec, then the param dictionary — so dropping the
    // member leaves the value to be re-named by the dictionary. For 1101 and 1309 the dictionary name is
    // the SAME (`battery`, `solarIntensity`), which made the gate invisible to a caller: `getProperty`
    // answered 88 on a camera with no cell. The others came back under the dictionary's spelling
    // (`batteryTemp`, `devBatteryHealthyV2`, `solarPanelConnect24h`, `batteryPowerDatas`) — renamed,
    // not withheld.
    const params = { 1101: "88", 1138: "30", 1198: "95", 2111: "0", 1309: "7", 6482: "1", 3100: "{}", 1293: "0" };
    const of = (things: ThingDescription) =>
      Device.fromRecord("T0000P0000000000", {
        deviceType: 30,
        model: "T0000",
        category: "eufy_security",
        params,
        things,
      } as never);

    const mains = of(MAINS);
    for (const name of ["battery", "solarIntensity", "batteryTemperature", "batteryHealth", "batteryPowerStats"]) {
      expect(mains.getProperty(name), `a mains camera served ${name}`).toBeUndefined();
    }
    // Including under the dictionary's own spelling, which is the half that made this invisible.
    for (const name of ["batteryTemp", "devBatteryHealthyV2", "solarPanelConnect24h", "batteryPowerDatas"]) {
      expect(mains.getProperty(name), `a mains camera served ${name}`).toBeUndefined();
    }
    // Kept, not dropped: the graceful-unknown rule says the data survives, under a name claiming nothing.
    const keys = Object.keys(mains.getProperties()).sort();
    for (const param of CELL_PARAMS) expect(keys).toContain(`unknown_${param}`);

    // A battery camera is untouched, under the member's name.
    const cell = of(CELL);
    expect(cell.getProperty("battery")?.value).toBe(88);
    expect(cell.getProperty("solarIntensity")?.value).toBe(7);
    expect(Object.keys(cell.getProperties())).not.toContain("unknown_1101");
  });

  it.each([
    ["90", "0", 90, 90],
    ["0", "90", undefined, 90],
  ])("reads a battery health of %s then %s, skipping the 0", (first, second, before, after) => {
    const dev = Device.fromRecord("T0000P0000000000", {
      deviceType: 30,
      model: "T0000",
      category: "eufy_security",
      params: { 1101: "84", 1198: first },
      things: CELL,
    } as never);
    dev.bindActions(evidenced({ paramIds: new Set([1101, 1198]), things: CELL }), { dispatch: async () => undefined });
    expect(dev.battery?.()?.health).toBe(before);
    expect(dev.applyParams({ 1198: second })).toEqual(before === after ? [] : ["batteryHealth"]);
    expect(dev.battery?.()?.health).toBe(after);
    expect(dev.getProperty("batteryHealth")?.value).toBe(after);
  });

  it("gates the READS only — detection and the cell alerts are untouched, deliberately", () => {
    // The claim this guard makes is about what a device REPORTS, and it stops there. `evidenceParams`
    // still names 1101, so a mains camera reporting that sentinel still resolves as `battery` — which is
    // load-bearing: the capability owns the working-mode and recording settings it genuinely has, and
    // detecting it away would take those with it. The push events are the same shape: a station can still
    // deliver a low- or hot-cell alert for one of these models, and nothing here filters that.
    //
    // So the surface is honest and the plumbing is not yet. Pinned rather than fixed, because detaching
    // either would need evidence about what these models actually push, which nothing here has.
    expect(BATTERY.detection?.evidenceParams).toContain(BATTERY_PARAM.BATTERY);
    expect(BATTERY.events?.length).toBeGreaterThan(0);
  });

  it("writes recordAutoStop as an INVERTED station-scalar on the device channel (wire-verified T8170)", () => {
    const ctx = evidenced({ channel: 1 });
    // OFF ⇒ value 1, ON ⇒ value 0 (inverted); 132-byte station-scalar body (no channel word) on ch1.
    expect(buildCommand("recordAutoStop", false, ctx)).toEqual({
      kind: "p2p-station-scalar",
      stationAccount: true,
      cmd: BATTERY_PARAM.RECORD_AUTO_STOP,
      value: 1,
      channel: 1,
    });
    expect(buildCommand("recordAutoStop", true, ctx)).toEqual({
      kind: "p2p-station-scalar",
      stationAccount: true,
      cmd: BATTERY_PARAM.RECORD_AUTO_STOP,
      value: 0,
      channel: 1,
    });
  });

  it("writes recordDuration/recordInterval as station-scalars on the device channel (wire-verified T8170)", () => {
    const ctx = evidenced({ channel: 1 });
    expect(buildCommand("recordDuration", 70, ctx)).toEqual({
      kind: "p2p-station-scalar",
      stationAccount: true,
      cmd: BATTERY_PARAM.RECORD_DURATION,
      value: 70,
      channel: 1,
    });
    expect(buildCommand("recordInterval", 10, ctx)).toEqual({
      kind: "p2p-station-scalar",
      stationAccount: true,
      cmd: BATTERY_PARAM.RECORD_INTERVAL,
      value: 10,
      channel: 1,
    });
  });

  it("takes the working modes the description lists, written and read as the product's bundle does", async () => {
    const read = (things?: ThingDescription, value = 3) =>
      bind<BatteryActions>("battery", evidenced({ model: "T8170", things }), { read: () => ({ value }) }).acts;
    expect(read(MODES("T8170")).workingMode).toBe(3);
    expect(read(MODES("T8170"), 2).workingMode, "2 is not a listed mode").toBeUndefined();
    expect(Object.keys(read() as object), "no description, no working mode").not.toContain("workingMode");
    expect(buildCommand("workingMode", 3, evidenced({ channel: 6, model: "T8170", things: MODES("T8170") }))).toEqual({
      kind: "set-param",
      param: 1246,
      value: 2,
      channel: 6,
    });
    const t8214 = evidenced({ channel: 6, model: "T8214", things: { ...MODES("T8214"), productCode: "T8214" } });
    expect(buildCommand("workingMode", 0, t8214), "the doorbell numbers its modes differently").toMatchObject({
      param: 1246,
      value: 3,
    });
    const { acts, sent } = bind<BatteryActions>("battery", evidenced({ model: "T8124", things: MODES("T8124") }));
    await expect(acts.setWorkingMode!(2)).rejects.toThrow("workingMode: 2 is not a valid value");
    expect(sent).toEqual([]);
  });

  it("reads a powerSource outside Battery/External Solar Panel as undefined", () => {
    const read = (value: number) => bind<BatteryActions>("battery", evidenced(), { read: () => ({ value }) }).acts;
    expect(read(1).powerSource).toBe(1);
    expect(read(5).powerSource).toBeUndefined();
  });

  it("offers powerSource where the description lists power_charge_mode and the bundle sends a frame for it", () => {
    const described = (...ids: string[]) =>
      parseThingsList({
        things_list: [{ profile: { product_code: "T8140" }, properties: ids.map((identifier) => ({ identifier })) }],
      }).T8140!;
    const acts = (over: Partial<CommandContext>) =>
      Object.keys(bind<BatteryActions>("battery", evidenced(over)).acts as object);
    expect(acts({ things: described("power_charge_mode") })).toContain("setPowerSource");
    expect(acts({ things: described("power_source_mode") }), "reports 1293, lists none").not.toContain(
      "setPowerSource",
    );
    expect(acts({ model: "T8140" }), "no description").toContain("setPowerSource");
    expect(acts({ model: "T9000" }), "no description, no bundle frame").not.toContain("setPowerSource");
  });

  it("writes powerSource as the frame the product's bundle sends on its topology", () => {
    const at = (model: string, homeBaseAttached: boolean) =>
      evidenced({
        channel: 0,
        model,
        homeBaseAttached,
        ...(homeBaseAttached && { stationSerial: "T8010P0000000000" }),
        things: parseThingsList({
          things_list: [{ profile: { product_code: model }, properties: [{ identifier: "power_charge_mode" }] }],
        })[model],
      });
    const transaction = expect.any(String);
    const chargeMode = (charge_mode: number) => ({
      kind: "set-payload",
      cmd: 1293,
      payload: { charge_mode, transaction },
      channel: 0,
      mValue3: 0,
    });
    const enable = { kind: "set-json", param: 1293, data: { enable: 1, transaction }, channel: 0 };
    expect(buildCommand("powerSource", "external", at("T8140", false))).toEqual(chargeMode(1));
    expect(buildCommand("powerSource", "battery", at("T8140", false))).toEqual(chargeMode(0));
    for (const model of ["T8122", "T8124R", "T8174", "T8L60"]) {
      expect(buildCommand("powerSource", 1, at(model, false)), `${model} standalone`).toEqual(enable);
      expect(buildCommand("powerSource", 1, at(model, true)), `${model} attached`).toEqual(chargeMode(1));
    }
    expect(buildCommand("powerSource", 1, at("T8150", true))).toEqual(enable);
    for (const model of ["T8110", "T8119", "T814XS", "T8170E", "T8171", "T8180", "T8217"]) {
      const acts = Object.keys(bind<BatteryActions>("battery", at(model, true)).acts as object);
      expect(acts, `${model} probe carries no value`).not.toContain("setPowerSource");
    }
    const t9000 = Object.keys(bind<BatteryActions>("battery", at("T9000", false)).acts as object);
    expect(t9000, "lists it, builds no command").not.toContain("setPowerSource");
  });

  it("reads a v2 product's powerSource off the 6254 probe answer, -505 = Battery, as its bundle does", () => {
    const of = (model: string, probe: string) =>
      Device.fromRecord(`${model}P0000000000`, {
        deviceType: 30,
        model,
        category: "eufy_security",
        params: { 1101: "88", 1293: "1", 6254: probe },
      } as never).getProperty("powerSource")?.value;
    expect(of("T8171", "-505")).toBe(0);
    expect(of("T8171", "0")).toBe(1);
    expect(of("T8170", "-505"), 'its bundle builds PowerChargeModeParser("v2")').toBe(0);
    expect(of("T8140", "-505"), "everyone else keeps 1293").toBe(1);
  });

  /**
   * `powerSource`'s own lambda maps anything that isn't `"external"`/`1` onto charge_mode 0, so before
   * the domain was enforced for it, `5` dispatched a real frame that set the source to Battery — a
   * fire-and-forget write of a value the member's own message calls invalid, looking like success.
   */
  it("powerSource rejects a value outside its enum instead of writing a plausible-looking one", async () => {
    const ctx = evidenced({ channel: 6 });
    expect(() => buildCommand("powerSource", 5, ctx)).toThrow(
      /powerSource: 5 is not a valid value \(must be one of 0\/1\)/,
    );
    const { acts, sent } = bind<BatteryActions>("battery", ctx);
    await expect(acts.setPowerSource!(5)).rejects.toThrow(
      /powerSource: 5 is not a valid value \(must be one of 0\/1\)/,
    );
    expect(sent).toEqual([]);
  });

  /**
   * Read through the descriptors: a getter must not be INVOKED to be enumerated, and the setters are the
   * function-valued half. The getter list is every one the schema publishes, and neither unexposed param.
   */
  it("the bound object exposes the fluent dev.battery() setters that dispatch the decrypted wires", async () => {
    const things = MODES(
      "T8140",
      "power_charge_mode",
      "battery_value",
      "video_clip_length",
      "trigger_interval_time",
      "motion_stop_end_early",
    );
    const ctx = evidenced({ channel: 6, things });
    const { acts, sent } = bind<BatteryActions>("battery", ctx);
    const own = Object.getOwnPropertyDescriptors(acts);
    expect(
      Object.keys(own)
        .filter((k) => typeof own[k].value === "function")
        .sort(),
    ).toEqual(["setPowerSource", "setRecordAutoStop", "setRecordDuration", "setRecordInterval", "setWorkingMode"]);
    expect(Object.keys(own).filter((k) => own[k].get)).toEqual([
      "level",
      "charging",
      "powerSource",
      "workingMode",
      "recordDuration",
      "recordInterval",
      "recordAutoStop",
      "temperature",
      "health",
      "solarIntensity",
      "solarConnected24h",
    ]);
    await acts.setPowerSource!(PowerSource.ExternalSolarPanel);
    await acts.setWorkingMode!(0);
    expect(sent[0]).toEqual({
      kind: "set-payload",
      cmd: 1293,
      payload: { charge_mode: 1, transaction: expect.any(String) },
      channel: 6,
      mValue3: 0,
    });
    expect(sent[1]).toMatchObject({ kind: "set-param", param: 1246, value: 0, channel: 6 });
  });

  it("derives `charging` from BATTERY_STATUS (2111) as value ∉ {0,2} — matching the app decode", () => {
    const charging = BATTERY.properties.find((p) => p.name === "charging");
    expect(charging?.paramType).toBe(BATTERY_PARAM.BATTERY_STATUS);
    const decode = charging?.decode; // the member's ingest-time `coerce`, projected onto the schema
    expect(decode).toBeDefined();
    // 0 / 2 = not charging; anything else (e.g. 4 = solar-connected trickle) = charging.
    expect(decode!("0")).toBe(false);
    expect(decode!("2")).toBe(false);
    expect(decode!("4")).toBe(true);
    expect(decode!("1")).toBe(true);
  });
});

/**
 * The derived surface, pinned at COMPILE time — these assertions have no runtime half, which is the
 * point: what a developer sees in the editor is the same table the runtime installs from, and the two
 * cannot drift. Checked by `npm run typecheck`; a widened type fails the build here.
 */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
declare const bat: BatteryActions;

// A getter is optional (evidence-gated) and narrowed to what the member declares it is stored as.
const _level: Exact<typeof bat.level, number | undefined> = true;
const _charging: Exact<typeof bat.charging, boolean | undefined> = true;
const _recordAutoStop: Exact<typeof bat.recordAutoStop, boolean | undefined> = true;

// `accepts` widens the SETTER past the getter: a mode/source NAME as well as the index that is stored.
const _workingModeRead: Exact<typeof bat.workingMode, number | undefined> = true;
const _workingModeWrite: Exact<Parameters<NonNullable<typeof bat.setWorkingMode>>[0], number> = true;
const _powerSourceWrite: Exact<Parameters<NonNullable<typeof bat.setPowerSource>>[0], PowerSourceName | number> = true;

// Every write is evidence-gated, so every setter is OPTIONAL — a caller is made to check.
const _setClipOptional: Exact<undefined extends typeof bat.setRecordDuration ? true : false, true> = true;
const _setWorkingOptional: Exact<undefined extends typeof bat.setWorkingMode ? true : false, true> = true;

// Read-only members get no setter.
const _noSetLevel: Exact<"setLevel" extends keyof BatteryActions ? true : false, false> = true;
const _noSetCharging: Exact<"setCharging" extends keyof BatteryActions ? true : false, false> = true;

// Reported but unexposed: in the schema, reachable via getProperty, NOT on the typed surface. 1103 is
// pinned here by both names it has carried.
const _noCameraInfo: Exact<"cameraInfo" extends keyof BatteryActions ? true : false, false> = true;
const _noPowerStats: Exact<"batteryPowerStats" extends keyof BatteryActions ? true : false, false> = true;
// A sensor's low-battery flag: present only on the `sensor` codec, so optional on the surface.
const _batteryLow: Exact<undefined extends typeof bat.batteryLow ? true : false, true> = true;

export const _surfaceAssertions = [
  _level,
  _charging,
  _recordAutoStop,
  _workingModeRead,
  _workingModeWrite,
  _powerSourceWrite,
  _setClipOptional,
  _setWorkingOptional,
  _noSetLevel,
  _noSetCharging,
  _noCameraInfo,
  _noPowerStats,
  _batteryLow,
];

describe("battery health", () => {
  const health = (params: Record<number, string>) =>
    Device.fromRecord("T0000P0000000000", {
      deviceType: 30,
      model: "T0000",
      category: "eufy_security",
      params: { 1101: "88", ...params },
      things: CELL,
    } as never).getProperty("batteryHealth")?.value;

  it("reads 1314 on a device that reports it and never 1198", () => {
    expect(health({ 1314: "87" })).toBe(87);
  });

  it("keeps a 0 on 1314, which the app's v1 reader stores, where a 0 on 1198 is skipped", () => {
    expect(health({ 1314: "0" })).toBe(0);
  });
});
