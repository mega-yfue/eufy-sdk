import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { nextClient } from "./lazy-engine.js";
import type { EufyDevice } from "../../../core/types.js";

/**
 * `SecureMqtt`'s subscribe paths against the MQTT engine's SUBACK behaviour: one refused grant rejects
 * the whole `subscribeAsync` with `Subscribe error: Unspecified error` and the SUBACK attached as
 * `packet`. The fake client reproduces exactly that, per request.
 */
type FakeClient = EventEmitter & {
  end: ReturnType<typeof vi.fn>;
  publishAsync: ReturnType<typeof vi.fn>;
  subscribeAsync: ReturnType<typeof vi.fn>;
};
const fakeClients: FakeClient[] = [];
let refused = new Set<string>();
let broken: Error | undefined;
let silent = new Set<string>();

function suback(topics: readonly string[]): Promise<unknown> {
  if (broken) return Promise.reject(broken);
  if (topics.some((t) => silent.has(t))) return new Promise(() => {});
  const granted = topics.map((t) => (refused.has(t) ? 128 : 1));
  if (granted.some((g) => g & 0x80)) {
    return Promise.reject(Object.assign(new Error("Subscribe error: Unspecified error"), { packet: { granted } }));
  }
  return Promise.resolve(topics.map((topic, i) => ({ topic, qos: granted[i] })));
}

vi.mock("mqtt", () => ({
  default: {
    connect: vi.fn(() => {
      const client = new EventEmitter() as FakeClient;
      client.end = vi.fn();
      client.publishAsync = vi.fn(async () => {});
      client.subscribeAsync = vi.fn((topic: string | string[]) => suback(Array.isArray(topic) ? topic : [topic]));
      fakeClients.push(client);
      return client;
    }),
  },
}));

const { SecureMqtt } = await import("../secure-mqtt.js");

const CREDS = {
  endpoint_addr: "aiot-mqtt-eu.anker.com",
  certificate_pem: "cert",
  private_key: "key",
  aws_root_ca1_pem: "ca",
  thing_name: "u000-eufy_mega",
  app_name: "eufy_mega",
};

const VACUUM = {
  sn: "T2000P0000000000",
  model: "T2000",
  category: "eufy_home",
  deviceClass: "vacuum",
} as unknown as EufyDevice;

async function connected() {
  const m = new SecureMqtt({ credentials: CREDS });
  const errors: Error[] = [];
  m.on("error", (e: Error) => errors.push(e));
  const p = m.connect();
  (await nextClient(fakeClients)).emit("connect");
  await p;
  return { m, errors, client: fakeClients[0]! };
}

describe("SecureMqtt.subscribeDevice — a partly refused line", () => {
  beforeEach(() => {
    fakeClients.length = 0;
    refused = new Set();
    broken = undefined;
  });

  it("resolves when only some legs are refused, reporting each refused one", async () => {
    const { m, errors, client } = await connected();
    refused = new Set([`biz/eufy_home/T2000/${VACUUM.sn}/req`, `dt/eufy_home/T2000/${VACUUM.sn}/param_info`]);

    await expect(m.subscribeDevice(VACUUM)).resolves.toBeUndefined();

    expect(client.subscribeAsync).toHaveBeenCalledTimes(4);
    expect(errors.map((e) => e.message)).toEqual([
      `subscribe ${VACUUM.sn}: "biz/eufy_home/T2000/${VACUUM.sn}/req" denied on credential scope "eufy_mega"`,
      `subscribe ${VACUUM.sn}: "dt/eufy_home/T2000/${VACUUM.sn}/param_info" denied on credential scope "eufy_mega"`,
    ]);
  });

  it("throws when every leg is refused", async () => {
    const { m } = await connected();
    refused = new Set([
      `cmd/eufy_home/T2000/${VACUUM.sn}/res`,
      `biz/eufy_home/T2000/${VACUUM.sn}/res`,
      `biz/eufy_home/T2000/${VACUUM.sn}/req`,
      `dt/eufy_home/T2000/${VACUUM.sn}/param_info`,
    ]);

    await expect(m.subscribeDevice(VACUUM)).rejects.toThrow(/every topic denied on credential scope "eufy_mega"/);
  });

  it("subscribes a security device whose subscribe failed again before publishing to it, as the app's doPublish", async () => {
    const { m, client } = await connected();
    const lock = { sn: "T8500P0000000000", model: "T8500", category: "eufy_security" } as unknown as EufyDevice;
    broken = new Error("client disconnecting");
    await expect(m.subscribeDevice(lock)).rejects.toThrow("client disconnecting");
    broken = undefined;

    await m.publish(`cmd/eufy_security/T8500/${lock.sn}/req`, "{}");
    await m.publish(`cmd/eufy_security/T8500/${lock.sn}/req`, "{}");

    expect(client.subscribeAsync.mock.calls.map(([t]) => t)).toEqual([
      `cmd/eufy_security/T8500/${lock.sn}/res`,
      `cmd/eufy_security/T8500/${lock.sn}/res`,
    ]);
    expect(client.subscribeAsync.mock.invocationCallOrder[1]).toBeLessThan(
      client.publishAsync.mock.invocationCallOrder[0]!,
    );
  });

  it("rethrows a failure that carries no SUBACK", async () => {
    const { m } = await connected();
    broken = new Error("client disconnecting");

    await expect(m.subscribeDevice(VACUUM)).rejects.toThrow("client disconnecting");
  });
});

