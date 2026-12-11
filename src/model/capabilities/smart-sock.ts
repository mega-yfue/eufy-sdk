import { jsonObject } from "../../core/util.js";
import type { ValueKind } from "../types.js";
import { propertiesOf, type Members, type Surface } from "./members.js";
import type { AddressedState, AvailabilityContext, CapabilityModule, InboundSignal } from "./types.js";

const CARE_SAMPLE = 3503;
const BATTERY = 1101;
const SIGNAL_STRENGTH = 1141;
const CHARGING = 2111;
const wearable = ({ model }: AvailabilityContext) => model === "T8340";
const base = ({ model }: AvailabilityContext) => model === "T8351";
const sleepLabels = new Map([
  [1, "Moving around"],
  [3, "Drifting off to sleep"],
  [6, "Calm"],
  [8, "Wiggly"],
]);
const movementLabels = new Map([
  [0, "No sustained movement"],
  [16, "Calming movement"],
  [17, "Lots of movement"],
]);

/** Return a reported integer in range, leaving absent and malformed readings undefined. */
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

/** Decode a nonzero epoch-seconds field to an ISO timestamp. */
function timestamp(value: unknown): string | undefined {
  const seconds = integer(value, 1, 8.64e12);
  return seconds === undefined ? undefined : new Date(seconds * 1000).toISOString();
}

/** Filter the base's wearable report to its verified readings, without copying its device identity. */
function decodeSockSample(payload: Record<string, unknown>) {
  const heartRate = integer(payload.hr, 1, 254);
  const bloodOxygen = integer(payload.oxy, 1, 100);
  const sleepCode = integer(payload.sleep_state);
  const movementCode = integer(payload.move);
  const wearCode = integer(payload.wear);
  return {
    lastLiveSample: timestamp(payload.time),
    vitalsReporting: heartRate !== undefined && bloodOxygen !== undefined,
    heartRate,
    bloodOxygen,
    sleepState: sleepCode === undefined ? undefined : (sleepLabels.get(sleepCode) ?? String(sleepCode)),
    sleepStart: timestamp(payload.cur_sleep_start),
    sleepEnd: timestamp(payload.cur_sleep_end),
    sleepDurationRaw: integer(payload.cur_sleep_duration, 1),
    movement: movementCode !== undefined && movementLabels.has(movementCode) ? movementCode !== 0 : undefined,
    movementStatus: movementCode === undefined ? undefined : movementLabels.get(movementCode),
    movementCode,
    movementValue: integer(payload.move_val),
    wearStatus: wearCode !== undefined && [16, 17, 18].includes(wearCode) ? "Not worn properly" : undefined,
    wearCode,
    wearValue: integer(payload.wear_val),
    wearThreshold: integer(payload.wear_threshold),
    chargeCode: integer(payload.charge),
    battery: integer(payload.battery_vol, 0, 100),
    rssi: integer(payload.rssi, -127, -1),
  };
}

/** Add a typed field of the shared report to the read-only member table. */
function sampleReading<T extends "string" | "number" | "boolean">(
  field: keyof ReturnType<typeof decodeSockSample>,
  type: T,
  kind: ValueKind,
  description: string,
  unit?: string,
) {
  return {
    type: type === "boolean" ? "bool" : (type as Exclude<T, "boolean">),
    kind,
    description,
    unit,
    readsFrom: "sockSample",
    realtime: true,
    available: wearable,
    decode: (raw: unknown) => {
      const value = jsonObject(raw)?.[field];
      return typeof value === type ? (value as { string: string; number: number; boolean: boolean }[T]) : undefined;
    },
  } as const;
}

/** The base emits the wearable's serial in the report rather than assigning it a P2P channel. */
function decodeAddressedSample(signal: InboundSignal): AddressedState | undefined {
  if (
    signal.source !== "p2p-frame" ||
    !signal.stationSn.startsWith("T8351") ||
    signal.channel !== 255 ||
    signal.commandId !== 1351 ||
    signal.json?.cmd !== CARE_SAMPLE
  )
    return undefined;

  const payload = signal.json.payload;
  if (!payload || typeof payload !== "object" || !("sn" in payload)) return undefined;
  const deviceSn = payload.sn;
  if (typeof deviceSn !== "string" || !deviceSn.startsWith("T8340")) return undefined;
  const sample = decodeSockSample(payload as Record<string, unknown>);
  if (!sample.lastLiveSample) return undefined;

  const params: Record<number, string> = { [CARE_SAMPLE]: JSON.stringify(sample) };
  if (sample.battery !== undefined) params[BATTERY] = String(sample.battery);
  if (sample.rssi !== undefined) params[SIGNAL_STRENGTH] = String(sample.rssi);
  if (sample.chargeCode === 0) params[CHARGING] = "2";
  return { deviceSn, params };
}

