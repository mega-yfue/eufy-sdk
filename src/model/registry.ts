/**
 * The resolver: a {@link CloudRecord} to a {@link ResolvedDevice} (`{ codec, capabilities,
 * properties, name }`). {@link classify} maps the cloud `device_type` (or, failing that, the model
 * code) to a {@link Codec}, which contributes its baseline capabilities; {@link detectCapabilities}
 * adds whatever the record proves (reported params, vendor device_type, thing description).
 *
 * The capability set is the union of the two, minus the ones a module marks
 * {@link import("./capabilities/types").CapabilityModule.ownedByStation} when the record says this
 * device hangs off a parent, because a control the group's owner holds is one this device cannot
 * answer for. `source` records which classifier fired, for diagnostics.
 *
 * @module model/registry
 */

import type { CloudRecord, ResolvedDevice, Capability, Codec, PropertySpec } from "./types.js";
import { classify, codecForType, codecFromModel } from "./classify.js";
import {
  mergeProperties,
  detectCapabilities,
  codecBaseline,
  STATION_OWNED_CAPABILITIES,
} from "./capabilities/index.js";
import { inferName } from "./infer.js";

/**
 * Resolve a cloud device record into its full model shape.
 *
 * Capability precedence (earlier = wins on property-name conflicts in `mergeProperties`):
 * codec baseline → detected extras.
 *
 * @param rec the minimal cloud record (deviceType / model / category / params).
 * @returns the resolved `{ codec, capabilities, properties, name, source }`.
 */
export function resolveDevice(rec: CloudRecord): ResolvedDevice {
  const codec = classify(rec);

  // Capabilities: codec baseline + per-module detection (each capability module owns how it's
  // detected — evidence params, vendor deviceType, thing description), minus whatever the group's
  // owner keeps to itself once this device is behind a parent.
  const attached = !!rec.parentSn && codec !== "station";
  const capabilities = [...new Set([...codecBaseline(codec), ...detectCapabilities(rec, codec)])].filter(
    (c) => !(attached && STATION_OWNED_CAPABILITIES.has(c)),
  );

  const properties = resolveProperties(rec, codec, capabilities);

  const name = inferName(rec) ?? rec.model ?? "unknown";

  // Diagnostics: did a classifier recognise the record, or did it fall to the camera default?
  const classifiedByCategory =
    (rec.deviceType !== undefined && codecForType(rec.deviceType) !== undefined) ||
    codecFromModel(rec.model) !== undefined;
  const source: ResolvedDevice["source"] = classifiedByCategory ? "category" : "inferred";

  return { codec, capabilities, properties, name, source };
}

/**
 * The property manifest for a device, from its capabilities and the record's facts. The single place
 * an {@link AvailabilityContext} is built — so a family-gate (`available`) and a per-model enum
 * (`enumValuesFor`) are decided from the same truthful, session-free view on every path (initial
 * resolve and {@link Device.reresolve}). Populated only from what a record carries: its cloud params and
 * the params its device reported over realtime, the same evidence a bound getter is gated on. Never
 * transport fields a live session hasn't produced.
 */
export function resolveProperties(rec: CloudRecord, codec: Codec, capabilities: Capability[]): PropertySpec[] {
  const paramIds = new Set<number>();
  for (const reported of [rec.params, rec.dpParams]) {
    if (!reported || typeof reported !== "object") continue;
    for (const k of Object.keys(reported)) {
      const n = Number(k);
      if (Number.isFinite(n)) paramIds.add(n);
    }
  }
  return mergeProperties(capabilities, {
    codec,
    deviceType: rec.deviceType,
    model: rec.model,
    category: rec.category,
    capabilities: new Set(capabilities),
    paramIds,
    paramValue: (param) => rec.dpParams?.[param] ?? rec.params?.[param],
    things: rec.things,
    stationSerial: rec.parentSn,
  });
}
