import { isCameraCodec } from "./access.js";
import { bundled, bundleTopology } from "./bundle.js";
import { propertiesOf, type Members, type Surface } from "./members.js";
import type { AvailabilityContext, CapabilityModule } from "./types.js";

const NVR_TYPE = bundled(["device_recording_type"], 6010, true);
const NVR_TIME = bundled(["device_continuous_recording_time"], 6011, true);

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

/**
 * Read-only recorder settings on an attached camera.
 * @internal
 */
export const NVR_RECORDING_MEMBERS = {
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
  /** The recorder reads the time selection independently of the recording mode. */
  whenToRecord: {
    property: "nvrWhenToRecord",
    param: NVR_TIME.param,
    type: "enum",
    kind: "enum",
    enumValues: { 0: "Always", 1: "Custom", 3: "Never" },
    available: (ctx: AvailabilityContext) => nvrRecording(ctx) && NVR_TIME.readAvailable(ctx),
    coerceFor: recordingCode(NVR_TIME),
    decode: (value, _codec, ctx) =>
      bundleTopology(ctx) === "nvr" && (value === 0 || value === 1 || value === 3) ? value : undefined,
    description: "When the recorder records. Custom selects a separate weekly schedule.",
  },
} as const satisfies Members;

/** Recording mode and time selection reported by a camera on an NVR. */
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
