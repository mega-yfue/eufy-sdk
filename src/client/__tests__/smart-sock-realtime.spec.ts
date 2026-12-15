import { describe, expect, it } from "vitest";
import { EufyMega } from "../eufy-mega.js";
import { Device } from "../../model/device.js";

const BASE = "T8351P0000000000";
const SOCK = "T8340P0000000000";

describe("Smart Sock base reports", () => {
  it("updates a bound wearable instead of assigning a station-channel report to the base", () => {
    const client = new EufyMega({ email: "fixture@example.invalid", password: "x", autoRealtime: false });
    const internal = client as any;
    internal.registry.devices = [
      { sn: BASE, model: "T8351", category: "eufy_care", params: {} },
      { sn: SOCK, model: "T8340", category: "eufy_care", params: {} },
    ];
    const sock = Device.fromRecord(SOCK, { model: "T8340", category: "eufy_care" });
    sock.bindActions(
      { model: "T8340", codec: "care", channel: 0, paramIds: new Set() },
      {
        dispatch: async () => {
          throw new Error("read-only");
        },
      },
    );
    internal.liveDevices.set(SOCK, new WeakRef(sock));
    const seen: unknown[] = [];
    client.on("propertyChanged", (event) => seen.push(event));

    internal.onP2PFrame(BASE, {
      stationSn: BASE,
      commandId: 1351,
      channel: 255,
      json: { cmd: 3503, payload: { sn: SOCK, time: 1_800_000_000, hr: 112 } },
    });

    expect(sock.smartSock?.()?.heartRate).toBe(112);
    expect(seen).toEqual([{ deviceSn: SOCK, property: "sockSample" }]);
    expect(internal.registry.paramOf(BASE, 3503)).toBeUndefined();
  });
});
