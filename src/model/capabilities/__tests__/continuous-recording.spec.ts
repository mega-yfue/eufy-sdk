import { Device } from "../../device.js";
import { buildCommand } from "../index.js";
import { parseThingsList } from "../thing-description.js";
import type { Command } from "../../../core/contracts.js";
import type { CommandContext } from "../types.js";

describe("continuous recording switch", () => {
  const device = (model: string, params: Record<number, string>, parentSn?: string, listed = true) => {
    const things = parseThingsList({
      things_list: [
        {
          profile: { product_code: model },
          properties: listed
            ? [{ identifier: "device_continuous_recording_switch", data_type: { type: "bool", specs: {} } }]
            : [],
        },
      ],
    })[model]!;
    const dev = Device.fromRecord(`${model}P0000000000`, { model, parentSn, params, things });
    const c: CommandContext = {
      model,
      codec: "camera",
      capabilities: new Set(dev.capabilities),
      channel: 2,
      stationSerial: parentSn ?? `${model}P0000000000`,
      homeBaseAttached: !!parentSn,
      things,
      paramIds: new Set(Object.keys(params).map(Number)),
    };
    const sent: Command[] = [];
    dev.bindActions(c, { dispatch: async (cmd) => void sent.push(cmd) });
    return { dev, c, sent };
  };

  it.each([
    ["T8410", undefined],
    ["T8410", "T8030P0000000000"],
    ["T8410", "T8010P0000000000"],
    ["T8425", "T8030P0000000000"],
  ])("reads and writes 6010 on a %s with parent %s", async (model, parentSn) => {
    const { dev, c, sent } = device(model, { 6010: "0" }, parentSn);
    const recording = dev.continuousRecording!()!;
    expect(recording.enabled).toBe(false);
    dev.applyParams({ 6010: "1" });
    expect(recording.enabled).toBe(true);
    expect(dev.getProperty("continuousRecordingEnabled")?.value).toBe(true);
    await recording.setEnabled!(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "set-json", param: 6010, data: { enable: 1 }, channel: 2 });
    expect(buildCommand("continuousRecordingEnabled", false, c)).toMatchObject({ param: 6010, data: { enable: 0 } });
  });

  it("is absent where the product does not list it, leaving the reported value under its plain name", () => {
    const { dev, c } = device("T8410", { 6010: "1" }, undefined, false);
    expect(dev.has("continuous_recording")).toBe(false);
    expect(dev.getProperty("pwList")).toBeDefined();
    expect(buildCommand("continuousRecordingEnabled", true, c)).toBeUndefined();
  });
});
