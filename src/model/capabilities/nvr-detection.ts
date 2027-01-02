/**
 * The detection rule of a PoE camera on an NVR, stored whole on param 1298: the detection types, the types that
 * notify, the camera's own switch and whether it follows the recorder's shared rule. A write replaces the rule, so
 * one changed field is sent with the others as last known.
 *
 * @module
 */

import { reflectCommand, type Command } from "../../core/contracts.js";
import { NVR_TYPES, thingWrite } from "./bundle.js";
import type { CommandContext } from "./types.js";

/** The param that holds the detection rule, or on other cameras the detection mask. */
export const AI_DETECT_TYPE = 1298;

/** A stored rule; fields beyond these are not sent. */
interface DetectionRule extends Record<string, unknown> {
  ai_detect_type: number;
}

/** Whether a camera keeps its detection settings as one rule: a PoE camera attached to an NVR. */
export const hasDetectionRule = (model: string | undefined, stationSerial: string | undefined): boolean =>
  /^(T8E00|T8P10)/.test(model ?? "") && /^T8N00/.test(stationSerial ?? "");

/** The types a mask holds whole, other bits dropped, as the app reads a mask. */
const typesIn = (mask: number): string[] =>
  Object.entries(NVR_TYPES).flatMap(([type, bits]) => ((mask & bits) === bits ? [type] : []));

/** The rule a raw 1298 value holds, `undefined` for a bare mask or any other shape. */
function parseRule(raw: string | undefined): DetectionRule | undefined {
  if (!raw?.trimStart().startsWith("{")) return undefined;
  try {
    const rule = JSON.parse(raw) as Record<string, unknown>;
    return Number.isInteger(rule.ai_detect_type) ? (rule as DetectionRule) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `params` as reported, a bare mask completed from the rule known before. After a write the cloud lists only the
 * mask for a while, so the fields it leaves out would be lost.
 */
export function keepDetectionRule<T extends Record<number, string>>(
  params: T,
  previous: (param: number) => string | undefined,
): T {
  const next = params[AI_DETECT_TYPE];
  const rule = next !== undefined && /^\d+$/.test(next) ? parseRule(previous(AI_DETECT_TYPE)) : undefined;
  return rule ? { ...params, [AI_DETECT_TYPE]: JSON.stringify({ ...rule, ai_detect_type: Number(next) }) } : params;
}

/**
 * The write of a camera's whole rule with a new detection mask, `undefined` for a mask that is not a sum of whole
 * types. Success leaves the rule as sent on {@link AI_DETECT_TYPE}.
 *
 * @throws When no complete rule is known, or the camera follows the recorder's shared rule, which its own types do
 * not change.
 */
export function detectionRuleWrite(mask: number, ctx: CommandContext): Command | undefined {
  const types = typesIn(mask);
  if (types.reduce((sum, type) => sum + NVR_TYPES[Number(type)]!, 0) !== mask) return undefined;
  const rule = parseRule(ctx.paramValue?.(AI_DETECT_TYPE));
  const [on, global, notify] = [rule?.ai_switch, rule?.ai_use_global, rule?.ai_notification].map((v) =>
    v === undefined || v === null || v === "" ? Number.NaN : Number(v),
  ) as [number, number, number];
  if (![on, global, notify].every(Number.isInteger))
    throw new Error(
      "aiDetectType: the camera's complete detection rule is not known, so a write could reset the rest of it",
    );
  if (global !== 0)
    throw new Error(
      "aiDetectType: the camera follows the recorder's shared detection rule, so its own types have no effect",
    );
  const input = {
    ai_detect_type: types.join(","),
    ai_switch: on,
    ai_use_global: global,
    ai_notification: typesIn(notify).join(","),
    channel: ctx.channel,
  };
  const command = thingWrite("device_motion_detection", JSON.stringify(input), ctx);
  if (command?.kind !== "set-payload") return undefined;
  const { transaction: _, ...sent } = command.payload as Record<string, unknown>;
  return reflectCommand(command, { param: AI_DETECT_TYPE, raw: JSON.stringify(sent) });
}
