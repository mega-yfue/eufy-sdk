import { DeviceType } from "../device-types.js";
import { setPayload } from "./access.js";
import { method, propertiesOf, type Members, type Surface } from "./members.js";
import type { CapabilityModule, CommandContext } from "./types.js";

/** Toss a treat: inner command of a `SET_PAYLOAD` (1350) envelope, `payload.value` the distance. */
const TOSS_CMD = 7001;

/** Time of the last toss, unix seconds. */
const LAST_TOSS = 8103;

/** The `payload.value` each toss distance is sent as. The device stores no distance. */
const TOSS_DISTANCES = { near: 1, middle: 2, far: 3 } as const;

/**
 * Offered on a dog camera that reports its last toss, on its own station: the topology the toss ran on. A camera on a
 * HomeBase is not offered it. The toss ran on a T7200 alone; a T7203, which shares the device type, is offered it
 * unverified once it reports 8103.
 */
const tosses = (ctx: CommandContext): boolean =>
  ctx.deviceType === DeviceType.DOG_CAMERA && ctx.paramIds.has(LAST_TOSS) && ctx.homeBaseAttached !== true;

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
  /**
   * Toss one treat. A `method` because the distance is an argument of the toss itself, not a stored setting. Sent
   * once as a `set-payload`; `answerMs` drops the resend on a result code, since a second send tosses a second treat.
   */
  toss: {
    ...method(
      ({ ctx, sink }) =>
        (distance: keyof typeof TOSS_DISTANCES): Promise<void> => {
          if (!Object.hasOwn(TOSS_DISTANCES, distance)) {
            return Promise.reject(new Error(`toss: ${String(distance)} is not one of near, middle, far`));
          }
          const payload = { value: TOSS_DISTANCES[distance] };
          return sink.dispatch(setPayload(TOSS_CMD, payload, ctx, undefined, undefined, 30_000));
        },
      "Toss one treat at the given distance, sent once and never resent; lastTossAt confirms the toss. Run on a " +
        "T7200 alone: another dog camera reporting its last toss is offered it unverified.",
      tosses,
    ),
    args: [
      {
        name: "distance",
        kind: "enum",
        values: Object.keys(TOSS_DISTANCES),
        description: "How far to toss: near, middle or far.",
      },
    ],
  },
} as const satisfies Members;

/** Bound treat launcher reads and controls — the object returned by `dev.treat()`. */
export type TreatActions = Surface<typeof TREAT_MEMBERS>;

/**
 * `treat` — a dog camera's treat launcher. Detected by the last-toss param the launcher reports, or by the app's
 * dog-camera device type for a camera that has not tossed yet and so may not report it.
 */
export const TREAT: CapabilityModule = {
  capability: "treat",
  description: "Treat launcher on a dog camera: toss a treat at a chosen distance; time of the last toss.",
  members: TREAT_MEMBERS,
  properties: propertiesOf(TREAT_MEMBERS),
  detection: { evidenceParams: [LAST_TOSS], deviceTypes: [DeviceType.DOG_CAMERA] },
};
