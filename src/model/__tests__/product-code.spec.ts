import { describe, expect, it } from "vitest";
import { Device } from "../index.js";
import { parseThingsList } from "../capabilities/thing-description.js";

describe("a device_model with a suffix", () => {
  const params = { 1035: "1", 1142: "1" };
  const things = parseThingsList({
    things_list: [{ profile: { product_code: "T8113" }, properties: [{ identifier: "camera_on_off" }] }],
  }).T8113!;
  const cameraReads = (model: string) => {
    const dev = Device.fromRecord("T8113P0000000000", {
      model,
      deviceType: 87,
      stationSerial: "T8030P0000000000",
      params,
    } as never);
    dev.bindActions(
      {
        channel: 0,
        codec: "camera",
        model,
        deviceType: 87,
        stationSerial: "T8030P0000000000",
        paramIds: new Set([1035, 1142]),
        paramValue: (p: number) => (params as Record<number, string>)[p],
        things,
      } as never,
      { dispatch: async () => {} } as never,
    );
    return dev
      .describe()
      .details.find((c) => c.capability === "camera")
      ?.reads.map((r) => r.accessor);
  };

  it("reads its product's bundle members (T8113-Z as T8113)", () => {
    expect(cameraReads("T8113")).toContain("enabled");
    expect(cameraReads("T8113-Z")).toContain("enabled");
  });
});