describe("SecureMqtt.subscribe — explicit filters", () => {
  beforeEach(() => {
    fakeClients.length = 0;
    refused = new Set();
    broken = undefined;
  });

  it("answers the granted filters and drops the refused ones", async () => {
    const { m } = await connected();
    refused = new Set(["dt/app/pn/sn/state_info"]);

    await expect(m.subscribe(["dt/app/pn/sn/param_info", "dt/app/pn/sn/state_info"])).resolves.toEqual([
      "dt/app/pn/sn/param_info",
    ]);
  });
});

describe("SecureMqtt resubscribe", () => {
  beforeEach(() => {
    fakeClients.length = 0;
    refused = new Set();
    broken = undefined;
    silent = new Set();
  });

  it("retries a refused device topic every resubscribeMs until granted, as the app's checkSubFail", async () => {
    vi.useFakeTimers();
    try {
      const m = new SecureMqtt({ credentials: CREDS, resubscribeMs: 5000 });
      m.on("error", () => {});
      const p = m.connect();
      (await nextClient(fakeClients)).emit("connect");
      await p;
      const client = fakeClients[0]!;
      const topic = "biz/eufy_home/T2000/T2000P0000000000/req";
      refused = new Set([topic]);
      await m.subscribeDevice(VACUUM);
      const asked = () => client.subscribeAsync.mock.calls.filter(([t]) => t === topic).length;
      expect(asked()).toBe(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(asked()).toBe(2);
      refused = new Set();
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(15000);
      expect(asked()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resubscribes the cmd topic at once when its first SUBACK is not back in 10 s, then retries it untimed", async () => {
    vi.useFakeTimers();
    try {
      const warned: string[] = [];
      const logger = { debug() {}, info() {}, warn: (msg: string) => warned.push(msg), error() {} };
      const m = new SecureMqtt({ credentials: CREDS, resubscribeMs: 5000, logger });
      m.on("error", () => {});
      const p = m.connect();
      (await nextClient(fakeClients)).emit("connect");
      await p;
      const client = fakeClients[0]!;
      const cmd = `cmd/eufy_home/T2000/${VACUUM.sn}/res`;
      const asked = (topic: string) => client.subscribeAsync.mock.calls.filter(([t]) => t === topic).length;
      silent = new Set([cmd]);
      const subscribed = m.subscribeDevice(VACUUM);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(subscribed).resolves.toBeUndefined();
      expect(asked(cmd)).toBe(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(warned.filter((w) => w.includes("no SUBACK"))).toHaveLength(1);
      silent = new Set();
      await vi.advanceTimersByTimeAsync(5000);
      const settled = asked(cmd);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(asked(cmd)).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a device's other topics untimed, as the app times only the cmd topic", async () => {
    vi.useFakeTimers();
    try {
      const m = new SecureMqtt({ credentials: CREDS, resubscribeMs: 5000 });
      m.on("error", () => {});
      const p = m.connect();
      (await nextClient(fakeClients)).emit("connect");
      await p;
      const client = fakeClients[0]!;
      const biz = `biz/eufy_home/T2000/${VACUUM.sn}/req`;
      silent = new Set([biz]);
      void m.subscribeDevice(VACUUM);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(client.subscribeAsync.mock.calls.filter(([t]) => t === biz)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
