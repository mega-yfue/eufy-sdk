import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SecureMqtt } from "../../transport/mqtt/secure-mqtt.js";
import { buildFf09ResponseFrame } from "../../transport/__tests__/ff09-test-fixtures.js";
import { Device } from "../../model/device.js";
import { EufyMega } from "../eufy-mega.js";

const SN = "T85L0K0000000000";

afterEach(() => vi.restoreAllMocks());

/**
 * The lock status notify a secure-MQTT lock sends on its `/res` topic after a state change: `head.cmd` 8, a 1940
 * trans whose `ff09` frame (opcode 74) is keyed by its own `time`, plaintext status 0 then 0xA1 battery, 0xA2 state.
 */
describe("lock status notify on /res", () => {
  it("lands 0xA2 on the lock state and 0xA1 on the battery", async () => {
    const admin = randomBytes(20).toString("hex");
    const client = new EufyMega({ email: "test@example.com", password: "x", autoRealtime: false });
    const internal = client as any;
    const record = { model: "T85L0", category: "eufy_security", params: { 6000: "3", 6001: "90" } };
    internal.registry.devices = [{ sn: SN, ...record, raw: { member: { admin_user_id: admin } } }];
    vi.spyOn(internal.registry, "capabilitiesForDevice").mockReturnValue(new Set(["lock"]));
    const dev = Device.fromRecord(SN, record);
    dev.bindActions(
      { channel: 0, codec: "lock", capabilities: new Set(dev.capabilities), paramIds: new Set([6000, 6001]) },
      { dispatch: async () => {} },
    );
    internal.liveDevices.set(SN, new WeakRef(dev));
    internal.boundParamIds.set(SN, new Set([6000, 6001]));
    vi.spyOn(SecureMqtt.prototype, "connect").mockResolvedValue(undefined);
    const transport: SecureMqtt = await internal.connectMqtt(
      { endpoint_addr: "mqtt.example.invalid", endpoint_port: 8883, user_id: admin },
      { clientId: "synthetic" },
    );

    const keyTime = 0x6a000000;
    const plain = Buffer.from([0x00, 0xa1, 1, 77, 0xa2, 1, 4, 0xa3, 1, 0]);
    const lock_payload = buildFf09ResponseFrame(plain, keyTime, admin, SN, 74);
    const trans = { cmd: 1940, payload: { dev_sn: SN, lock_payload, time: keyTime.toString(16) } };
    const payload = JSON.stringify({ trans: Buffer.from(JSON.stringify(trans)).toString("base64") });
    transport.emit("message", {
      deviceSn: SN,
      topic: `cmd/eufy_security/T85L0/${SN}/res`,
      raw: { head: { cmd: 8 }, payload },
    });

    expect(dev.lock?.()?.locked).toBe(true);
    expect(dev.battery?.()?.level).toBe(77);
  });
});
