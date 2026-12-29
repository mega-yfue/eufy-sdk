import { isCameraCodec } from "./access.js";
import { bundled, bundleTopology } from "./bundle.js";
import { propertiesOf, type Members, type Surface } from "./members.js";
import type { AvailabilityContext, CapabilityModule } from "./types.js";

const NVR_TYPE = bundled(["device_recording_type"], 6010, true);
const NVR_SCHEDULE = bundled(["device_continuous_recording_time"], 6011, true);

/** The recorder's own recording type, distinct from the NAS mode that shares the parameter. */
const nvrRecording = (ctx: AvailabilityContext) =>
  isCameraCodec(ctx) && bundleTopology(ctx) === "nvr" && NVR_TYPE.readAvailable(ctx);

/** A numeric recording code only when the report and the product's read agree. Boolean aliases do not qualify. */
const recordingCode = (setting: ReturnType<typeof bundled>) => (ctx: AvailabilityContext) => {
  const read = setting.coerceFor(ctx);
  return (raw: unknown) => {
    const code = read?.(raw);
    return typeof code === "number" && String(code) === String(raw) ? code : String(raw);
  };
};

/** Read-only recorder settings on an attached camera. */
const NVR_RECORDING_MEMBERS = {
  /** 2 and 3 select the recorder's mode. The 0 and 1 sent for NAS recording have no such meaning. */
  type: {
    property: "nvrRecordingType",
    param: NVR_TYPE.param,
    type: "enum",
    kind: "enum",
    enumValues: { 2: "Event-based", 3: "Continuous" },
    available: nvrRecording,
    coerceFor: recordingCode(NVR_TYPE),
    decode: (value, _codec, ctx) => (bundleTopology(ctx) === "nvr" && (value === 2 || value === 3) ? value : undefined),
    description: "Reported NVR recording type. Independent of RTSP recording mode.",
  },
  /** The saved schedule applies to continuous recording only. Its labels depend on the product. */
  schedule: {
    property: "continuousRecordingSchedule",
    param: NVR_SCHEDULE.param,
    type: "number",
    kind: "scalar",
    available: (ctx: AvailabilityContext) =>
      nvrRecording(ctx) && NVR_SCHEDULE.readAvailable(ctx) && !!NVR_SCHEDULE.enumValuesFor(ctx),
    enumValuesFor: NVR_SCHEDULE.enumValuesFor,
    coerceFor: recordingCode(NVR_SCHEDULE),
    decode: (value, _codec, ctx) =>
      bundleTopology(ctx) === "nvr" &&
      ctx.paramValue?.(NVR_TYPE.param) === "3" &&
      typeof value === "number" &&
      NVR_SCHEDULE.enumValuesFor(ctx)?.[value]
        ? value
        : undefined,
    description: "Saved continuous recording schedule, in the product's own values. Applies only in continuous mode.",
  },
} as const satisfies Members;

/** The recording type and continuous schedule reported by an NVR camera. */
export type NvrRecordingActions = Surface<typeof NVR_RECORDING_MEMBERS>;

/** Only an NVR camera whose product reads the recording type owns these parameters. */
export const NVR_RECORDING: CapabilityModule = {
  capability: "nvr_recording",
  description: "Recording settings of a camera on an NVR.",
  members: NVR_RECORDING_MEMBERS,
  properties: propertiesOf(NVR_RECORDING_MEMBERS),
  detection: {
    detect: (rec, codec) =>
      nvrRecording({
        codec,
        model: rec.model,
        stationSerial: rec.parentSn,
        things: rec.things,
        paramValue: (p) => rec.params?.[p],
      }),
  },
};
