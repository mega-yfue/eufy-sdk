import { afterEach, describe, expect, it, vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";
import { DeviceType } from "../../model/device-types.js";
import { parseThingsList } from "../../model/capabilities/thing-description.js";

afterEach(() => vi.restoreAllMocks());

/** A Video Doorbell E340 description listing its cell and the supply it reports on 6445. */
const E340 = parseThingsList({
  things_list: [
    {
      profile: { product_code: "T8214" },
      properties: [
        { identifier: "device_is_battery_device", data_type: { type: "int", specs: { defaultValue: "1" } } },
        { identifier: "battery_value" },
        { identifier: "device_power_supply_mode", data_type: { type: "int", specs: { defaultValue: "1" } } },
      ],
    },
  ],
}).T8214!;

/** A client whose device list holds one E340 reporting `supply` on 6445. */
function client(supply: string) {
  const eufy = new EufyMega({ email: "t@example.com", password: "x", autoRealtime: false });
  const internal = eufy as any;
  const sn = "T8214P0000000001";
  vi.spyOn(internal.registry, "list").mockReturnValue([
    {
      sn,
      model: "T8214",
      category: "eufy_security",
      params: { 1101: "90", 6445: supply },
      raw: { device_type: DeviceType.BATTERY_DOORBELL_PLUS_E340 },
    },
  ]);
  vi.spyOn(internal.registry, "thingsOf").mockReturnValue(E340);
  return { eufy, sn };
}

describe("powerTierOf", () => {
  it("answers wired for a doorbell reporting the mains supply, battery on its cell", () => {
    const wired = client('{"power_source":5}');
    expect(wired.eufy.powerTierOf(wired.sn)).toBe("wired");
    const cell = client('{"power_source":1}');
    expect(cell.eufy.powerTierOf(cell.sn)).toBe("battery");
  });

  it("answers undefined for a serial the device list does not hold", () => {
    const { eufy } = client('{"power_source":5}');
    expect(eufy.powerTierOf("T0000P0000000000")).toBeUndefined();
  });
});