/** Wearable and base read-only state. @internal */
const SMART_SOCK_MEMBERS = {
  /** The shared wearable report backing the decoded reads. */
  sockSample: {
    param: CARE_SAMPLE,
    type: "string",
    kind: "text",
    unexposed: true,
    decode: (raw) => (typeof raw === "string" ? raw : undefined),
    available: wearable,
    description: "Normalized wearable report.",
  },
  /** Wearable charge in percent. */
  battery: {
    param: BATTERY,
    type: "number",
    kind: "percent",
    unit: "%",
    available: wearable,
    description: "Battery charge.",
  },
  /** Wearable signal strength in dBm. */
  rssi: {
    param: SIGNAL_STRENGTH,
    type: "number",
    kind: "dbm",
    unit: "dBm",
    available: wearable,
    description: "Received signal strength.",
  },
  /** The wearable reports a charging state. */
  charging: {
    param: CHARGING,
    type: "bool",
    kind: "boolean",
    available: wearable,
    coerce: (value) => Number.isInteger(Number(value)) && Number(value) !== 0 && Number(value) !== 2,
    description: "Battery is charging.",
  },
  /** Network address reported by the base. */
  ipAddress: {
    param: 1176,
    type: "string",
    kind: "text",
    available: base,
    description: "Base IP address.",
  },
  /** The device timestamp of the last sample. */
  lastLiveSample: sampleReading("lastLiveSample", "string", "timestamp", "Time of the last wearable sample."),
  /** Both vital measurements were valid in the last sample. */
  vitalsReporting: sampleReading("vitalsReporting", "boolean", "boolean", "Both vital readings are present."),
  /** Reported heart rate in beats per minute. */
  heartRate: sampleReading("heartRate", "number", "scalar", "Heart rate.", "bpm"),
  /** Reported oxygen saturation in percent. */
  bloodOxygen: sampleReading("bloodOxygen", "number", "percent", "Blood oxygen saturation.", "%"),
  /** The sleep code's observed label, or the original code as a string. */
  sleepState: sampleReading("sleepState", "string", "text", "Reported sleep status."),
  /** Start of the reported sleep session, when set. */
  sleepStart: sampleReading("sleepStart", "string", "timestamp", "Reported sleep start."),
  /** End of the reported sleep session, when set. */
  sleepEnd: sampleReading("sleepEnd", "string", "timestamp", "Reported sleep end."),
  /** Session duration in the device's own scale. */
  sleepDurationRaw: sampleReading("sleepDurationRaw", "number", "measurement", "Sleep duration as reported."),
  /** Whether the sample reports sustained movement. */
  movement: sampleReading("movement", "boolean", "boolean", "Sustained movement detected."),
  /** The reported level of sustained movement. */
  movementStatus: sampleReading("movementStatus", "string", "text", "Reported movement status."),
  /** The original movement classification. */
  movementCode: sampleReading("movementCode", "number", "identifier", "Raw movement code."),
  /** The device's sustained movement level. */
  movementValue: sampleReading("movementValue", "number", "measurement", "Sustained movement level."),
  /** A wear warning when the reported code has a known interpretation. */
  wearStatus: sampleReading("wearStatus", "string", "text", "Reported wear status."),
  /** The original wear classification. */
  wearCode: sampleReading("wearCode", "number", "identifier", "Raw wear code."),
  /** The device's raw wear reading. */
  wearValue: sampleReading("wearValue", "number", "measurement", "Raw wear value."),
  /** Movement intensity as reported by the wearable. */
  wearThreshold: sampleReading("wearThreshold", "number", "measurement", "Raw movement intensity."),
  /** The original charge classification. */
  chargeCode: sampleReading("chargeCode", "number", "identifier", "Raw charge code."),
} as const satisfies Members;

/** Bound read-only Smart Sock or Sock Base telemetry. */
export type SmartSockActions = Surface<typeof SMART_SOCK_MEMBERS>;

/** Care devices with read-only wearable telemetry. */
export const SMART_SOCK: CapabilityModule = {
  capability: "smart_sock",
  line: "care",
  description: "Smart Sock readings and Sock Base diagnostics.",
  detection: { codecs: ["care"] },
  members: SMART_SOCK_MEMBERS,
  properties: propertiesOf(SMART_SOCK_MEMBERS),
  decodeAddressedState: decodeAddressedSample,
};
