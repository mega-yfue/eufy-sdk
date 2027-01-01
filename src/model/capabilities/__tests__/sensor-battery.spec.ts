import { describe, it, expect } from "vitest";
import { BATTERY } from "../battery.js";
import { Device } from "../../device.js";
import { propertiesOf } from "../members.js";
import { parseThingsList } from "../thing-description.js";
import type { AvailabilityContext } from "../types.js";
import type { Capability } from "../../types.js";

/**
 * A contact / motion sensor proves the `battery` capability from its level param (1101) like a camera,
 * but on a sensor 1101 is a non-cell sentinel, not a fuel gauge, and the sensor has none of the rest of
 * the camera power surface (charging, solar, working/record mode, cell health/temperature). So a sensor
 * must publish no camera battery property — not a bogus percentage, not a dozen `unknown` camera reads — while a
 * real battery camera keeps the full surface. It keeps the low-battery flag it does report, and the level
 * where its description lists `battery_value`.
 */
const published = (ctx: AvailabilityContext): number[] => propertiesOf(BATTERY.members!, ctx).map((p) => p.paramType);

const ctxOf = (codec?: AvailabilityContext["codec"]): AvailabilityContext =>
  ({ codec, capabilities: new Set<Capability>(["battery"]) }) as AvailabilityContext;

describe("battery capability on a sensor codec", () => {
  it("withholds every camera battery member on a sensor, and publishes its low-battery flag", () => {
    expect(published(ctxOf("sensor"))).toEqual([1552]);
  });

  it("reads the flag from the entry sensor's 1552 or the motion sensor's 1601", () => {
    expect(BATTERY.members!.batteryLow).toMatchObject({ param: 1552, readAliases: [{ paramType: 1601 }] });
    const entry = { codec: "sensor", capabilities: new Set<Capability>(["contact", "battery"]) } as AvailabilityContext;
    expect(propertiesOf(BATTERY.members!, entry)[0]?.readAliases).toEqual([]);
  });

  it("publishes the level on a sensor whose description lists battery_value, unless it lists battery_low_threshold", () => {
    const listing = (...ids: string[]) =>
      parseThingsList({
        things_list: [{ profile: { product_code: "T0000" }, properties: ids.map((identifier) => ({ identifier })) }],
      }).T0000!;
    const on = (...ids: string[]) => published({ ...ctxOf("sensor"), things: listing(...ids) });
    expect(on("sensor_is_low_power", "battery_value")).toEqual([1101, 1552]);
    expect(on("sensor_is_low_power", "battery_value", "battery_low_threshold")).toEqual([1552]);
    expect(on("sensor_is_low_power")).toEqual([1552]);
  });

  it("keeps the full battery surface on a camera (zero regression)", () => {
    const names = published(ctxOf("camera"));
    expect(names).toContain(1101); // the charge level
    expect(names.length).toBeGreaterThan(1);
  });

  it("an unknown codec publishes as before — fails open, like a record with no model", () => {
    expect(published(ctxOf(undefined))).toContain(1101);
  });
});

/**
 * The params an entry sensor (T8900) behind a HomeBase 3 reported to the cloud, verbatim except the
 * timestamps. It has no 1552, but it carries a 1601 of "1" last written months earlier. 1601 is the MOTION
 * sensor's low-battery flag, so reading it here showed the sensor's battery as low for good, while the app,
 * which reads 1552 for an entry sensor, showed it fine.
 */
const ENTRY_SENSOR_PARAMS = {
  "1101": "30",
  "1131": "1",
  "1141": "-81",
  "1225": "8",
  "1239": "12",
  "1507": "0",
  "1508": "14",
  "1550": "0",
  "1551": "1781192524",
  "1601": "1",
};

describe("batteryLow on a real sensor record", () => {
  const read = (model: string, params: Record<string, string>) =>
    Device.fromRecord("SN_SENSOR", { deviceType: 2, model, category: "eufy_security", params }).getProperties()
      .batteryLow?.value;

  it("does not read the motion sensor's 1601 on an entry sensor", () => {
    expect(read("T8900", ENTRY_SENSOR_PARAMS)).toBeUndefined();
  });

  it("reads an entry sensor's own 1552", () => {
    expect(read("T8900", { ...ENTRY_SENSOR_PARAMS, "1552": "1" })).toBe(true);
    expect(read("T8900", { ...ENTRY_SENSOR_PARAMS, "1552": "0" })).toBe(false);
  });

  it("still reads a motion sensor's 1601", () => {
    expect(read("T8910", { "1101": "30", "1601": "1" })).toBe(true);
    expect(read("T8910", { "1101": "30", "1601": "0" })).toBe(false);
  });
});
