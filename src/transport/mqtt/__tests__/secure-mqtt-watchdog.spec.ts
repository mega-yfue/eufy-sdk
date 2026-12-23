import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { nextClient } from "./lazy-engine.js";

/**
 * The security stack's downlink watchdog against a socket that stays connected but delivers nothing: with a reply
 * awaited, 15 s of silence resubscribes at the next 5 s check, 10 s more drops the socket, and the drop is not repeated within 60 s.
 */
type FakeClient = EventEmitter & {
  connected: boolean;
  options: Record<string, unknown>;
  stream: { destroy: ReturnType<typeof vi.fn> };
  publishAsync: ReturnType<typeof vi.fn>;
  subscribeAsync: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
};
const fakeClients: FakeClient[] = [];

vi.mock("mqtt", () => ({
  default: {
    connect: vi.fn(() => {
      const client = new EventEmitter() as FakeClient;
      client.connected = true;
      client.options = {};
      client.stream = { destroy: vi.fn() };
      client.publishAsync = vi.fn(async () => {});
      client.subscribeAsync = vi.fn(async (topic: string) => [{ topic, qos: 1 }]);
      client.unsubscribe = vi.fn();
      fakeClients.push(client);
      return client;
    }),
  },
}));

const { SecureMqtt } = await import("../secure-mqtt.js");

const TOPIC = "cmd/eufy_security/T8000/T8000P0000000000/res";

describe("SecureMqtt downlink watchdog", () => {
  afterEach(() => {
    vi.useRealTimers();
    fakeClients.length = 0;
  });

  it("acts only while a reply is awaited: resubscribes, then reconnects, at most once per 60 s", async () => {
    const m = new SecureMqtt({
      credentials: { endpoint_addr: "h", certificate_pem: "c", private_key: "k", aws_root_ca1_pem: "ca" },
      downlinkWatchdog: true,
    });
    vi.useFakeTimers();
    const p = m.connect();
    const client = await nextClient(fakeClients);
    client.emit("connect");
    await p;
    await m.subscribe([TOPIC]);
    client.emit("message", TOPIC, Buffer.from("{}"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.unsubscribe).not.toHaveBeenCalled();

    client.emit("message", TOPIC, Buffer.from("{}"));
    void m.publish(TOPIC.replace(/res$/, "req"), "{}", { reply: new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.unsubscribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.unsubscribe).toHaveBeenCalledWith([TOPIC]);
    expect(client.subscribeAsync).toHaveBeenCalledTimes(2);
    expect(client.stream.destroy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.stream.destroy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(50_000);
    expect(client.stream.destroy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.stream.destroy).toHaveBeenCalledTimes(2);
    await m.disconnect().catch(() => {});
  });
});
