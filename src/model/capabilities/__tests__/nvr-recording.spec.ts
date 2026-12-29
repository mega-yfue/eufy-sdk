import { Device } from "../../device.js";
import { buildCommand } from "../index.js";
import { parseThingsList } from "../thing-description.js";
import type { CommandContext } from "../types.js";

describe("NVR recording settings", () => {
  const stationSerial = "T8N00P0000000000";
  const device = (model: string, schedule: string[], params: Record<number, string>, parentSn = stationSerial) => {
    const description = parseThingsList({
      things_list: [
        {
          profile: { product_code: model },
          properties: [
            { identifier: "device_recording_type", data_type: { type: "int", specs: { defaultValue: "3" } } },
            {
              identifier: "device_continuous_recording_time",
              data_type: {
                type: "enum",
                specs: {
                  defaultValue: "0",
                  eunmList: schedule.map((m) => {
                    const [value, desc] = m.split("=");
                    return { value, associatedValue: value, desc };
                  }),
                },
              },
            },
          ],
        },
      ],
    })[model]!;
    const dev = Device.fromRecord(model + "P0000000000", { model, parentSn, params, things: description });
    const c: CommandContext = {
      model,
      codec: "camera",
      capabilities: new Set(dev.capabilities),
      channel: 2,
      stationSerial: parentSn,
      homeBaseAttached: true,
      things: description,
      paramIds: new Set(Object.keys(params).map(Number)),
    };
    dev.bindActions(c, { dispatch: async () => undefined });
    return { dev, settings: dev.nvrRecording?.(), c };
  };

  it.each([
    { model: "T8E00", options: ["0=Continuous", "2=Event-based", "3=No recording"], other: 2, invalid: 1 },
    { model: "T8P10", options: ["0=All time", "1=Scheduled"], other: 1, invalid: 2 },
  ])("reads $model's reported settings and keeps its own schedule labels", ({ model, options, other, invalid }) => {
    const { dev, settings, c } = device(model, options, { 6010: "3", 6011: "0" });
    expect(settings?.type).toBe(3);
    if (!settings) throw Error("missing recorder settings");
    expect(settings.schedule).toBe(0);
    expect(dev.getProperty("nvrRecordingType")?.value).toBe(3);
    expect(dev.getProperty("continuousRecordingSchedule")?.value).toBe(0);
    expect(dev.getProperty("pwList")).toBeUndefined();
    expect(dev.getProperty("statusInServer")).toBeUndefined();
    const schedule = dev.properties.find((p) => p.name === "continuousRecordingSchedule");
    expect(schedule?.enumValues).toEqual(Object.fromEntries(options.map((s) => s.split("="))));
    expect(schedule).toMatchObject({ kind: "enum", writable: false });
    expect("setType" in settings).toBe(false);
    expect("setSchedule" in settings).toBe(false);
    expect(buildCommand("nvrRecordingType", 2, c)).toBeUndefined();
    expect(buildCommand("continuousRecordingSchedule", other, c)).toBeUndefined();
    dev.applyParams({ 6011: other });
    expect(settings.schedule).toBe(other);
    dev.applyParams({ 6010: 2 });
    expect(settings.type).toBe(2);
    expect(settings.schedule).toBeUndefined();
    for (const value of [0, 1, 4, "", true, "03", "bad"]) {
      dev.applyParams({ 6010: value });
      expect(settings.type).toBeUndefined();
      expect(settings.schedule).toBeUndefined();
    }
    dev.applyParams({ 6010: "3" });
    expect(settings.schedule).toBe(other);
    for (const value of [invalid, 9, "", true, "00", "bad"]) {
      dev.applyParams({ 6011: value });
      expect(settings.schedule).toBeUndefined();
    }
  });

  it("stops reporting recorder settings when the same camera enters standalone mode", () => {
    const { dev, settings } = device("T8P10", ["0=All time", "1=Scheduled"], { 6010: "3", 6011: "0" });
    expect(settings?.type).toBe(3);
    dev.applyParams({ 6271: 1 });
    expect(settings?.type).toBeUndefined();
    expect(settings?.schedule).toBeUndefined();
    dev.applyParams({ 6271: 0, 6010: 2 });
    expect(settings?.type).toBe(2);
    expect(settings?.schedule).toBeUndefined();
  });

  it("uses a report for each setting and restricts both getters to the recorder topology", () => {
    const options = ["0=All time", "1=Scheduled"];
    const missing = device("T8P10", options, {});
    expect(Object.keys(missing.settings ?? {})).toEqual([]);
    const unlisted = Device.fromRecord("synthetic", {
      model: "T8P10",
      parentSn: stationSerial,
      params: { 6010: "3", 6011: "0" },
    });
    expect(unlisted.has("nvr_recording")).toBe(false);
    const saved = device("T8P10", options, { 6011: "0" });
    expect(saved.dev.thingValue("device_recording_type")).toBe("3");
    expect(saved.settings?.type).toBeUndefined();
    expect(saved.settings?.schedule).toBeUndefined();
    const only = device("T8P10", options, { 6010: "3" });
    expect(only.settings?.type).toBe(3);
    expect(only.settings?.schedule).toBeUndefined();
    const other = device("T8P10", options, { 6010: "3", 6011: "0" }, "T8010-synthetic");
    expect(other.dev.properties.some((p) => p.paramType === 6010 || p.paramType === 6011)).toBe(false);
    expect(other.settings).toBeUndefined();
    expect(other.dev.getProperty("pwList")).toBeDefined();
    expect(other.dev.getProperty("statusInServer")).toBeDefined();
    const standalone = device("T8P10", options, { 6010: "3", 6011: "0", 6271: "1" });
    expect(standalone.settings).toBeUndefined();
    const unnamed = device("T8P10", [], { 6010: "3", 6011: "0" });
    expect(unnamed.settings?.type).toBe(3);
    expect(unnamed.settings?.schedule).toBeUndefined();
  });
});
