import { describe, expect, it } from "vitest";
import { Device } from "../../device.js";
import { resolveDevice } from "../../registry.js";
import { decodeAddressedState } from "../index.js";
import type { InboundSignal } from "../types.js";

const SOCK = "T8340P0000000000";
const BASE = "T8351P0000000000";
const caps = new Set(["smart_sock"] as const);

function bind(device: Device) {
  device.bindActions(
    { model: device.model, codec: "care", channel: 0, paramIds: new Set() },
    {
      dispatch: async () => {
        throw new Error("read-only");
      },
    },
  );
}

function report(payload: Record<string, unknown>, stationSn = BASE, commandId = 1351, channel = 255): InboundSignal {
  return {
    source: "p2p-frame",
    stationSn,
    channel,
    commandId,
    json: { cmd: 3503, payload: { sn: SOCK, time: 1_800_000_000, ...payload } },
  };
}

describe("Care Smart Sock and Sock Base", () => {
  it("classifies both Care models with read-only capabilities and preserves the Baby Monitor camera", () => {
    const sock = Device.fromRecord(SOCK, {
      model: "T8340",
      category: "eufy_care",
    });
    const base = Device.fromRecord(BASE, {
      model: "T8351",
      category: "eufy_care",
    });
    bind(sock);
    bind(base);
    for (const device of [sock, base]) {
      expect(device.describe().codec).toBe("care");
      expect(device.describe().capabilities).toEqual(["smart_sock", "info"]);
      expect(device.describe().details.find(({ capability }) => capability === "smart_sock")?.actions).toEqual([]);
    }
    expect(sock.smartSock?.()?.battery).toBeUndefined();
    expect(base.describe().details.find(({ capability }) => capability === "smart_sock")?.reads).toEqual([]);
    expect(resolveDevice({ model: "T8354", category: "eufy_care" }).codec).toBe("camera");
  });

  it("routes a report to the named wearable and retains its typed readings in the capability manifest", () => {
    const find = (sn: string) => (sn === SOCK ? caps : undefined);
    const [decoded] = decodeAddressedState(
      report({
        hr: 123,
        oxy: 98,
        charge: 0,
        move: 17,
        move_val: 3,
        sleep_state: 6,
        wear: 16,
        wear_val: 512,
        wear_threshold: 92,
        cur_sleep_start: 1_799_999_000,
        cur_sleep_end: 1_799_999_500,
        cur_sleep_duration: 40,
        battery_vol: 78,
        rssi: -62,
        ignored: "private",
      }),
      caps,
      find,
    );
    expect(decoded?.deviceSn).toBe(SOCK);
    expect(Object.keys(decoded?.params ?? {})).toEqual(["3503"]);
    expect(JSON.stringify(decoded?.params)).not.toContain(SOCK);
    expect(JSON.stringify(decoded?.params)).not.toContain("private");
    const sock = Device.fromRecord(SOCK, { model: "T8340", category: "eufy_care" });
    bind(sock);
    expect(sock.smartSock?.()?.heartRate).toBeUndefined();
    sock.applyParams(decoded!.params);
    const read = sock.smartSock?.();
    expect(read).toMatchObject({
      heartRate: 123,
      bloodOxygen: 98,
      battery: 78,
      rssi: -62,
      chargeCode: 0,
      sleepState: 6,
      movementCode: 17,
      movementValue: 3,
      wearCode: 16,
      wearValue: 512,
      wearThreshold: 92,
      sleepStart: 1_799_999_000,
      sleepEnd: 1_799_999_500,
      sleepDurationRaw: 40,
      lastLiveSample: 1_800_000_000,
    });
    const specs = sock.describe().details.find(({ capability }) => capability === "smart_sock")?.reads;
    expect(specs).toHaveLength(15);
    expect(specs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ property: "wearValue", type: "number", kind: "measurement", writable: false }),
        expect.objectContaining({ property: "wearThreshold", description: "Raw wear threshold." }),
        expect.objectContaining({ property: "sleepStart", type: "number", kind: "timestamp" }),
        expect.objectContaining({ property: "sleepState", type: "number", kind: "enum" }),
      ]),
    );

    const [missing] = decodeAddressedState(
      report({ hr: 0, oxy: 101, sleep_state: 99, move: 1, charge: 9 }),
      caps,
      find,
    );
    sock.applyParams(missing!.params);
    expect(read?.heartRate).toBeUndefined();
    expect(read?.bloodOxygen).toBeUndefined();
    expect(read?.sleepState).toBe(99);
    expect(read?.movementCode).toBe(1);
    expect(read?.chargeCode).toBe(9);
    expect(read?.battery).toBeUndefined();
    expect(read?.rssi).toBeUndefined();
  });

  it("rejects unrelated stations, commands, channels, unlisted wearables and reports without a timestamp", () => {
    const find = (sn: string) => (sn === SOCK ? caps : undefined);
    for (const frame of [
      report({}, BASE, 1350),
      report({}, BASE, 1351, 0),
      report({ sn: "T8340P0000000001" }),
      report({ time: 0 }),
    ]) {
      expect(decodeAddressedState(frame, caps, find)).toEqual([]);
    }
    expect(decodeAddressedState(report({}, "T8030P0000000000"), new Set(["storage"]), find)).toEqual([]);
  });
});
