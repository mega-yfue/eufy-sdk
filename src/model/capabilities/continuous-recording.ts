import { isCameraCodec } from "./access.js";
import { bundled } from "./bundle.js";
import { propertiesOf, type Members, type Surface } from "./members.js";
import type { CapabilityModule } from "./types.js";

const SWITCH = bundled(["device_continuous_recording_switch"], 6010);

/**
 * A camera's own continuous recording switch.
 * @internal
 */
export const CONTINUOUS_RECORDING_MEMBERS = {
  /** `rtsp`'s `setRecordingMode` moves the same parameter as the second half of its pair. */
  enabled: {
    property: "continuousRecordingEnabled",
    type: "bool",
    kind: "boolean",
    ...SWITCH,
    description: "Continuous recording on/off. Setting the RTSP recording mode changes it too.",
  },
} as const satisfies Members;

/** The continuous recording switch of a camera whose product has one. */
export type ContinuousRecordingActions = Surface<typeof CONTINUOUS_RECORDING_MEMBERS>;

/** Only a camera whose product writes the switch owns the parameter; on others it keeps its plain name. */
export const CONTINUOUS_RECORDING: CapabilityModule = {
  capability: "continuous_recording",
  description: "Record continuously to the camera's or its station's storage.",
  members: CONTINUOUS_RECORDING_MEMBERS,
  properties: propertiesOf(CONTINUOUS_RECORDING_MEMBERS),
  detection: {
    detect: (rec, codec) => {
      const ctx = {
        codec,
        model: rec.model,
        stationSerial: rec.parentSn,
        things: rec.things,
        paramValue: (p: number) => rec.params?.[p],
      };
      return isCameraCodec(ctx) && SWITCH.available(ctx);
    },
  },
};
