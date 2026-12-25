import type { Command } from "../../core/contracts.js";
import { isAiotVacuum } from "../device-family.js";
import { bundleEntry, thingWrite } from "./bundle.js";
import { method } from "./members.js";
import type { CommandContext } from "./types.js";

/**
 * A clean-line verb: `aiot`'s frame on the AIoT line, else the frame the product's settings bundle builds for
 * the `ecl_*` action `identifier` with `input`. Present on AIoT, and on Tuya where that bundle has a write for
 * it; with `dp`, only once the robot has reported that data point.
 */
export function cleanVerb(
  aiot: () => Command,
  identifier: string,
  input: () => object,
  description: string,
  dp?: number,
) {
  return method(
    ({ ctx, sink }) =>
      (): Promise<void> =>
        sink.dispatch(isAiotVacuum(ctx) ? aiot() : thingWrite(identifier, JSON.stringify(input()), ctx)!),
    description,
    (ctx: CommandContext) =>
      (dp === undefined || ctx.paramIds.has(dp)) && (isAiotVacuum(ctx) || !!bundleEntry(identifier, ctx)?.write),
  );
}
