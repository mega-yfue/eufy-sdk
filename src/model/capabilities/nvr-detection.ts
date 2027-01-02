/**
 * The detection rule of a PoE camera on an NVR, stored whole on param 1298: the detection types, the types that
 * notify, the camera's own switch and whether it follows the recorder's shared rule. A write replaces the rule, so
 * one changed field is sent with the others as last known.
 *
 * @module
 */

/** The bits of each detection type, as the app's `doMotionDetectionTypeToCMDValue_NVR_V2` sums them. */
const TYPE_BITS = [0x30000, 0x3, 0x4, 0x8, 0x8000, 0x40000];

/** A stored rule; fields beyond these are not sent. */
interface DetectionRule extends Record<string, unknown> {
  ai_detect_type: number;
}

/** Whether a camera keeps its detection settings as one rule: a PoE camera attached to an NVR. */
export const hasDetectionRule = (model: string | undefined, stationSerial: string | undefined): boolean =>
  /^(T8E00|T8P10)/.test(model ?? "") && /^T8N00/.test(stationSerial ?? "");

/** The types a mask holds whole, other bits dropped, as the app reads a mask and writes it back. */
const wholeTypes = (mask: number): number =>
  TYPE_BITS.reduce((sum, bits) => ((mask & bits) === bits ? sum + bits : sum), 0);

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
 * The 1298 value to keep when `next` is reported over `previous`. After a write the cloud lists the bare mask for a
 * while: the mask is then put into the rule known before, so the fields it leaves out are not lost.
 */
export function keepDetectionRule(previous: string | undefined, next: string): string {
  const rule = /^\d+$/.test(next) ? parseRule(previous) : undefined;
  return rule ? JSON.stringify({ ...rule, ai_detect_type: Number(next) }) : next;
}

/**
 * The whole rule to send for a new detection mask, `undefined` for a mask that is not a sum of whole types.
 *
 * @throws When no complete rule is known, or the camera follows the recorder's shared rule, which its own types do
 * not change.
 */
export function detectionRuleWith(
  raw: string | undefined,
  mask: number,
  channel: number,
): Record<string, number> | undefined {
  if (wholeTypes(mask) !== mask) return undefined;
  const rule = parseRule(raw);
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
  return { ai_detect_type: mask, ai_switch: on, ai_use_global: global, ai_notification: wholeTypes(notify), channel };
}
