/**
 * P2P session registry: one {@link P2PSession} per key, opened on demand and coalesced while connecting.
 *
 * It never closes an idle session, as the app never does: the app's only close is app-wide, two minutes after it
 * goes to the background. When the router's ping window ends the pings stop and the device ends the session itself.
 *
 * @module transport/p2p/session-manager
 */
import { noopLogger, type Logger } from "../../core/logger.js";
import type { P2PSession } from "./p2p-session.js";

/** A station's power tier: whether it runs on mains (`wired`) or on its own battery. */
export type PowerTier = "wired" | "battery";

/**
 * A station open was abandoned because its entry was closed or superseded while the factory ran.
 *
 * Distinct from a connect failure: nothing is wrong with the device, the caller's reason to open it
 * simply stopped applying. A speculative caller treats this as a non-event; anyone who asked for the
 * session on a caller's behalf must still surface it.
 */
export class SessionSupersededError extends Error {}

interface SessionEntry {
  session?: P2PSession;
  connecting?: Promise<P2PSession>;
}

export interface SessionManagerOpts {
  /** Diagnostics sink for the open transitions. Omit for silence. */
  logger?: Logger;
}

/**
 * Manages one P2P session per station serial, as the app's native slot table holds one connection per serial.
 * The router builds and wires the actual `P2PSession` (it owns the socket and event fan-out).
 */
export class SessionManager {
  private readonly entries = new Map<string, SessionEntry>();
  /** Invalidates station factories that finish after {@link closeAll}. */
  private generation = 0;
  private readonly logger: Logger;

  constructor(opts: SessionManagerOpts = {}) {
    this.logger = opts.logger ?? noopLogger;
  }

  /** The live session for a station, or `undefined` if not open. */
  get(key: string): P2PSession | undefined {
    return this.entries.get(key)?.session;
  }

  /** Keys of the open sessions. */
  keys(): string[] {
    return [...this.entries].filter(([, e]) => e.session).map(([sn]) => sn);
  }

  /** A plain `Map<key, P2PSession>` snapshot of the open sessions (for `getSessions()` / tests). */
  liveSessions(): Map<string, P2PSession> {
    const m = new Map<string, P2PSession>();
    for (const [sn, e] of this.entries) if (e.session) m.set(sn, e.session);
    return m;
  }

  /** Get or create the lifecycle entry under `key`. */
  private entry(key: string): SessionEntry {
    let e = this.entries.get(key);
    if (!e) {
      e = {};
      this.entries.set(key, e);
    }
    return e;
  }

  /** Register an already-built session for test seeding or an externally assembled connection. */
  register(key: string, session: P2PSession): void {
    this.entry(key).session = session;
  }

  /**
   * Ensure a session to `key` is open, building it via `factory` if cold. Concurrent calls for the
   * same cold station share ONE connect (the `connecting` promise); `factory` builds + wires + awaits
   * `connect()` and resolves the connected session.
   */
  async acquire(
    key: string,
    factory: (register: (session: P2PSession) => void) => Promise<P2PSession>,
  ): Promise<P2PSession> {
    const e = this.entry(key);
    if (e.connecting) {
      this.logger.debug(`[session ${key}] connecting — joining in-flight open`);
      return e.connecting;
    }
    if (e.session) return e.session;
    this.logger.debug(`[session ${key}] connecting now (on demand)`);
    const generation = this.generation;
    const p = factory((session) => (e.session = session));
    e.connecting = p;
    try {
      const session = await p;
      if (generation !== this.generation || this.entries.get(key) !== e) {
        await session.close();
        throw new SessionSupersededError(`P2P session start superseded for ${key}`);
      }
      e.session ??= session;
      this.logger.debug(`[session ${key}] connected`);
      return e.session;
    } finally {
      if (e.connecting === p) e.connecting = undefined;
    }
  }

  /** Drop a station's entry (called from the session's `close` handler). Idempotent. */
  remove(key: string): void {
    this.discard(key);
  }

  /** Close one station now and discard its lifecycle entry. */
  async close(key: string): Promise<void> {
    const entry = this.discard(key);
    if (entry) await entry.session?.close();
  }

  /** Discard one lifecycle entry and return it for its close. */
  private discard(key: string): SessionEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    return entry;
  }

  /** Close every session. */
  async closeAll(): Promise<void> {
    this.generation++;
    const entries = [...this.entries.keys()].flatMap((key) => {
      const entry = this.discard(key);
      return entry ? [entry] : [];
    });
    const results = await Promise.allSettled(entries.map((entry) => entry.session?.close()));
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "multiple P2P sessions failed to close");
  }
}
