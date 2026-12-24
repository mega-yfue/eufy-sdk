/**
 * Secure MQTT ("smqtt") — Anker AIoT broker, mutual-TLS.
 *
 * Broker: mqtts://aiot-mqtt-{region}.anker.com:8883. Credentials come from the
 * mega API `get_user_mqtt_info` call: a per-user client certificate + RSA key,
 * and a server CA (the `aws_root_ca1_pem` field, despite the name, is a GoDaddy
 * root). The default clientId is the cert CN = `{user_id}-{app_name}`.
 *
 * Topic vocabulary and the per-line credential scope live in `./topics.ts` — publish to `/req`
 * (cloud→device commands), subscribe to whichever inbound legs that line uses. Granted for eufy_mega +
 * eufy_home devices; eufy_security (cameras) are DENIED here (they use P2P) — see src/types.ts
 * classifyDevice.
 */
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import type { MqttClient } from "mqtt";
import { loadMqtt } from "./engine.js";
import type { EufyDevice, RealtimeMessage, RealtimeTransport } from "../../core/types.js";
import { noopLogger, type Logger } from "../../core/logger.js";
import { parseSecureTopic, subscribeTopics } from "./topics.js";

/**
 * The bit a SUBACK return code carries when the broker refused the filter (`0x80` in MQTT 3.1.1, any
 * code at or above it in MQTT 5). AWS IoT answers a policy-denied topic filter with such a grant
 * instead of failing the SUBSCRIBE, so a wrong-scope credential is refused per topic, not per request.
 */
const SUBACK_FAILURE = 0x80;

/**
 * Whether a rejected `subscribeAsync` is the broker refusing the filter. The MQTT engine rejects the
 * WHOLE request when any one grant has the {@link SUBACK_FAILURE} bit (`Subscribe error: Unspecified
 * error`) and attaches the SUBACK it received as `packet`. A rejection that carries no SUBACK — a
 * dropped connection, a client that is not connected — is a transport failure and answers false.
 */
function isRefusal(err: unknown): boolean {
  const granted = (err as { packet?: { granted?: unknown } } | null)?.packet?.granted;
  return Array.isArray(granted) && granted.some((g) => typeof g === "number" && (g & SUBACK_FAILURE) !== 0);
}

/** How long a SUBSCRIBE waits for its SUBACK, the app's `SUBACK_TIMEOUT_MILLIS`. */
const SUBACK_TIMEOUT_MS = 10_000;

/** The rejection of a subscribe whose SUBACK did not come back within {@link SUBACK_TIMEOUT_MS}. */
const SUBACK_LOST = new Error(`no SUBACK within ${SUBACK_TIMEOUT_MS} ms`);

/**
 * Per-user mTLS credentials as returned by get_user_mqtt_info.
 *
 * Broker credentials as the cloud returns them — internal transport detail.
 * @internal
 */
export interface SecureMqttCredentials {
  /** Broker host, e.g. aiot-mqtt-eu.anker.com (port assumed 8883). */
  endpoint_addr: string;
  endpoint_port?: number;
  /** PEM client certificate (CN = {user_id}-{app_name}). */
  certificate_pem: string;
  /** PEM client private key. */
  private_key: string;
  /** PEM server CA (field is misleadingly named aws_root_ca1_pem — it's a GoDaddy root). */
  aws_root_ca1_pem: string;
  /** Default clientId (cert CN = thing_name). */
  thing_name?: string;
  /** App scope the cert is granted for (the `{app_name}` topic segment) — e.g. `eufy_mega`. */
  app_name?: string;
  /** The account/user id the cert is bound to. */
  user_id?: string;
}

/**
 * Construction options for the internal broker client.
 * @internal
 */
