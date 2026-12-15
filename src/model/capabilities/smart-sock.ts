import { jsonObject } from "../../core/util.js";
import type { ValueKind } from "../types.js";
import { propertiesOf, type Members, type Surface } from "./members.js";
import type { AddressedState, AvailabilityContext, CapabilityModule, InboundSignal } from "./types.js";

const CARE_SAMPLE = 3503;
const wearable = ({ model }: AvailabilityContext) => model === "T8340";

/** Return a reported integer in range, leaving absent and malformed readings undefined. */
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

/** Filter the base's wearable report to its verified readings. */
function decodeSockSample(payload: Record<string, unknown>) {
  return {
    lastLiveSample: integer(payload.time, 1),
    heartRate: integer(payload.hr, 1, 254),
    bloodOxygen: integer(payload.oxy, 1, 100),
    sleepState: integer(payload.sleep_state),
    sleepStart: integer(payload.cur_sleep_start, 1),
    sleepEnd: integer(payload.cur_sleep_end, 1),
    sleepDurationRaw: integer(payload.cur_sleep_duration, 1),
    movementCode: integer(payload.move),
    movementValue: integer(payload.move_val),
    wearCode: integer(payload.wear),
    wearValue: integer(payload.wear_val),
    wearThreshold: integer(payload.wear_threshold),
    chargeCode: integer(payload.charge),
    battery: integer(payload.battery_vol, 0, 100),
    rssi: integer(payload.rssi, -127, -1),
  };
}

/** Add a numeric field of the shared report to the read-only member table. */
function sampleReading(
  field: keyof ReturnType<typeof decodeSockSample>,
  kind: ValueKind,
  description: string,
  unit?: string,
) {
  return {
    type: "number",
    kind,
    description,
    unit,
    readsFrom: "sockSample",
    realtime: true,
    available: wearable,
    decode: (raw: unknown) => {
      const value = jsonObject(raw)?.[field];
      return typeof value === "number" ? value : undefined;
    },
  } as const;
}

/** The base emits the wearable's serial in the report rather than assigning it a P2P channel. */
function decodeAddressedSample(signal: InboundSignal): AddressedState | undefined {
  if (
    signal.source !== "p2p-frame" ||
    signal.channel !== 255 ||
    signal.commandId !== 1351 ||
    signal.json?.cmd !== CARE_SAMPLE
  )
    return undefined;

  const payload = signal.json.payload;
  if (!payload || typeof payload !== "object" || !("sn" in payload)) return undefined;
  const deviceSn = payload.sn;
  if (typeof deviceSn !== "string" || !deviceSn) return undefined;
  const sample = decodeSockSample(payload as Record<string, unknown>);
  if (!sample.lastLiveSample) return undefined;

  return { deviceSn, params: { [CARE_SAMPLE]: JSON.stringify(sample) } };
}

/** Read-only wearable state. @internal */
export const SMART_SOCK_MEMBERS = {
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
  battery: sampleReading("battery", "percent", "Battery charge.", "%"),
  /** Wearable signal strength in dBm. */
  rssi: sampleReading("rssi", "dbm", "Received signal strength.", "dBm"),
  /** Device time of the last sample, in Unix seconds. */
  lastLiveSample: sampleReading("lastLiveSample", "timestamp", "Time of the last wearable sample, in Unix seconds."),
  /** Reported heart rate in beats per minute. */
  heartRate: sampleReading("heartRate", "scalar", "Heart rate.", "bpm"),
  /** Reported oxygen saturation in percent. */
  bloodOxygen: sampleReading("bloodOxygen", "percent", "Blood oxygen saturation.", "%"),
  /** The sleep classification code reported by the wearable. */
  sleepState: sampleReading("sleepState", "enum", "Reported sleep code."),
  /** Start of the reported sleep session in Unix seconds, when set. */
  sleepStart: sampleReading("sleepStart", "timestamp", "Reported sleep start, in Unix seconds."),
  /** End of the reported sleep session in Unix seconds, when set. */
  sleepEnd: sampleReading("sleepEnd", "timestamp", "Reported sleep end, in Unix seconds."),
  /** Session duration in the device's own scale. */
  sleepDurationRaw: sampleReading("sleepDurationRaw", "measurement", "Sleep duration as reported."),
  /** The original movement classification. */
  movementCode: sampleReading("movementCode", "enum", "Raw movement code."),
  /** The device's sustained movement level. */
  movementValue: sampleReading("movementValue", "measurement", "Sustained movement level."),
  /** The original wear classification. */
  wearCode: sampleReading("wearCode", "enum", "Raw wear code."),
  /** The device's raw wear reading. */
  wearValue: sampleReading("wearValue", "measurement", "Raw wear value."),
  /** The wear threshold reported by the wearable. */
  wearThreshold: sampleReading("wearThreshold", "measurement", "Raw wear threshold."),
  /** The charge classification reported by the wearable. */
  chargeCode: sampleReading("chargeCode", "enum", "Raw charge code."),
} as const satisfies Members;

/** Bound read-only Smart Sock telemetry. */
export type SmartSockActions = Surface<typeof SMART_SOCK_MEMBERS>;

/** Care devices with read-only wearable telemetry. */
export const SMART_SOCK: CapabilityModule = {
  capability: "smart_sock",
  line: "care",
  description: "Smart Sock readings relayed by its base.",
  detection: { codecs: ["care"] },
  members: SMART_SOCK_MEMBERS,
  properties: propertiesOf(SMART_SOCK_MEMBERS),
  decodeAddressedState: decodeAddressedSample,
};
