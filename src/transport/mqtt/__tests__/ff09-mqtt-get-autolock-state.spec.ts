import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { MqttCommandRouter } from "../command-router.js";
import type { EufyDevice } from "../../../core/types.js";
import { LOCK_COMMAND_CODE, CMD_TRANSFER_PAYLOAD, decryptFf09Frame, walkFf09Tlv } from "../../ff09.js";
import { buildFf09ResponseFrame } from "../../__tests__/ff09-test-fixtures.js";

/**
 * `MqttCommandRouter.getAutoLockState` (the `Ff09SettingsReader` behind `dev.lock()?.getAutoLockState()`
 * on the MQTT transport) — a pure GET, no SET, same fake-wire harness as
 * `ff09-mqtt-settings-dispatch.spec.ts` minus the SET step.
 */
const ADMIN = "0000000000000000000000000000000000000000";
const SN = "T85D0K0000000000";

function buildResponseFrame(plain: Buffer, keyTime: number): string {
  return buildFf09ResponseFrame(plain, keyTime, ADMIN, SN);
}

/** a1=enabled, a2=delaySeconds(LE u16), a3=isSchedule, a4/a5=[hour,minute] schedule start/end. */
function buildResponsePlain(opts: {
  enabled: boolean;
  delaySeconds: number;
  isSchedule: boolean;
  start: [number, number];
  end: [number, number];
}): Buffer {
  const delay = Buffer.alloc(2);
  delay.writeUInt16LE(opts.delaySeconds);
  return Buffer.concat([
    Buffer.from([0x00]), // status
    Buffer.from([0xa1, 1, opts.enabled ? 1 : 0]),
    Buffer.from([0xa2, 2]),
    delay,
    Buffer.from([0xa3, 1, opts.isSchedule ? 1 : 0]),
    Buffer.from([0xa4, 2, opts.start[0], opts.start[1]]),
    Buffer.from([0xa5, 2, opts.end[0], opts.end[1]]),
  ]);
}

interface DecodedTrans {
  cmd: number;
  payload: { apiCommand: number; lock_payload: string; seq_num: number; time: number };
}

/** The envelope's trans, its frame's opcode (the cmdEnc low bits, in the clear) and its key time. */
function decodeEnvelope(body: string): { op: number; apiCommand: number; time: number; trans: DecodedTrans } {
  const outer = JSON.parse(body);
  const payload = JSON.parse(outer.payload);
  const trans = JSON.parse(Buffer.from(payload.trans, "base64").toString("utf-8")) as DecodedTrans;
  const op = parseInt(trans.payload.lock_payload.slice(14, 18), 16) & 0x3fff;
  return { op, apiCommand: trans.payload.apiCommand, time: trans.payload.time, trans };
}

function makeRouter(plain: Buffer, opts: { noReply?: boolean; deviceType?: number } = {}) {
  const dev = {
    sn: SN,
    category: "eufy_security",
    model: "T85D0",
    raw: { device_new_pn: "T85D0", device_type: opts.deviceType },
  } as unknown as EufyDevice;
  const router = new MqttCommandRouter({
    mega: {} as any,
    listDevices: () => [dev],
    ensureDevices: async () => {},
    onCommandAck: () => {},
    onError: () => {},
    secureTransport: async () => fakeMqtt as any,
  });

  const fakeMqtt = new EventEmitter() as EventEmitter & {
    id: string;
    publish: (topic: string, body: string, o?: unknown) => Promise<void>;
  };
  fakeMqtt.id = "client-1";
  fakeMqtt.publish = vi.fn().mockImplementation(async (_topic: string, body: string) => {
    if (opts.noReply) return;
    const { op, time } = decodeEnvelope(body);
    if (op === LOCK_COMMAND_CODE.GET_SETTINGS || op === 0x24) {
      const lockPayload = buildResponseFrame(plain, time);
      // Mirror SecureMqtt's REAL "message" event shape (a JSON payload STRING wrapping
      // {trans: base64(innerTransObject)}) so parseFf09SettingsResponseTrans's real unwrap runs.
      const innerTrans = {
        cmd: CMD_TRANSFER_PAYLOAD,
        payload: { dev_sn: SN, lock_payload: lockPayload, time: time.toString(16) },
      };
      const transB64 = Buffer.from(JSON.stringify(innerTrans), "utf-8").toString("base64");
      fakeMqtt.emit("message", {
        topic: `cmd/eufy_security/T85D0/${SN}/res`,
        raw: { head: { cmd: 8 }, payload: JSON.stringify({ trans: transB64 }) },
      });
    }
  });
  return { router, fakeMqtt };
}

describe("MqttCommandRouter.getAutoLockState (ff09-mqtt read-only GET)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("decodes a1-a5 into a full AutoLockSnapshot", async () => {
    const plain = buildResponsePlain({
      enabled: true,
      delaySeconds: 300,
      isSchedule: true,
      start: [22, 30],
      end: [6, 15],
    });
    const { router } = makeRouter(plain);
    await expect(router.getAutoLockState(SN, { adminUserId: ADMIN, deviceSn: SN })).resolves.toEqual({
      enabled: true,
      delaySeconds: 300,
      isSchedule: true,
      scheduleStartTime: [22, 30],
      scheduleEndTime: [6, 15],
    });
  });

  it("refuses a lock the app drives on its ZX broker, publishing nothing on the security certificate", async () => {
    const plain = buildResponsePlain({ enabled: true, delaySeconds: 1, isSchedule: false, start: [0, 0], end: [0, 0] });
    const { router, fakeMqtt } = makeRouter(plain, { deviceType: 184 });
    await expect(router.getAutoLockState(SN, { adminUserId: ADMIN, deviceSn: SN })).rejects.toThrow(/ZX MQTT broker/);
    expect(fakeMqtt.publish).not.toHaveBeenCalled();
  });

  it("throws if the GET reply never arrives", async () => {
    const plain = buildResponsePlain({ enabled: true, delaySeconds: 1, isSchedule: false, start: [0, 0], end: [0, 0] });
    const { router } = makeRouter(plain, { noReply: true });
    const p = router.getAutoLockState(SN, { adminUserId: ADMIN, deviceSn: SN });
    const assertion = expect(p).rejects.toThrow(/no settings GET reply/);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
  });
});

describe("MqttCommandRouter.exchangeFf09", () => {
  it("publishes the opcode with its fields after time and account id under 1940, and answers the decrypted reply", async () => {
    const { router, fakeMqtt } = makeRouter(Buffer.from("00a1020007", "hex"));
    const req = {
      adminUserId: ADMIN,
      deviceSn: SN,
      commandCode: 0x24,
      apiCommand: 6002,
      fields: [Buffer.from("1357")],
    };

    const reply = await router.exchangeFf09(SN, req);

    expect(reply.status).toBe(0);
    expect(reply.fields.get(0xa1)?.toString("hex")).toBe("0007");
    const { apiCommand, time, trans } = decodeEnvelope(vi.mocked(fakeMqtt.publish).mock.calls[0]![1]);
    expect(apiCommand).toBe(1940);
    expect(trans.payload.lock_payload.slice(14, 18)).toBe("4024");
    const plain = decryptFf09Frame({
      lockPayload: trans.payload.lock_payload,
      keyTime: time,
      adminUserId: ADMIN,
      deviceSn: SN,
    });
    const tlv = walkFf09Tlv(plain, 0, plain.length);
    expect(tlv.get(0xa2)?.toString("ascii")).toBe(ADMIN);
    expect(tlv.get(0xa3)?.toString("ascii")).toBe("1357");
  });
});