export interface SecureMqttOptions {
  credentials: SecureMqttCredentials;
  clientId?: string;
  /**
   * mqtt.js's own `reconnectPeriod` (ms) — auto-reconnect on an unexpected drop. Default `5000`,
   * right for the one long-lived connection (the facade's auto-started `this.transport`). A **one-shot**
   * connection (opened for a single command, torn down right after — see `MqttCommandRouter.ensureSecurityMqttFor`)
   * must pass `0` here: with a nonzero period, a connect that never establishes (or drops right after)
   * leaves the underlying mqtt.js client retrying against that instance forever, orphaned in the
   * background — {@link SecureMqtt.connect} rejecting/resolving doesn't stop it, only `end()` does, and
   * a one-shot caller has no reason to ever call `end()` again after its one command is done.
   */
  reconnectPeriod?: number;
  /** Keepalive in seconds; default 60. The app's security and light stacks use 300. */
  keepaliveS?: number;
  /**
   * The app's `MqttConnectOption` reconnect: wait `minS` doubling up to `maxS` between attempts, give up after
   * `attempts` (4, 64, 10 in the app). Replaces {@link reconnectPeriod} when set.
   */
  backoff?: { minS: number; maxS: number; attempts: number };
  /**
   * Retry every refused device topic this often until granted, as the app's `checkSubFail` does every 5000 ms.
   * Set, a device's cmd topic whose first SUBACK is not back in {@link SUBACK_TIMEOUT_MS} is resubscribed at once,
   * then retried the same way.
   */
  resubscribeMs?: number;
  /** Run the security stack's downlink watchdog, as the app's `MqttDownlinkWatchdog` does. */
  downlinkWatchdog?: boolean;
  /** Diagnostics sink. Omit for silence. */
  logger?: Logger;
}

/**
 * The broker client. Internal transport; a host reaches appliances through the capability surface.
 * @internal
 */
export class SecureMqtt extends EventEmitter implements RealtimeTransport {
  readonly kind = "smqtt" as const;
  private client?: MqttClient;
  /**
   * The in-flight or established connect. A client ID is exclusive at the broker, so a second mqtt.js
   * client under the same ID evicts the first, which reconnects and evicts it back, forever; `connect()`
   * therefore hands a later caller this same attempt instead of opening a rival. Cleared when the
   * attempt fails and on `disconnect()`, so a caller can still retry or deliberately reconnect.
   */
  private connecting?: Promise<void>;
  private readonly o: SecureMqttOptions;
  /** Device topics the broker refused, retried every {@link SecureMqttOptions.resubscribeMs}. */
  private readonly refused = new Set<string>();
  /** Security devices by serial whose last subscribe got no grant, subscribed again before a publish to them. */
  private readonly unsubscribed = new Map<string, EufyDevice>();
  private resubscribe?: ReturnType<typeof setInterval>;
  private readonly logger: Logger;
  /** Reconnect attempts since the last connect, against {@link SecureMqttOptions.backoff}. */
  private attempt = 0;
  /** The backoff ran out of attempts and ended the client; {@link restart} reconnects it. */
  private gaveUp = false;
  /** Every topic the broker granted, resubscribed by the downlink watchdog. */
  private readonly grantedTopics = new Set<string>();
  /** When the last message came down; unset until the first one. */
  private lastInboundAt?: number;
  /** Replies a {@link publish} awaits, and when the first of them started. */
  private pending = 0;
  private windowStartedAt = 0;
  /** When the watchdog last resubscribed in this silence, and when it last reconnected. */
  private resubscribedAt?: number;
  private reconnectedAt?: number;
  private watchdog?: ReturnType<typeof setInterval>;

  constructor(opts: SecureMqttOptions) {
    super();
    this.o = opts;
    this.logger = opts.logger ?? noopLogger;
  }

  get id(): string {
    return this.o.clientId ?? this.o.credentials.thing_name ?? "";
  }

  /** The app scope the credentials are granted for (`app_name`), when they state one. */
  get appName(): string | undefined {
    return this.o.credentials.app_name;
  }

  /** Connect, joining the attempt in `connecting` when one is already opening or open. */
  async connect(): Promise<void> {
    this.connecting ??= this.open().catch((error: unknown) => {
      this.connecting = undefined;
      throw error;
    });
    return await this.connecting;
  }

