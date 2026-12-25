import type { Command } from "../../core/contracts.js";
import { isAiotVacuum } from "../device-family.js";
import { bundleEntry, thingWrite } from "./bundle.js";
import { method } from "./members.js";
import type { AvailabilityContext, CommandContext } from "./types.js";

/**
 * Whether the product's description sets the flag at `path` in `ecl_support_function`, whose default value is a
 * JSON string. `false` without a description.
 */
function supports(ctx: AvailabilityContext, path: string): boolean {
  try {
    const functions: unknown = JSON.parse(ctx.things?.properties.ecl_support_function?.defaultValue ?? "{}");
    return path.split(".").reduce((o, k) => (o as Record<string, unknown> | undefined)?.[k], functions) === true;
  } catch {
    return false;
  }
}

/**
 * A clean-line verb: `aiot`'s frame on the AIoT line, else the frame the product's settings bundle builds for
 * the `ecl_*` action `identifier` with `input`. Present on AIoT, and on Tuya where that bundle has a write for
 * it; with `flags`, only where the product's `ecl_support_function` sets one of them, as the app offers it.
 */
export function cleanVerb(
  aiot: () => Command,
  identifier: string,
  input: () => object,
  description: string,
  flags?: readonly string[],
) {
  return method(
    ({ ctx, sink }) =>
      (): Promise<void> =>
        sink.dispatch(isAiotVacuum(ctx) ? aiot() : thingWrite(identifier, JSON.stringify(input()), ctx)!),
    description,
    (ctx: CommandContext) =>
      (!flags || flags.some((flag) => supports(ctx, flag))) &&
      (isAiotVacuum(ctx) || !!bundleEntry(identifier, ctx)?.write),
  );
}
