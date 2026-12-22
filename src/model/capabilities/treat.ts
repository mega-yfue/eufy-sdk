import { DeviceType } from "../device-types.js";
import { propertiesOf, type Members, type Surface } from "./members.js";
import type { CapabilityModule } from "./types.js";

/** Time of the last toss, unix seconds. */
const LAST_TOSS = 8103;

/**
 * Every `treat` feature, declared once.
 *
 * Exported but NOT published: each entry states its wire id and its gate, which the reference site does not carry.
 * @internal
 */
export const TREAT_MEMBERS = {
  /** When the launcher last tossed, unix seconds. Two tosses between reads show as one change. */
  lastTossAt: {
    param: LAST_TOSS,
    type: "number",
    kind: "timestamp",
    description:
      "Time of the last treat toss, unix seconds (param 8103). Moves on every toss, whoever sent it; it cannot " +
      "count tosses closer together than one read.",
  },
} as const satisfies Members;

/** Bound treat launcher reads — the object returned by `dev.treat()`. */
export type TreatActions = Surface<typeof TREAT_MEMBERS>;

/**
 * `treat` — a dog camera's treat launcher. Detected by the last-toss param the launcher reports, or by the app's
 * dog-camera device type for a camera that has not tossed yet and so may not report it.
 */
export const TREAT: CapabilityModule = {
  capability: "treat",
  description: "Treat launcher on a dog camera: time of the last toss.",
  members: TREAT_MEMBERS,
  properties: propertiesOf(TREAT_MEMBERS),
  detection: { evidenceParams: [LAST_TOSS], deviceTypes: [DeviceType.DOG_CAMERA] },
};