  /** Open the broker connection, resolving once it is established. */
  private async open(): Promise<void> {
    // The engine, not at import: see ./engine.ts. This method already returned a promise, so awaiting
    // a module load in front of a TLS connect changes nothing a caller can observe.
    const mqtt = await loadMqtt();
    const c = this.o.credentials;
    const scope = c.app_name ?? "default";
    const port = c.endpoint_port ?? 8883;
    const backoff = this.o.backoff;
    return await new Promise((resolve, reject) => {
      const client = mqtt.connect(`mqtts://${c.endpoint_addr}:${port}`, {
        clientId: this.id,
        cert: c.certificate_pem,
        key: c.private_key,
        ca: c.aws_root_ca1_pem,
        protocolVersion: 4,
        keepalive: this.o.keepaliveS ?? 60,
        clean: true,
        reconnectPeriod: backoff ? backoff.minS * 1000 : (this.o.reconnectPeriod ?? 5000),
        rejectUnauthorized: true,
        // mqtt.js otherwise builds 65,536 two-byte Buffers on the first packet: 6.6 MB of heap, held for good.
        writeCache: false,
      });
      if (backoff) {
        client.on("connect", () => {
          this.attempt = 0;
          client.options.reconnectPeriod = backoff.minS * 1000;
        });
        client.on("reconnect", () => {
          if (++this.attempt > backoff.attempts) {
            this.gaveUp = true;
            client.end(true);
          }
          client.options.reconnectPeriod = Math.min(backoff.minS * 2 ** this.attempt, backoff.maxS) * 1000;
        });
      }
      this.client = client;
      let settled = false;
      client.on("connect", () => {
        if (this.o.downlinkWatchdog && !this.watchdog) {
          this.watchdog = setInterval(() => this.checkDownlink(), 5000);
          this.watchdog.unref?.();
        }
        if (!settled) {
          settled = true;
          resolve();
        }
        this.emit("connect");
      });
      client.on("connect", () => this.logger.info(`[smqtt] connected (${scope})`));
      client.on("reconnect", () => this.logger.warn("[smqtt] reconnecting"));
      client.on("close", () => this.emit("disconnect", "close"));
      client.on("error", (err) => {
        this.logger.warn(`[smqtt] socket error (${scope}): ${err.message}`);
        this.emit("error", err);
        if (!settled) {
          settled = true;
          // A connect that never established would otherwise leave this mqtt.js client alive,
          // retrying every `reconnectPeriod` forever with nothing left owning it (the caller only
          // has the rejected promise, no handle to end() with) — end it here so an errored connect
          // never orphans a background client.
          client.end(true);
          reject(err);
        }
      });
      client.on("message", (topic, payload) => {
        this.lastInboundAt = Date.now();
        this.resubscribedAt = undefined;
        const sn = parseSecureTopic(topic)?.sn;
        let raw: unknown = payload;
        try {
          raw = JSON.parse(payload.toString("utf-8"));
        } catch {
          /* keep buffer */
        }
        const msg: RealtimeMessage = { deviceSn: sn, topic, raw };
        this.emit("message", msg);
      });
    });
  }

  /**
   * Subscribe every inbound leg this device's line uses (see `topics.ts` — one `/res` for most lines,
   * four topics for `eufy_life` and the clean line).
   *
   * The grants are INSPECTED, not assumed: AWS IoT refuses a policy-denied filter with a
   * {@link SUBACK_FAILURE} grant rather than failing the connection. A denied topic is reported via
   * `error` naming the credential scope; only an all-denied device throws, so a line that grants its
   * state channel but refuses (say) a business leg still works.
   */
  async subscribeDevice(device: EufyDevice): Promise<void> {
    if (device.category === "eufy_security") this.unsubscribed.set(device.sn, device);
    const topics = [...subscribeTopics(device)];
    const { denied, lost } = await this.subscribeEach(topics, topics[0]);
    this.retryRefused(denied);
    this.retryRefused(lost, true);
    const scope = this.o.credentials.app_name ?? "default";
    if (denied.length === topics.length) {
      throw new Error(
        `subscribe ${device.sn}: every topic denied on credential scope "${scope}" — ` +
          `this line's topics are granted to a different scope (${denied.join(", ")})`,
      );
    }
    this.unsubscribed.delete(device.sn);
    for (const topic of denied) {
      this.emit("error", new Error(`subscribe ${device.sn}: "${topic}" denied on credential scope "${scope}"`));
    }
  }

