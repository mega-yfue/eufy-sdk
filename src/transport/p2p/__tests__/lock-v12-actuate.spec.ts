import { createCipheriv, createDecipheriv, createECDH } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eciesWrap } from "../codec.js";
import { CommandType } from "../commands.js";
import { serialIv } from "../keyed-payload.js";
import { ACCOUNT_ID, connectedSession, routerWithSession, type FakeP2PSession } from "./session-fixtures.js";

/**
 * A T8501/T8503 lock/unlock (`keyed-payload-actuate` with `lockV12`), as the app's `ESLAnkerBleV12P2PService` sends
 * it: `CMD_SET_PAYLOAD_LOCKV12` (1930) carrying an `ff09` frame whose tail is the RAW per-command key sealed to the
 * lock's public key, settled by the lock's 1930 notify opened under that key. All keys and the serial are synthetic.
 */

const KEY = Buffer.alloc(16, 0x11);
const EPHEMERAL = Buffer.alloc(32, 9);

// Pin the per-command key, the seal's nonce and its ephemeral key so the frame is reproducible.
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  return {
    ...real,
    randomBytes: (n: number) => Buffer.alloc(n, 0x11),
    createECDH: (curve: string) => {
      const ecdh = real.createECDH(curve);
      ecdh.generateKeys = (() => {
        ecdh.setPrivateKey(EPHEMERAL);
        return ecdh.getPublicKey();
      }) as typeof ecdh.generateKeys;
      return ecdh;
    },
  };
});

const LOCK_SN = "T8501Q0000000000";
const device = createECDH("prime256v1");
device.setPrivateKey(Buffer.alloc(32, 7));
const devicePublicKey = device.getPublicKey();
const SEQ = 500;
const SEQ_REFUSED = -151;

interface Sent {
  subCmd: number;
  payload: { apiCommand: number; lock_payload: string; seq_num: number };
  opts: Record<string, unknown>;
}

/** The lock's 1930 notify for opcode 8: `ff09 | size | 12 | 35 | 08 | c0 | AES(status) | xor`. */
function resultNotify(status: number) {
  const c = createCipheriv("aes-128-cbc", KEY, serialIv(LOCK_SN));
  const data = Buffer.concat([c.update(Buffer.from([status])), c.final()]);
  const f = Buffer.concat([Buffer.from([0xff, 0x09, 0, 0, 0x12, 0x35, 0x08, 0xc0]), data, Buffer.alloc(1)]);
  f.writeUInt16LE(f.length, 2);
  f[f.length - 1] = f.subarray(0, -1).reduce((x, b) => x ^ b, 0);
  return {
    commandId: CommandType.CMD_NOTIFY_PAYLOAD,
    channel: 0,
    json: { cmd: CommandType.CMD_SET_PAYLOAD_LOCKV12, payload: { dev_sn: LOCK_SN, lock_payload: f.toString("hex") } },
  };
}

/** A standalone lock, its own station, answering each send from `script` with an echo and maybe a notify. */
function harness(script: (index: number) => { echo?: number; status?: number }) {
  const session = connectedSession(false) as FakeP2PSession & { sendSetPayload: ReturnType<typeof vi.fn> };
  const sent: Sent[] = [];
  session.sendSetPayload = vi.fn((subCmd: number, payload: Sent["payload"], opts: Sent["opts"]) => {
    sent.push({ subCmd, payload, opts });
    const { echo, status } = script(sent.length - 1);
    queueMicrotask(() => {
      if (echo !== undefined)
        session.emit("commandResult", { code: echo, channel: 0, commandId: CommandType.CMD_SET_PAYLOAD });
      if (status !== undefined) session.emit("data", resultNotify(status));
    });
  });
  const member = { admin_user_id: ACCOUNT_ID, short_user_id: "0003" };
  const router = routerWithSession(session, {
    register: false,
    deps: {
      mega: {
        auth: { userId: ACCOUNT_ID, accountUserId: ACCOUNT_ID },
        getDevicePublicKey: vi.fn(async () => devicePublicKey.toString("hex").slice(2)),
      } as never,
      listDevices: () =>
        [{ sn: LOCK_SN, stationSn: LOCK_SN, p2pDid: "", model: "T8501", channel: 0, raw: { member } }] as never,
    },
  });
  (router as unknown as { manager: { register(sn: string, s: unknown): void } }).manager.register(LOCK_SN, session);
  (router as unknown as { eslSeq: Map<string, number> }).eslSeq.set(LOCK_SN, SEQ - 1);
  const actuate = (engage = true) =>
    router.dispatchCommand(LOCK_SN, {
      kind: "keyed-payload-actuate",
      lockV12: true,
      engage,
      adminUserId: ACCOUNT_ID,
      username: "someone",
      shortUserId: "0003",
      deviceSn: LOCK_SN,
    });
  const notify = (frame: unknown) =>
    (router as unknown as { onStationFrame(sn: string, f: unknown): void }).onStationFrame(LOCK_SN, frame);
  return { sent, actuate, notify };
}

