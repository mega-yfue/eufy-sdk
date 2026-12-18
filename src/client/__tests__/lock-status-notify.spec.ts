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
describe("lock status notify", () => {
  it("lands 0xA2 on the lock state and 0xA1 on the battery", async () => {
    const admin = randomBytes(20).toString("hex");
    const client = new EufyMega({ email: "test@example.com", password: "x", autoRealtime: false });
    const internal = client as any;
    const record = { model: "T85L0", category: "eufy_security", params: { 6000: "3", 6001: "90" } };
    internal.registry.devices = [{ sn: SN, ...record, raw: { member: { admin_user_id: admin } } }];
    vi.spyOn(internal.registry, "capabilitiesForDevice").mockReturnValue(new Set(["lock"]));
    const dev = Device.fromRecord(SN, record);
    dev.bindActions({ channel: 0, codec: "lock", paramIds: new Set([6000, 6001]) }, { dispatch: async () => {} });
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
    expect(dev.lock?.()?.battery).toBe(77);
  });

  it.each([
    ["lands a clear P2P notify from a Wi-Fi lock on 6000 and 6001", "T8506P0000000000", { 6000: "4", 6001: "77" }],
    ["drops a P2P notify whose dev_sn names another lock", "T8506P0000000001", undefined],
  ])("%s", (_, devSn, landed) => {
    const sn = "T8506P0000000000";
    const admin = randomBytes(20).toString("hex");
    const client = new EufyMega({ email: "test@example.com", password: "x", autoRealtime: false });
    const internal = client as any;
    const record = { model: "T8506", deviceType: 184, params: { 6000: "3", 6001: "90" } };
    internal.registry.devices = [{ sn, ...record, raw: { device_type: 184, member: { admin_user_id: admin } } }];
    vi.spyOn(internal.registry, "serialForFrame").mockReturnValue(sn);
    vi.spyOn(internal.registry, "capabilitiesForFrame").mockReturnValue(new Set(["lock"]));
    const dev = Device.fromRecord(sn, record);
    dev.bindActions({ channel: 0, codec: "lock", paramIds: new Set([6000, 6001]) }, { dispatch: async () => {} });
    internal.liveDevices.set(sn, new WeakRef(dev));
    internal.boundParamIds.set(sn, new Set([6000, 6001]));

    const keyTime = 0x6a000000;
    const plain = Buffer.from([0x00, 0xa1, 1, 77, 0xa2, 1, 4, 0xa3, 1, 0]);
    const lock_payload = buildFf09ResponseFrame(plain, keyTime, admin, sn, 74, true);
    const payload = { dev_sn: devSn, lock_payload, time: keyTime.toString(16) };
    internal.onP2PFrame(sn, { stationSn: sn, channel: 0, commandId: 1351, json: { cmd: 1940, payload } });

    expect(internal.registry.dpParams.get(sn)).toEqual(landed);
  });
});
