import { describe, expect, it } from "vitest";
import { Device } from "../../device.js";
import { resolveDevice } from "../../registry.js";
import { decodeAddressedState } from "../index.js";
import type { InboundSignal } from "../types.js";

const SOCK = "T8340P0000000000";
const BASE = "T8351P0000000000";
const caps = new Set(["smart_sock"] as const);

function bind(device: Device, paramIds: number[] = []) {
  device.bindActions(
    { model: device.model, codec: "care", channel: 0, paramIds: new Set(paramIds) },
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
      params: { 1101: "87", 2111: "1" },
    });
    const base = Device.fromRecord(BASE, {
      model: "T8351",
      category: "eufy_care",
      params: { 1176: "192.0.2.15" },
    });
    bind(sock, [1101, 2111]);
    bind(base, [1176]);
    for (const device of [sock, base]) {
      expect(device.describe().codec).toBe("care");
      expect(device.describe().capabilities).toEqual(["smart_sock", "info"]);
      expect(device.describe().details.find(({ capability }) => capability === "smart_sock")?.actions).toEqual([]);
    }
    expect(sock.smartSock?.()?.battery).toBe(87);
    expect(sock.smartSock?.()?.charging).toBe(true);
    expect(base.smartSock?.()?.ipAddress).toBe("192.0.2.15");
    expect(base.smartSock?.()?.heartRate).toBeUndefined();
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
        cur_sleep_duration: 40,
        battery_vol: 78,
        rssi: -62,
        ignored: "private",
      }),
      caps,
      find,
    );
    expect(decoded?.deviceSn).toBe(SOCK);
    expect(JSON.stringify(decoded?.params)).not.toContain(SOCK);
    expect(JSON.stringify(decoded?.params)).not.toContain("private");
    const sock = Device.fromRecord(SOCK, { model: "T8340", category: "eufy_care" });
    bind(sock);
    expect(sock.smartSock?.()?.heartRate).toBeUndefined();
    sock.applyParams(decoded!.params);
    bind(sock, Object.keys(decoded!.params).map(Number));
    const read = sock.smartSock?.();
    expect(read).toMatchObject({
      heartRate: 123,
      bloodOxygen: 98,
      battery: 78,
      rssi: -62,
      charging: false,
      vitalsReporting: true,
      sleepState: "Calm",
      movementStatus: "Lots of movement",
      wearStatus: "Not worn properly",
      sleepDurationRaw: 40,
      lastLiveSample: new Date(1_800_000_000_000).toISOString(),
    });
    expect(sock.describe().details.find(({ capability }) => capability === "smart_sock")?.reads).toContainEqual(
      expect.objectContaining({ property: "wearValue", type: "number", kind: "measurement", writable: false }),
    );

    const [missing] = decodeAddressedState(report({ hr: 0, oxy: 101, sleep_state: 99, move: 1 }), caps, find);
    sock.applyParams(missing!.params);
    expect(read?.heartRate).toBeUndefined();
    expect(read?.bloodOxygen).toBeUndefined();
    expect(read?.vitalsReporting).toBe(false);
    expect(read?.sleepState).toBe("99");
    expect(read?.movement).toBeUndefined();
  });

  it("rejects unrelated stations, commands, channels, unlisted wearables and reports without a timestamp", () => {
    const find = (sn: string) => (sn === SOCK ? caps : undefined);
    for (const frame of [
      report({}, "T8030P0000000000"),
      report({}, BASE, 1350),
      report({}, BASE, 1351, 0),
      report({ sn: "T8340P0000000001" }),
      report({ time: 0 }),
    ]) {
      expect(decodeAddressedState(frame, caps, find)).toEqual([]);
    }
    expect(decodeAddressedState(report({}), new Set(), find)).toEqual([]);
  });
});