describe("P2PCommandRouter — T8501/T8503 lock over CMD_SET_PAYLOAD_LOCKV12", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends 1930 on channel 0 with the ff09 frame sealing the raw key, and settles on a 00 status", async () => {
    const { sent, actuate } = harness(() => ({ echo: 0, status: 0 }));
    await expect(actuate(true)).resolves.toBe(true);

    expect(sent).toHaveLength(1);
    const [{ subCmd, payload, opts }] = sent as [Sent];
    expect(subCmd).toBe(1930);
    expect(opts).toEqual({ accountId: ACCOUNT_ID, channel: 0, mValue3: 0 });
    expect(Object.keys(payload)).toEqual(["apiCommand", "lock_payload", "seq_num"]);
    expect(payload).toMatchObject({ apiCommand: 6018, seq_num: SEQ });

    const f = Buffer.from(payload.lock_payload, "hex");
    expect(payload.lock_payload).toBe(payload.lock_payload.toLowerCase());
    expect(f.readUInt16LE(2)).toBe(f.length);
    expect([...f.subarray(0, 2), ...f.subarray(4, 10)]).toEqual([0xff, 0x09, 0x12, 0xff, 0x08, 0xc0, 0xa0, 113]);
    expect(f.subarray(10, 123)).toEqual(eciesWrap(KEY, devicePublicKey, { ephemeralPrivateKey: EPHEMERAL, iv: KEY }));
    expect(f[f.length - 1]).toBe(f.subarray(0, -1).reduce((x, b) => x ^ b, 0));
    const d = createDecipheriv("aes-128-cbc", KEY, serialIv(LOCK_SN));
    const plain = Buffer.concat([d.update(f.subarray(123, -1)), d.final()]);
    expect(plain.subarray(0, 9)).toEqual(Buffer.from([0xa1, 2, 0x00, 0x03, 0xa2, 1, 1, 0xa3, 4]));
    expect(plain.subarray(13)).toEqual(Buffer.from([0xa4, 7, ...Buffer.from("someone")]));
  });

  it("rejects on a status other than 00 in the lock's notify", async () => {
    const { actuate } = harness(() => ({ echo: 0, status: 0x80 }));
    await expect(actuate(false)).rejects.toThrow("code 128");
  });

  it("rebuilds the command at the lock's reported seq_num + 1 on a P2P_SEQ notify, and settles on its result", async () => {
    const { sent, actuate, notify } = harness((i) => (i === 0 ? { echo: SEQ_REFUSED } : { echo: 0, status: 0 }));
    const done = actuate(true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    notify({
      commandId: CommandType.CMD_NOTIFY_PAYLOAD,
      channel: 0,
      json: { cmd: CommandType.CMD_DOORLOCK_P2P_SEQ, payload: { dev_sn: LOCK_SN, lock_cmd: 8, seq_num: 900 } },
    });
    await expect(done).resolves.toBe(true);
    expect(sent.map((s) => s.payload.seq_num)).toEqual([SEQ, 902]);
  });

  it("rejects when an accepted command's notify does not come within 20 s", async () => {
    vi.useFakeTimers();
    const { actuate } = harness(() => ({ echo: 0 }));
    const outcome = expect(actuate(true)).rejects.toThrow("drew no result");
    await vi.advanceTimersByTimeAsync(20_000);
    await outcome;
  });
});
