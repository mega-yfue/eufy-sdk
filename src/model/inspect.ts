/**
 * Device inspection — turn a real device's reported params into an enrichment report.
 *
 * Given a cloud record (model/deviceType/params), this produces:
 *  - the resolved `{ codec, capabilities, name }`,
 *  - a per-param table cross-referenced against the param dictionary (known/unknown, name,
 *    inferred type, live value), and
 *  - **paste-ready param-dictionary snippets** for every param we don't yet know.
 *
 * Pure + offline (no network) so it is unit-testable; the live wrapper that fetches a device by
 * serial lives on `EufyMega.inspectDevice`.
 *
 * @module model/inspect
 */

import type { CloudRecord, PropertyValueType, ResolvedDevice } from "./types.js";
import type { ThingDescription } from "./capabilities/thing-description.js";
import { resolveDevice } from "./registry.js";
import { paramDef, namespaceForCodec, type ParamNamespace } from "./param-namespace.js";

/** One reported param, cross-referenced against our dictionary. */
export interface ParamInspection {
  paramType: number;
  /** Raw reported value (as delivered). */
  value: string;
  /** True when the param is in our dictionary for this namespace. */
  known: boolean;
  /** Our dictionary name, or `param<pt>` when unknown. */
  name: string;
  /** Type inferred from the live value (bool/number/string). */
  inferredType: PropertyValueType;
}

/** Full inspection report for one device. */
export interface DeviceInspection {
  sn?: string;
  model?: string;
  deviceType?: number;
  namespace: ParamNamespace;
  resolved: ResolvedDevice;
  params: ParamInspection[];
  counts: { total: number; known: number; unknown: number };
  /** Paste-ready param-dictionary lines for the unknown params. */
  dictionarySnippet: string;
  /** The product's thing description, as the record carries it. Absent when the cloud returned none for the product code. */
  things?: ThingDescription;
}

function inferType(value: string): PropertyValueType {
  const v = value.trim();
  if (v === "0" || v === "1") return "bool";
  if (/^-?\d+(\.\d+)?$/.test(v)) return "number";
  return "string";
}

function tsString(s: string): string {
  return JSON.stringify(s);
}

function buildDictSnippet(model: string, unknown: ParamInspection[]): string {
  if (!unknown.length) return "  // (no unknown params — all reported ids are already in the dictionary)";
  return unknown
    .map(
      (p) =>
        `  ${p.paramType}: { name: ${tsString(p.name)}, type: ${tsString(p.inferredType)} }, // reported by ${model}; sample value=${p.value}; needs naming/toggle-diff`,
    )
    .join("\n");
}

/**
 * Inspect a cloud device record and produce the enrichment report. `rec.params` should be the
 * device's reported `param_type → value` map (e.g. from the device list).
 */
export function inspectParams(rec: CloudRecord, sn?: string): DeviceInspection {
  const resolved = resolveDevice(rec);
  const namespace: ParamNamespace = namespaceForCodec(resolved.codec);
  const params: ParamInspection[] = [];

  // Naming precedence mirrors Device.applyParams: a capability's (curated) PropertySpec wins over
  // the raw param dictionary, which wins over `param<pt>`.
  const specByParam = new Map(resolved.properties.map((p) => [p.paramType, p]));

  for (const [rawKey, rawVal] of Object.entries(rec.params ?? {})) {
    const pt = Number(rawKey);
    if (!Number.isFinite(pt)) continue;
    const value = String(rawVal);
    const spec = specByParam.get(pt);
    const def = paramDef(namespace, pt);
    params.push({
      paramType: pt,
      value,
      known: !!(spec || def),
      name: spec ? spec.name : def ? def.name : `param${pt}`,
      inferredType: spec ? spec.type : def ? def.type : inferType(value),
    });
  }
  params.sort((a, b) => a.paramType - b.paramType);

  const unknown = params.filter((p) => !p.known);

  const model = rec.model ?? "UNKNOWN";

  return {
    sn,
    model: rec.model,
    deviceType: rec.deviceType,
    namespace,
    resolved,
    params,
    counts: {
      total: params.length,
      known: params.length - unknown.length,
      unknown: unknown.length,
    },
    things: rec.things,
    dictionarySnippet: buildDictSnippet(model, unknown),
  };
}
