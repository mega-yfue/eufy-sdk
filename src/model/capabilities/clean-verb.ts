import type { Command } from "../../core/contracts.js";
import { jsonObject } from "../../core/util.js";
import { isAiotVacuum } from "../device-family.js";
import { bundleEntry, thingWrite } from "./bundle.js";
import { method } from "./members.js";
import type { AvailabilityContext, CommandContext } from "./types.js";

/**
 * Whether the product's description sets the flag at `path` in `ecl_support_function`, whose default value is a
 * JSON string. `false` without a description.
 */
const supports = (ctx: AvailabilityContext, path: string): boolean =>
  path
    .split(".")
    .reduce<unknown>(
      (o, k) => (o as Record<string, unknown> | undefined)?.[k],
      jsonObject(ctx.things?.properties.ecl_support_function?.defaultValue),
    ) === true;

/**
 * A clean-line verb: `aiot`'s frame on the AIoT line, else the frame the product's settings bundle builds for
 * the `ecl_*` action `identifier` with `input`. Present on AIoT, and on Tuya where that bundle has a write for
 * it; with `flags`, only where the product's `ecl_support_function` sets one of them, as the app offers it.
 */
export function cleanVerb(
  aiot: (ctx: CommandContext) => Command,
  identifier: string,
  input: (ctx: CommandContext) => object,
  description: string,
  flags?: readonly string[],
) {
  return method(
    ({ ctx, sink }) =>
      async (): Promise<void> => {
        const command = isAiotVacuum(ctx) ? aiot(ctx) : thingWrite(identifier, JSON.stringify(input(ctx)), ctx);
        if (!command) throw new Error(`${identifier}: the bundle's frame takes an input this verb does not pass`);
        return sink.dispatch(command);
      },
    description,
    (ctx: CommandContext) =>
      (!flags || flags.some((flag) => supports(ctx, flag))) &&
      (isAiotVacuum(ctx) || !!bundleEntry(identifier, ctx)?.write),
  );
}