  /**
   * Subscribe to explicit topic filters, returning the topics that were granted. A scope-denied filter
   * is dropped from the result instead of throwing — callers that need every leg check the returned
   * list. Used by lines whose topic vocabulary isn't the eufy `subscribeTopics` shape (e.g. Anker Solix
   * `dt/{app}/{pn}/{sn}`).
   */
  async subscribe(topics: string[]): Promise<string[]> {
    return (await this.subscribeEach(topics)).granted;
  }

  /**
   * Subscribe each filter in a SUBSCRIBE of its own and split the outcome into granted vs refused.
   *
   * One request per filter because the MQTT engine treats a SUBACK as all-or-nothing: one refused grant
   * rejects the whole request, and it forgets EVERY filter of that request for resubscription after a
   * reconnect — so a batch holding one denied leg would lose the granted legs on the next drop. Alone,
   * a refused filter costs only itself. A rejection that carries no SUBACK is a transport failure and
   * is thrown.
   *
   * The cost is one SUBSCRIBE and one SUBACK per filter instead of one per device — four for a
   * four-leg line. They are sent concurrently, so the wall-clock cost is one round trip. Folding them
   * back into one request brings back the lost resubscription.
   */
  private async subscribeEach(
    topics: readonly string[],
    timed?: string,
  ): Promise<{ granted: string[]; denied: string[]; lost: string[] }> {
    const client = this.client;
    if (!client) throw new Error("SecureMqtt not connected");
    const outcomes = await Promise.allSettled(topics.map((topic) => this.subscribeOne(client, topic, topic === timed)));
    const granted: string[] = [];
    const denied: string[] = [];
    const lost: string[] = [];
    outcomes.forEach((outcome, i) => {
      const topic = topics[i]!;
      if (outcome.status === "fulfilled") {
        granted.push(topic);
        this.grantedTopics.add(topic);
        return;
      }
      if (outcome.reason === SUBACK_LOST) {
        this.logger.warn(`[smqtt] subscribe ${topic}: ${SUBACK_LOST.message}`);
        lost.push(topic);
        return;
      }
      if (!isRefusal(outcome.reason)) throw outcome.reason;
      denied.push(topic);
    });
    return { granted, denied, lost };
  }

  /** One SUBSCRIBE, rejected with {@link SUBACK_LOST} after {@link SUBACK_TIMEOUT_MS} when `timed` and the retry is on. */
  private async subscribeOne(client: MqttClient, topic: string, timed: boolean): Promise<unknown> {
    const sub = client.subscribeAsync(topic, { qos: 1 });
    if (!timed || !this.o.resubscribeMs) return await sub;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lost = new Promise<never>(
      (_resolve, reject) => (timer = setTimeout(() => reject(SUBACK_LOST), SUBACK_TIMEOUT_MS)),
    );
    return await Promise.race([sub, lost]).finally(() => clearTimeout(timer));
  }

  /**
   * Publish a raw payload to an MQTT topic (the command leg — `cmd/{app}/{pn}/{sn}/req`). The `body`
   * is a pre-built envelope the caller supplies (the command router builds it). QoS 1 by default (the
   * broker acks). This is the outbound leg — commands, alongside the receive-only `/res` subscriptions.
   *
   * NOTE: which cert scope is used does NOT gate publishing to a security device's topic — an
   * `eufy_mega`-scoped cert and an `eufy_security`-scoped cert get the identical grant/deny
   * pattern. What actually matters is landing on the broker cluster the device's session lives on
   * (`ensureSecurityMqttFor` — a lock's is the `security-mqtt-*` cluster, which shares no routing with
   * the `aiot-mqtt-*` one).
   *
   * A security device left unsubscribed is subscribed first, waited on for 1 s at most and published to whatever
   * the outcome, as the app's `SecurityMqttService.doPublish` runs `ensureSubscribed`.
   * A `reply` the caller awaits holds the downlink watchdog's request window open until it settles.
   */
  async publish(
    topic: string,
    body: string | Buffer,
    opts: { qos?: 0 | 1 | 2; reply?: Promise<unknown> } = {},
  ): Promise<void> {
    if (!this.client) throw new Error("SecureMqtt not connected");
    const device = this.unsubscribed.get(parseSecureTopic(topic)?.sn ?? "");
    if (device)
      await Promise.race([this.subscribeDevice(device).catch(() => {}), sleep(1000, undefined, { ref: false })]);
    if (opts.reply) {
      if (!this.pending++) {
        this.windowStartedAt = Date.now();
        this.resubscribedAt = undefined;
      }
      const done = (): void => void this.pending--;
      opts.reply.then(done, done);
    }
    await this.client.publishAsync(topic, body, { qos: opts.qos ?? 1 });
  }

