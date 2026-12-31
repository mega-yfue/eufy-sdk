import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { MemorySessionStore, type PersistedSession } from "../../../core/store.js";
import type { RtcToken } from "../../rtc/signal-client.js";
import { LoginStatus, MegaHttpClient, type LoginResult } from "../mega-client.js";

/**
 * Whether a stored session is restored for the configured account.
 *
 * `attemptLogin` is stubbed: the seam is "restored, or a fresh login", not how a login itself works.
 * Synthetic throughout.
 */
const EMAIL_A = "account-a@example.invalid";
const EMAIL_B = "account-b@example.invalid";
const STATION = "T8000P0000000000";
const RTC: RtcToken = { aes: "00", contactId: "synthetic-contact", addr: "synthetic.invalid", authTimestamp: 0 };
const THING = { profile: { product_code: "T8000" }, properties: [{ identifier: "synthetic" }] };

const account = (email: string) => createHash("sha256").update(email).digest("hex");
/** The device identity a client derives when neither its config nor its store supplies one. */
const derivedOpenudid = (email: string) =>
  new MegaHttpClient({ email, password: "synthetic", store: new MemorySessionStore() }).openudid;

const storedSession = (extra: Partial<PersistedSession> = {}): PersistedSession => ({
  userId: "synthetic-user",
  accountUserId: "synthetic-user",
  authToken: "synthetic-token",
  region: "us-pr",
  openudid: "SYNTHETIC-UDID",
  shareKey: "00".repeat(16),
  keyIdent: "00".repeat(16),
  tokenExpiresAt: 0,
  savedAt: Date.now(),
  things: [THING],
  rtc: { [STATION]: RTC },
  ...extra,
});

const FRESH: LoginResult = { status: LoginStatus.Ok, session: { userId: "fresh", authToken: "fresh", raw: {} } };

function client(saved: PersistedSession, email: string, openudid?: string) {
  const store = new MemorySessionStore();
  store.save(saved);
  const mega = new MegaHttpClient({ email, password: "synthetic", store, openudid });
  const attemptLogin = vi.fn(async () => FRESH);
  (mega as unknown as { attemptLogin: typeof attemptLogin }).attemptLogin = attemptLogin;
  return { mega, attemptLogin };
}

describe("stored session account", () => {
  it("does not restore a session logged in with another account, and logs in afresh", async () => {
    const { mega, attemptLogin } = client(storedSession({ account: account(EMAIL_A) }), EMAIL_B);
    expect(mega.auth).toBeUndefined();
    expect(await mega.login()).toBe(FRESH);
    expect(attemptLogin).toHaveBeenCalledOnce();
  });

  it("drops another account's signalling logins, and keeps the device identity and thing descriptions", async () => {
    const { mega } = client(storedSession({ account: account(EMAIL_A) }), EMAIL_B);
    expect(mega.rtcToken(STATION)).toBeUndefined();
    expect(mega.openudid).toBe("SYNTHETIC-UDID");
    (mega as unknown as { post: () => Promise<unknown> }).post = () => Promise.reject(new Error("unreachable"));
    expect(await mega.getThingsList(["T8000"])).toEqual({ things_list: [THING] });
  });

  it("restores a session whose email differs only in case", async () => {
    const { mega, attemptLogin } = client(storedSession({ account: account(EMAIL_A) }), EMAIL_A.toUpperCase());
    expect(mega.auth?.authToken).toBe("synthetic-token");
    expect(mega.rtcToken(STATION)).toEqual(RTC);
    expect(await mega.login()).toMatchObject({ session: { raw: { restored: true } } });
    expect(attemptLogin).not.toHaveBeenCalled();
  });

  it("restores a record that carries no account only when its device identity derives from the configured email", () => {
    const saved = storedSession({ openudid: derivedOpenudid(EMAIL_A) });
    expect(client(saved, EMAIL_A).mega.auth?.authToken).toBe("synthetic-token");
    expect(client(saved, EMAIL_B).mega.auth).toBeUndefined();
  });

  it("restores a record that carries no account when its device identity is the configured one", () => {
    const saved = storedSession();
    expect(client(saved, EMAIL_B, "SYNTHETIC-UDID").mega.auth?.authToken).toBe("synthetic-token");
    expect(client(saved, EMAIL_B, "OTHER-UDID").mega.auth).toBeUndefined();
  });

  it("persists the configured account with the session, without its email", () => {
    const store = new MemorySessionStore();
    const mega = new MegaHttpClient({ email: EMAIL_A, password: "synthetic", store }) as unknown as {
      auth_: { userId: string; authToken: string };
      sessionKey: { shareKey: string; keyIdent: string };
      persist: () => void;
    };
    mega.auth_ = { userId: "synthetic-user", authToken: "synthetic-token" };
    mega.sessionKey = { shareKey: "00".repeat(16), keyIdent: "00".repeat(16) };
    mega.persist();
    expect(store.load()?.account).toBe(account(EMAIL_A));
    expect(JSON.stringify(store.load())).not.toContain(EMAIL_A);
  });
});