  /**
   * The app's `MqttDownlinkWatchdog.check`, run every 5000 ms while connected: with a reply awaited and any message
   * ever come down, 15 000 ms with nothing come down since the later of that message and the window's start
   * unsubscribes and resubscribes every granted topic; still silent 10 000 ms later, the socket is dropped so the
   * client reconnects, at most once per 60 000 ms.
   */
  private checkDownlink(): void {
    const client = this.client;
    if (!client?.connected || !this.pending || this.lastInboundAt === undefined) return;
    const now = Date.now();
    if (now - Math.max(this.lastInboundAt, this.windowStartedAt) < 15_000) return;
    if (this.resubscribedAt === undefined) {
      this.resubscribedAt = now;
      this.logger.warn("[smqtt] downlink silent, resubscribing");
      const topics = [...this.grantedTopics];
      client.unsubscribe(topics);
      void this.subscribeEach(topics).catch((e: unknown) =>
        this.logger.debug(`[smqtt] resubscribe failed: ${e instanceof Error ? e.message : e}`),
      );
      return;
    }
    if (now - this.resubscribedAt < 10_000) return;
    if (this.reconnectedAt !== undefined && now - this.reconnectedAt < 60_000) return;
    this.reconnectedAt = now;
    this.logger.warn("[smqtt] downlink still silent, reconnecting");
    client.stream.destroy();
  }

  /**
   * Queue `topics` for the periodic resubscribe, starting it when the option asks for one. `now` also resubscribes
   * them at once when no round is running, as the app's `checkSubFail` retries before its first wait.
   */
  private retryRefused(topics: readonly string[], now = false): void {
    const every = this.o.resubscribeMs;
    if (!every || !topics.length) return;
    for (const topic of topics) this.refused.add(topic);
    const retry = (): void => {
      if (!this.client) return;
      void this.subscribeEach([...this.refused]).then(
        ({ granted }) => {
          for (const topic of granted) this.refused.delete(topic);
          if (!this.refused.size) this.stopResubscribe();
        },
        (e: unknown) => this.logger.debug(`[smqtt] resubscribe failed: ${e instanceof Error ? e.message : e}`),
      );
    };
    if (now && !this.resubscribe) retry();
    this.resubscribe ??= setInterval(retry, every);
    this.resubscribe.unref?.();
  }

  private stopResubscribe(): void {
    clearInterval(this.resubscribe);
    this.resubscribe = undefined;
  }

  /**
   * Reconnect a client its backoff gave up on, the same client id and subscriptions with a fresh attempt count,
   * as the app's clean line `reconnectMqtt` / `startConnect` revive a lost pipe; a no-op while it is connected or
   * still retrying.
   */
  restart(): void {
    if (!this.gaveUp || !this.client) return;
    this.gaveUp = false;
    this.attempt = 0;
    this.client.options.reconnectPeriod = (this.o.backoff?.minS ?? 0) * 1000;
    this.client.reconnect();
  }

  async disconnect(): Promise<void> {
    this.stopResubscribe();
    this.refused.clear();
    clearInterval(this.watchdog);
    this.watchdog = undefined;
    this.grantedTopics.clear();
    this.connecting = undefined;
    await this.client?.endAsync(true);
    this.client = undefined;
  }
}
