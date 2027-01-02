/**
 * Mega (Anker AIoT) HTTP client — algo_ecdh signed transport.
 *
 * Login flow (verified shape against the iOS Mega app):
 *   1. estimate_domain (no auth) on mega-{region}.eufy.com → real region shard.
 *   2. ONE ECDH key exchange per region on app-openapi-{region}.eufy.com — the
 *      resulting shareKey + X-Key-Ident sign EVERY later call (openapi/passport/app-*).
 *   3. /passport/login on app-passport-{region}.eufy.com with an ECDH-encrypted
 *      password (one-shot vs the static server key).
 *   4. Authed data calls on app-{service}-{region}.eufy.com.
 *
 * Bodies are AES-128-CBC(shareKey) base64; x-signature = HMAC over ts+once+encBody.
 */
import { createCipheriv, createDecipheriv, createHash, pbkdf2, randomBytes, randomInt } from "node:crypto";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import {
  type SessionEntry,
  EUFYLIFE_LOCAL_KEY_HEX,
  decryptBody,
  encryptBody,
  finishKeyExchange,
  gtoken,
  prepareKeyExchange,
  signRequest,
} from "../../core/crypto.js";
import { MemorySessionStore, isSessionValid, type PersistedSession, type SessionStore } from "../../core/store.js";
import type { RtcToken } from "../rtc/signal-client.js";
import type { VoiceClip } from "../../core/contracts.js";
import { noopLogger, type Logger } from "../../core/logger.js";
import type { EufyDevice } from "../../core/types.js";
import type { SecureMqttCredentials } from "../mqtt/secure-mqtt.js";
import { withoutTokenEcho } from "../token-echo.js";
import { downloadMediaResource, mediaFailureError, MediaDownloadAuthenticationError } from "./media-download.js";
import { randomPhoneModel, randomUserAgent } from "./phone-model.js";
import { normalizePushImage } from "./decodeImageV1.js";
import { loginCredentials, readLoginReply, signedHeaders } from "./passport.js";
import type { TuyaCommandRouter } from "../tuya/command-router.js";

export type RegionShard = "eu-pr" | "us-pr";

/**
 * Construction options for the internal HTTP client.
 * @internal
 */
export interface MegaClientConfig {
  email: string;
  password: string;
  /** Two-letter account country code (e.g. "GB", "US", "DE"). Routes the region. */
  countryCode?: string;
  /** Force a region shard, skipping estimate_domain. */
  region?: RegionShard;
  appName?: string;
  appVersion?: string;
  /**
   * Phone model reported to the cloud as this install's device. Defaults to a realistic, RANDOM model
   * (see {@link randomPhoneModel}) seeded by `openudid` so it is stable across runs — this keeps many
   * SDK installs from all reporting one identical model. An explicit value pins a fixed identity.
   */
  phoneModel?: string;
  /** OS version string reported in headers. */
  osVersion?: string;
  /** Stable per-install device id (the auth token binds to it). Derived from email if absent. */
  openudid?: string;
  /**
   * `user-agent` sent on the push-media download path (`downloadMedia`/`downloadImage`). Defaults to a
   * realistic Android string consistent with `phoneModel` and seeded by `openudid` (stable across runs);
   * an explicit value pins a fixed one. Not the account identity — that's `phoneModel`.
   */
  mediaUserAgent?: string;
  /**
   * Acting name written into the commands that carry an actor field — guard mode (`user_name`), a
   * lock's acting username. Trimmed, and blank counts as unset: the default is the account's
   * `MegaHttpClient.accountName`. Attribution only — the device stores it for its own activity record.
   */
  accountName?: string;
  /** Persist + reuse the session (token + session key) across runs. Default: in-memory. */
  store?: SessionStore;
  /** Diagnostics sink. Omit for silence; pass a `Logger` (or `new ConsoleLogger()`) to see logs. */
  logger?: Logger;
}

interface ApiEnvelope<T> {
  code: number;
  msg?: string;
  data: T;
  /** HMAC of the request's `X-Request-Ts`, `X-Request-Once` and the reply's encrypted `data`. */
  signature?: string;
}

/**
 * A decrypted reply body, gunzipped when it carries the gzip magic (`1f 8b`, at least 18 bytes), as the app's
 * `NetworkDecryptResponseUtil` reads an `algorithm_ecdh_gzip` reply.
 */
function inflated(plain: Buffer): Buffer {
  return plain.length >= 18 && plain[0] === 0x1f && plain[1] === 0x8b ? gunzipSync(plain) : plain;
}

/** Parse a response body as JSON, falling back to the raw text (mirrors axios' default transform). */
function parseMaybeJson(text: string): unknown {
  if (text.length === 0) return "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * A mega API call the server answered with a non-zero envelope code, carrying that code rather than only a
 * message.
 *
 * The retry/auth logic here already decides what to do by NUMBER (4416, 10000, 4404, 26084), so the number is
 * the authoritative fact about which condition was hit. Formatting it into a message and throwing a bare
 * `Error` left every caller that needs to tell one condition from another parsing this module's message
 * format back apart — a decision that belongs to the layer that owns the wire, not to whoever reads it.
 */
export class MegaApiError extends Error {
  constructor(
    message: string,
    /** The envelope's `code`, or undefined when the failure produced no envelope. */
    readonly code: number | undefined,
    /** The HTTP status the envelope arrived with. */
    readonly status: number | undefined,
  ) {
    super(message);
    this.name = "MegaApiError";
  }
}

/**
 * Thrown when a persisted/expired session is rejected (401). Re-login to recover.
 *
 * It carries the rate the client has already worked out for replacing a rejected token, because the
 * rejection is where that rate stops being the client's alone: a login driven from here spends the same
 * session the client's own recovery would have, and repeated logins are what makes an account start
 * demanding captchas. {@link retryAfterMs} is how long the next replacement is barred for, and
 * {@link contended} whether this rejection landed inside that bar — the shape repeated displacement has.
 */
export class SessionExpiredError extends Error {
  /**
   * How long the next session replacement is barred for, in milliseconds; `0` when nothing bars one now.
   *
   * The remainder of the client's own hold-off, which doubles per consecutive replacement and is capped —
   * and which every replacement extends, whether the client spent it or a login made on this error did.
   */
  readonly retryAfterMs: number;
  /**
   * Whether this rejection landed inside that bar — a token replaced recently and rejected again since.
   *
   * That is the shape displacement by another client signed in on this account has, where replacing the
   * token again only trades one login for another. It is not proof of one, since a cloud refusing to
   * re-issue the session looks the same.
   */
  readonly contended: boolean;

  constructor(message: string, opts: { retryAfterMs?: number; contended?: boolean } = {}) {
    super(message);
    this.name = "SessionExpiredError";
    this.retryAfterMs = opts.retryAfterMs ?? 0;
    this.contended = opts.contended ?? false;
  }
}

/**
 * eufy cloud gateway error codes — the numeric `code` carried in a response envelope alongside the
 * HTTP status.
 *
 * PROVENANCE — backend-only. These numbers are NOT hardcoded anywhere in the app: verified absent from
 * the v6 APK's Java sources, resources, every native `.so` (including the Flutter `libapp.so`) and the
 * Hermes bundles. The app reacts to the *condition* via generic logout handling + user-facing strings
 * (e.g. `account_login_log_out_notice` — "logged in on another device"), not by matching the code. So a
 * code here is known only from an observed live response; add new ones the same way.
 *
 * Internal: these are gateway mechanics, not a surface a host acts on — the transport already turns the
 * conditions that matter into a typed outcome (`SessionExpiredError`, `LoginStatus.Captcha`). Exported
 * only so the transport's own specs can name a code instead of repeating the number.
 * @internal
 */
export const EufyCloudErrorCode = {
  /**
   * Session kicked out — the account logged in on another device (eufy enforces ~one active session
   * per account). Arrives as HTTP 401 with this `code`; the human message wording varies across
   * endpoints ("...kicked out", "token error", ...), which is why the classifier keys off this code
   * and only falls back to message parsing.
   */
  SESSION_KICKED: 26084,
  /**
   * "get identity error" (usually HTTP 463) — the gateway no longer knows our `x-key-ident`; the ECDH
   * session key was rotated/expired server-side (common after a restored session sits idle for days).
   * The auth token may still be fine, so this triggers a one-shot key re-exchange before the request
   * is treated as a dead session.
   */
  IDENTITY_KEY_STALE: 4404,
  /** Signature invalid — the wrong per-host `content-type` was tried; expected during the content-type
   *  probe and retried on the alternate type (not a real failure). */
  SIGNATURE_INVALID: 4416,
  /** Generic gateway "try again" seen during the same content-type probe; retried, not surfaced. */
  PROBE_RETRY: 10000,
  /** Captcha required before login can proceed — fetch a challenge and solve it. */
  CAPTCHA_REQUIRED: 100032,
  /** Captcha answer was wrong — fetch a fresh challenge and re-solve. */
  CAPTCHA_WRONG: 100033,
  /** The account lives on another region than the one asked: run `estimate_domain` again and retry once. */
  DOMAIN_MISMATCH: 26502,
} as const;
/**
 * Any one of the gateway error codes above.
 * @internal
 */
export type EufyCloudErrorCode = (typeof EufyCloudErrorCode)[keyof typeof EufyCloudErrorCode];

/**
 * The raw login reply shape — internal; a host reads the `LoginResult` union.
 * @internal
 */
export interface MegaLoginResult {
  userId: string;
  authToken: string;
  geoKey?: string;
  raw: Record<string, unknown>;
}

/**
 * The status discriminant of a {@link LoginResult}. Compare `result.status` against these constants
 * (e.g. `if (r.status === LoginStatus.Captcha)`).
 */
export const LoginStatus = {
  /** Authenticated — `result.session` carries the token. */
  Ok: "ok",
  /** Solve `result.image` and call `solveCaptcha(answer)`. */
  Captcha: "captcha",
  /** A code was sent; call `submitVerifyCode(code)`. */
  TwoFactor: "2fa",
} as const;
export type LoginStatus = (typeof LoginStatus)[keyof typeof LoginStatus];

/**
 * Outcome of `login` / continuation steps — a discriminated union so the
 * caller switches on `status` instead of catching thrown errors for the expected captcha/2FA flow.
 * Compare `status` against {@link LoginStatus}:
 *  - `Ok` — authenticated; `session` carries the token.
 *  - `Captcha` — solve `image` (a `data:image/png;base64` 4-char challenge) and call
 *    `solveCaptcha(answer)`. `retry` is true when a prior answer was wrong.
 *  - `TwoFactor` — a code was sent (`method` says how); call `submitVerifyCode(code)`.
 * The `captchaId` / pending-2FA token are held internally, so continuation methods take only the
 * user-supplied answer/code.
 */
export type LoginResult =
  | { status: typeof LoginStatus.Ok; session: MegaLoginResult }
  | { status: typeof LoginStatus.Captcha; image: string; retry: boolean }
  | { status: typeof LoginStatus.TwoFactor; method: string };

/** What can be done about a rejection that means the token is finished. */
type SessionRecovery = "retry" | "unrecoverable" | "held-off";

/** First wait before replacing a token that was replaced recently; doubles per consecutive replacement. */
const REAUTH_HOLD_OFF_MS = 60_000;
const REAUTH_HOLD_OFF_CAP_MS = 30 * 60_000;
/** How long a replaced token must keep serving calls before the wait is forgotten. */
const REAUTH_STABLE_MS = 10 * 60_000;

/**
 * What a token rejected again soon after being replaced means, and what can be done about it. Carried on the
 * surfaced error because the alternative — a client silently trading logins with another — is worse than a
 * caller being told.
 *
 * It states what was observed and offers another client only as a possible cause: nothing on this path sees
 * that client, and the same pattern also comes from a cloud that will not re-issue a session at all. The
 * `openudid` remedy applies only where the other client is another SDK install. {@link SessionExpiredError.contended}
 * is that same observation without the prose.
 */
const CONTENDED_SESSION_HINT =
  "the token was rejected again soon after it was last replaced; one possible cause is another client signed " +
  "in with the same account and device identity, since the cloud holds about one session per pair and each " +
  "login ends the other's (where that is another SDK install, give each its own openudid)";

/**
 * A device-share invitation as `confirm_invite`/`ignore_invite` carry it, filled from a received invite: its `id`,
 * `device_sn`, `sub_sns`, `category` and owner `user_id`. `encrypted_data` is the invite's own, never sent back.
 */
type ShareInviteRef = {
  invite_id: number;
  device_sn: string;
  sub_sns: string;
  category: string;
  owner_user_id: string;
  encrypted_data?: string;
  /** The invite's `extension`: on an `eufy_home_tuya` invitation, the owner's Tuya share id. */
  extension?: string;
};

/** A {@link ShareInviteRef} as the app's `ConfirmMemberData` / `IgnoreMember` serialise it, without `encrypted_data` and `extension`. */
const inviteItem = ({ encrypted_data: _, extension: __, ...item }: ShareInviteRef & { recevicer_user_id?: string }) =>
  item;

/** The body the app's `HouseInviteOkRequest` serialises: `transaction`, `house_id`, the call's fields, `categories`, `add_pns`. */
function houseInvite(transaction: string, houseId: string, fields: Record<string, unknown> = {}) {
  return { transaction, house_id: houseId, ...fields, categories: [], add_pns: [] };
}

/** The app's `isClean`: the Home categories whose shares run on the Home host's `v1/share/active/*`. */
const isHomeCategory = (category: string) => category === "eufy_home" || category === "eufy_home_tuya";

/** The header the app's `ThingNetApi.getTDBySnList` and `HouseNetApi.getDeviceList` carry: a gzipped reply is welcome. */
const GZIP = { "x-accept-encoding": "gzip" } as const;

/** The app's `Digest.c(password, "SHA256")`: the lower-case SHA-256 hex of the trimmed password. */
const sha256Hex = (password: string) => createHash("sha256").update(password.trim(), "utf8").digest("hex");

/** The account a stored session is kept under: a hash of the login email, whatever its case. */
const accountKey = (email: string) => sha256Hex(email.toLowerCase());

/** The device identity of a client that neither configured one nor stored one, derived from its login email. */
const defaultOpenudid = (email: string) => createHash("md5").update(`eufy-mega:${email}`).digest("hex").slice(0, 16);

/**
 * Whether a failed call timed out, as the app's `TDRepositoryImpl.isTimeoutFailure` reads it: HTTP 408 or 504, or
 * a message or error name saying `timeout` / `timed out`.
 */
function isTimeoutFailure(e: unknown): boolean {
  const status = e instanceof MegaApiError ? e.status : undefined;
  return (
    status === 408 || status === 504 || /timeout|timed out/i.test(e instanceof Error ? `${e.name} ${e.message}` : "")
  );
}

/** The serial a request body names, as `CategoryHeaderRouting.getDeviceSn` reads it. */
function deviceSnOf(body: unknown): string | undefined {
  for (const key of ["device_sn", "station_sn", "deviceSn"]) {
    const v = (body as Record<string, unknown> | null)?.[key];
    const sn = Array.isArray(v) ? v[0] : v;
    if (typeof sn === "string" && sn) return sn;
  }
  return undefined;
}

/** The challenge a `/passport/login` attempt answers: none, a solved captcha, or a 2FA code. */
type LoginChallenge = { verifyCode?: string; captchaId?: string; answer?: string };

/** The `transaction` the app's `Transactions.c()` stamps on a request: the monotonic clock in nanoseconds. */
const transactionStamp = () => String(process.hrtime.bigint());

const pbkdf2Async = promisify(pbkdf2);

/**
 * A share auth code and the `encrypted_data` it seals, as the app's `AuthCodeCrypto.encrypt` makes them: a 6-digit
 * code drawn from 100000..999999, PBKDF2-HMAC-SHA256 (100000 rounds, 16-byte salt) to an AES-256-GCM key, and
 * base64 of salt | 12-byte nonce | ciphertext | 16-byte tag over `plain`.
 */
async function sealShareCode(plain: string): Promise<{ code: string; encrypted: string }> {
  const code = String(randomInt(100000, 1000000));
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await pbkdf2Async(code, salt, 100000, 32, "sha256"), nonce);
  const sealed = Buffer.concat([salt, nonce, cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { code, encrypted: sealed.toString("base64") };
}

/**
 * Refuse unless `code` opens `encrypted` (`AuthCodeCrypto.decrypt` yields text), the only check the app makes
 * before it accepts an invitation that carries `encrypted_data`. Nothing reaches the cloud on a refusal.
 */
async function openShareCode(encrypted: string, code: string | undefined): Promise<void> {
  const raw = Buffer.from(encrypted, "base64");
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      await pbkdf2Async(code ?? "", raw.subarray(0, 16), 100000, 32, "sha256"),
      raw.subarray(16, 28),
    );
    decipher.setAuthTag(raw.subarray(-16));
    if (Buffer.concat([decipher.update(raw.subarray(28, -16)), decipher.final()]).length) return;
  } catch {
    /* wrong code or malformed data */
  }
  throw new Error("the share code does not open this invitation");
}

/**
 * Whether a rejection's CODE or WORDING says the token is finished, rather than that this request was refused
 * for some other reason (rate limit, captcha cooldown) — the difference between dropping a good session and
 * keeping it. The caller pairs this with the 401 status; neither alone is the signal.
 *
 * The vendor words the same rejection several ways, and only one carries a distinctive code. All of these mean
 * the same thing: {@link EufyCloudErrorCode.SESSION_KICKED} with `"token does not exist because it was
 * kicked out"` when another login displaced it, and the generic `401` with `"token error"` or `"token not
 * exist, token = …"` for the same thing. Matching the code alone leaves a displaced stored token looking like
 * an ordinary API error, which nothing recovers from.
 *
 * The subject-less wordings are anchored to a token or a session: a bare `does not exist` also occurs in the
 * serialised detail of rejections that have nothing to do with the credential, and clearing a healthy session
 * on one of those costs a re-2FA.
 *
 * Two properties of the match keep those anchors on their own subject, and
 * `"token = …, gtoken not equal userid error"` — a HEADER fault on a token that is fine, which no re-login can
 * repair — needs both:
 *  - a wildcard cannot cross a comma, so it stays inside the clause its anchor sits in and cannot borrow a
 *    word from the next one;
 *  - `token` matches as a whole word, so `gtoken` — a different header with a different meaning — is not read
 *    as the credential.
 *
 * Both are bounds on the match rather than edits to the message: the echoed credential still carries the
 * anchor for wordings that state their reason beside it (`"token = … expired"`), so removing the echo before
 * matching would lose a real expiry and leave a dead session uncleared.
 */
function tokenRejected(code: number | undefined, msg: string | undefined): boolean {
  return (
    code === EufyCloudErrorCode.SESSION_KICKED ||
    /user_id is empty|invalid[^,]*\btoken\b|\btoken\b[^,]*(expired|error|not exist)|kicked|(?:\btoken\b|\bsession\b)[^,]*does not exist|unauthor/i.test(
      msg ?? "",
    )
  );
}

/**
 * {@link MegaHttpClient.postSigned}'s bookkeeping for the two recoveries it performs on itself, so each is
 * attempted once per call rather than once per rejection.
 * @internal
 */
export interface SignedRetry {
  /** The session key has already been re-exchanged for this call. */
  identity?: boolean;
  /** The token has already been replaced by a fresh login for this call. */
  reauth?: boolean;
}

/** The app's cloud modules (`MegaModule`), lowercased: the `domain` names a bundle's cloud call may use. */
const CLOUD_MODULES: ReadonlySet<string> = new Set(
  (
    "basic event things passport clean cloudstorage devicemanage devicerelation factory help house logging news " +
    "openapi push smart valuesadd smartscreen shopping shortlink geofence ota light agreement commercial smartdrop " +
    "powermanage health proalarm butler esagent promonitor"
  ).split(" "),
);

/** The modules whose host prefix is not `app-<module>`. */
const CLOUD_MODULE_HOSTS: Readonly<Record<string, string>> = {
  basic: "mega",
  cloudstorage: "app-cloudstor",
  promonitor: "pro-monitoring",
};

/**
 * The cloud HTTP client. Internal transport, reachable as an escape hatch via `EufyMega.api`.
 * @internal
 */
export class MegaHttpClient {
  private readonly cfg: Required<Pick<MegaClientConfig, "appName" | "appVersion" | "countryCode">> & MegaClientConfig;
  private region: RegionShard;
  /** `product_domains.eufy_security` of the last `estimate_domain` reply, `undefined` before one was seen. */
  private securityDomain?: string;
  /** @internal The facade's Tuya session, for the Tuya-side step of `eufy_home_tuya` sharing. */
  tuya?: TuyaCommandRouter;
  /**
   * The cloud category of a device by serial, the app's `getCategoryByDevice`: a signed call with no `Category`
   * header takes the category of the `device_sn`, `station_sn` or `deviceSn` its body names (a string, or the
   * first of an array), as the app's `CategoryHeaderRouting` derives it; `undefined` adds none.
   * @internal
   */
  categoryOf: (sn: string) => string | undefined = () => undefined;
  /** `product_domains.eufy_home` of the last `estimate_domain` reply, the app's Home category host. */
  private homeDomain?: string;
  /** `domain` of the last `estimate_domain` reply, the app's Basic host (`mega-…`, or one host for everything). */
  private megaDomain?: string;
  /** The security certificate `register/iot` last issued, cached with the session (see {@link getUserMqttInfo}). */
  private securityMqtt?: SecureMqttCredentials;
  private sessionKey?: SessionEntry;
  /** The Security category's ECDH session keys, keyed by the host each was exchanged on. */
  private readonly sessionKeys = new Map<string, SessionEntry>();
  /** The in-flight key exchanges, by host and the token they carry — see {@link ensureSessionKey}. */
  private readonly keyExchanges = new Map<string, Promise<SessionEntry>>();
  /**
   * The held credential. `userId` is the login reply's `ap_cloud_user_id` where it has one — the Anker
   * Passport cloud's id — while `accountUserId` is the eufy account's own `user_id`.
   *
   * The `gtoken` header is hashed from `accountUserId`: that is the id the gateway recomputes the header
   * from, rejecting a disagreement with `"gtoken not equal userid error"`.
   */
  private auth_?: { userId: string; authToken: string; geoKey?: string; accountUserId?: string; nickName?: string };
  /** captcha_id of an in-flight challenge, held between login() and solveCaptcha(). */
  private pendingCaptchaId?: string;
  /** True while a 2FA code is outstanding: `auth_` holds only the limited pre-verify token, so the
   *  restored-session short-circuit must NOT treat it as a usable session. Cleared on Ok/reset. */
  private pending2fa = false;
  /** An autonomous re-login answered captcha/2FA; see {@link canReauthenticate}. */
  private reloginChallenged = false;
  private tokenExpiresAt = 0;
  /**
   * Stable per-install device id: `openudid` as configured, as restored from the session store, or as
   * derived from the ACCOUNT when neither supplied one — two clients that configure none therefore
   * share it, and are one install as far as everything keyed on this is concerned.
   *
   * Two things are keyed on it, and both fail the same way when it is shared: the auth token is bound
   * to it, so each login displaces the other's session, and the secure-MQTT client id is built from it,
   * so each connection evicts the other's channel.
   */
  readonly openudid: string;
  /** The device model reported to the cloud (explicit `phoneModel`, else a stable random one). */
  readonly phoneModel: string;
  /** The `user-agent` for the media-download path (explicit `mediaUserAgent`, else derived from the model). */
  private readonly mediaUserAgent: string;
  private readonly store: SessionStore;
  private readonly logger: Logger;
  /** Remembered working Content-Type per host (the gateway is picky + inconsistent). */
  private readonly contentTypeByHost = new Map<string, string>();
  /** True while a `/passport/login` round trip is in flight — see {@link canReauthenticate}. */
  private loggingIn = false;
  /** The one in-flight re-login every call rejected on the same dead token waits on. */
  private reauthAttempt?: Promise<boolean>;
  /** Replacements since the held session last proved stable, and when the last one ran — see {@link holdOffRemainingMs}. */
  private recoveries = 0;
  private lastRecoveryAt = 0;
  /** A token of ours has been rejected and not yet replaced — see {@link noteTokenReplacement}. */
  private rejectedTokenPending = false;
  /** A several-product `get_things_list` timed out once: each product is asked alone — see {@link getThingsList}. */
  private singlePnThings = false;
  /** The last thing description of each product fetched, persisted with the session — see {@link getThingsList}. */
  private things: unknown[];
  /** The RTC signalling cache of each station and camera's own client, the account's own, persisted with the session — see {@link rtcToken}. */
  private readonly rtcTokens: Record<string, RtcToken>;

  constructor(cfg: MegaClientConfig) {
    this.cfg = {
      appName: "eufy_mega",
      appVersion: "6.0.41_26142",
      countryCode: "US",
      osVersion: "36",
      ...cfg,
    };
    this.region = cfg.region ?? "us-pr";
    this.store = cfg.store ?? new MemorySessionStore();
    this.logger = cfg.logger ?? noopLogger;

    // The device identity (openudid + phone model + media UA) is generated ONCE and persisted, so it
    // survives a token expiry AND a change to the generator — a shifting identity would look like a new
    // device every run and re-trigger 2FA. Prefer an explicit config, then the stored value, then a
    // fresh (deterministic, openudid-seeded) generate that persist() saves. Identity is reused even when
    // the stored token itself has expired.
    const saved = this.store.load();
    this.things = saved?.things ?? [];
    this.rtcTokens = saved && this.isConfiguredAccount(saved) ? { ...saved.rtc } : {};
    this.openudid = cfg.openudid ?? saved?.openudid ?? defaultOpenudid(cfg.email);
    this.phoneModel = cfg.phoneModel ?? saved?.phoneModel ?? randomPhoneModel(this.openudid);
    this.mediaUserAgent =
      cfg.mediaUserAgent ?? saved?.mediaUserAgent ?? randomUserAgent(this.openudid, this.phoneModel);

    this.hydrateFromStore();
  }

  /**
   * Install the session the store holds, if it holds a usable one: the token + its bound ECDH key, skipping
   * estimate/key-exchange/login/2FA entirely. Answers the token adopted, or `undefined`. A session logged in
   * with a country other than the configured one is not usable: its shard is the other country's. Nor is one
   * of another account, see {@link isConfiguredAccount}.
   *
   * Read at construction, and again when a rejection is being recovered from — a store SHARED with another
   * client may already hold the session that client obtained, which is cheaper to adopt than to compete with.
   * An adopted session is a complete one, so it ends any 2FA or challenged re-login this client was left with.
   *
   * Note: the device identity (openudid + phone model + media UA) is NOT restored here — it is resolved once
   * in the constructor, where an explicit config wins over the stored value, and must not be re-derived from a
   * session this may adopt from a shared store during recovery.
   */
  private hydrateFromStore(): string | undefined {
    const saved = this.store.load();
    if (!isSessionValid(saved) || !saved) return undefined;
    if (!this.isConfiguredAccount(saved)) {
      this.logger.info("[mega] stored session is not known to be the configured account's — logging in again");
      return undefined;
    }
    if (saved.countryCode !== undefined && saved.countryCode.toUpperCase() !== this.cfg.countryCode.toUpperCase()) {
      this.logger.info(
        `[mega] stored session was logged in with country ${saved.countryCode}, configured ${this.cfg.countryCode} — logging in again`,
      );
      return undefined;
    }
    this.region = saved.region;
    this.securityDomain = saved.securityDomain;
    this.homeDomain = saved.homeDomain;
    this.megaDomain = saved.megaDomain;
    this.securityMqtt = saved.securityMqtt;
    this.auth_ = {
      userId: saved.userId,
      accountUserId: saved.accountUserId,
      authToken: saved.authToken,
      geoKey: saved.geoKey,
      nickName: saved.nickName,
    };
    this.tokenExpiresAt = saved.tokenExpiresAt;
    this.pending2fa = false;
    this.reloginChallenged = false;
    this.sessionKey = {
      keyIdent: saved.keyIdent,
      shareKey: saved.shareKey,
      clientPublicKeyHex: "",
      clientPrivateKeyHex: "",
      createdAt: Date.now(),
    };
    this.logger.debug("[mega] restored persisted session for", saved.userId);
    return saved.authToken;
  }

  /**
   * Whether a stored record belongs to the configured account. The device identity and the thing descriptions
   * of another account's record still apply, being the install's and the products'; its session, certificate and
   * RTC signalling logins do not.
   *
   * A record that names no account belongs to it only when its `openudid` is the configured one, or the one
   * derived from the configured email when none is configured.
   */
  private isConfiguredAccount(saved: PersistedSession): boolean {
    if (saved.account === undefined) return saved.openudid === (this.cfg.openudid ?? defaultOpenudid(this.cfg.email));
    return saved.account === accountKey(this.cfg.email);
  }

  get auth(): { userId: string; authToken: string; accountUserId: string } | undefined {
    if (!this.auth_) return undefined;
    const { userId, authToken, accountUserId } = this.auth_;
    return { userId, authToken, accountUserId: accountUserId ?? userId };
  }

  /** The active region shard (e.g. `"eu-pr"`, `"us-pr"`), set after {@link login} or a region override. */
  get regionShard(): RegionShard {
    return this.region;
  }

  /** The account's country code as configured (e.g. `"FR"`), the one logins are sent with. */
  get countryCode(): string {
    return this.cfg.countryCode;
  }

  /**
   * The name commands attribute themselves to — {@link MegaClientConfig.accountName} when the config
   * pins one, otherwise the app's own: the login reply's `nick_name`, else the login email's local-part
   * (the whole email when it has no `@`).
   */
  /** The login reply's raw `nick_name` (`''` kept), `undefined` when the reply had none. */
  get nickName(): string | undefined {
    return this.auth_?.nickName;
  }

  get accountName(): string {
    const pinned = this.cfg.accountName?.trim() || this.auth_?.nickName;
    if (pinned) return pinned;
    const email = this.cfg.email ?? "";
    const at = email.indexOf("@");
    return at > 0 ? email.slice(0, at) : email;
  }

  /**
   * Headers the gateway expects on every call. Note the deliberate
   * dash/underscore duplicates (os-type + os_type, app-version + app_version,
   * …) — the app sends both forms and the gateway reads a mix. `openudid` is
   * REQUIRED: the auth token is bound to it, so login + data calls must use the
   * same value or the gateway 401s with "secret or user_id is empty". `timezone` is the host's zone id, which the
   * app's `GlobalHeaderRouting` sets on every request.
   */
  private baseHeaders(): Record<string, string> {
    const v = this.cfg.appVersion;
    const osv = this.cfg.osVersion ?? "36";
    const model = this.phoneModel;
    return {
      "app-name": this.cfg.appName,
      "app-version": v,
      app_version: v,
      "os-type": "android",
      os_type: "android",
      "os-version": osv,
      os_version: osv,
      "phone-model": model,
      phone_model: model,
      "model-type": "PHONE",
      country: this.cfg.countryCode,
      ab_code: this.cfg.countryCode,
      openudid: this.openudid,
      language: "en",
      "test-flag": "false",
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      "user-agent": "ktor-client",
      accept: "application/json",
      "accept-charset": "UTF-8",
    };
  }

  /**
   * The id `gtoken` is hashed from — the account's own `user_id`, which is what the gateway recomputes the
   * header from. One place so the two header paths cannot drift on which of the session's ids that is.
   *
   * Call only where `auth_` is already established; every header path guards it.
   */
  private gtokenUserId(): string {
    return this.auth_!.accountUserId ?? this.auth_!.userId;
  }

  /**
   * The account-credential headers every authed call carries — `x-auth-token` + `gtoken`.
   * One place so the signed path, the key-exchange and the bearer path can't drift on what "authed" means.
   */
  private authTokenHeaders(): Record<string, string> {
    if (!this.auth_) return {};
    return {
      "x-auth-token": this.auth_.authToken,
      authorization: this.auth_.authToken,
      gtoken: gtoken(this.gtokenUserId()),
    };
  }

  /**
   * POST returning an axios-shaped `{status, data}` — `data` is JSON-parsed when possible, else the
   * raw text. Never throws on HTTP status (the callers classify the envelope themselves). 20s timeout.
   */
  private async httpPost(
    url: string,
    body: string | object | undefined,
    headers: Record<string, string>,
  ): Promise<{ status: number; data: unknown }> {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, data: parseMaybeJson(await res.text()) };
  }

  /**
   * Step 1: discover the account's region shard (and the bootstrap host). Posted plain to `mega-us-pr` whatever
   * the region, with the country code as configured, as the app's `IotDomainManager.estimateDomain` does.
   */
  async estimateDomain(): Promise<void> {
    const res = await this.httpPost(
      "https://mega-us-pr.eufy.com/passport/estimate_domain",
      { ab: this.cfg.countryCode, mode: 1 },
      { ...this.baseHeaders(), "content-type": "application/json" },
    );
    this.logger.debug("[mega] estimate_domain raw:", JSON.stringify(res.data).slice(0, 400));
    const env = res.data as ApiEnvelope<Record<string, unknown>>;
    const d = env?.data ?? {};
    const domain = (d.domain ?? d.host ?? d.server_secret_info ?? "") as string;
    const products = d.product_domains as Record<string, unknown> | undefined;
    this.securityDomain = typeof products?.eufy_security === "string" ? products.eufy_security : "";
    this.homeDomain = typeof products?.eufy_home === "string" ? products.eufy_home : "";
    const blob = JSON.stringify(d);
    if (blob.includes("-eu-") || domain.includes("-eu-")) this.region = "eu-pr";
    else if (blob.includes("-us-") || domain.includes("-us-")) this.region = "us-pr";
    if (domain) this.megaDomain = domain;
    this.logger.debug("[mega] region:", this.region, "domain:", domain);
  }

  /**
   * Step 2: ensure a key-exchange SessionEntry for the current region. ONE
   * exchange per region; the same shareKey + key-ident signs login AND every
   * data call. The gateway binds user_id to this key-ident when login succeeds,
   * so it MUST be reused (don't re-exchange after login).
   */
  async ensureSessionKey(targetHost?: string): Promise<SessionEntry> {
    const security = this.securityExchangeHost(targetHost);
    if (!security) {
      if (this.sessionKey && Date.now() - this.sessionKey.createdAt < 12 * 3600_000) return this.sessionKey;
    } else {
      const cached = this.sessionKeys.get(security);
      if (cached && Date.now() - cached.createdAt < 12 * 3600_000) return cached;
    }
    // A `mega-` domain fans out per module (`app-openapi-…` here); any other domain is the one host for all.
    const single = this.megaDomain && !this.megaDomain.startsWith("mega-") ? this.megaDomain : undefined;
    const host = security ?? single ?? `app-openapi-${this.region}.eufy.com`;
    // Joined, not duplicated: every call that finds the key gone at once waits on the one exchange. The token is
    // part of the key because an exchange started before a login is bound to no user, and login re-exchanges
    // precisely to get one that is.
    const flight = `${host}\n${this.auth_?.authToken ?? ""}`;
    const joining = this.keyExchanges.get(flight);
    if (joining) return joining;
    const exchange = this.exchangeSessionKey(host, !!security).finally(() => {
      if (this.keyExchanges.get(flight) === exchange) this.keyExchanges.delete(flight);
    });
    this.keyExchanges.set(flight, exchange);
    return exchange;
  }

  /**
   * The host whose exchange keys a call to `host`, as the app's `getExchangeKeyUrl` picks it: the Security category
   * host for itself and for `ProMonitor`, exchanged under the eufylife preset key on `/v3/`; `undefined` for every
   * other host, Home included, which takes the mega key exchanged on `app-openapi`. That mega key is the one bound
   * to the user at login.
   */
  private securityExchangeHost(host: string | undefined): string | undefined {
    const security = this.securityAppHost();
    return host === security || host?.startsWith("pro-monitoring-") ? security : undefined;
  }

  /** One key exchange against `host`, installed as that host's key. */
  private async exchangeSessionKey(host: string, isEufylife: boolean): Promise<SessionEntry> {
    const kxPath = isEufylife ? "/v3/openapi/oauth/key/exchange" : "/openapi/oauth/key/exchange";
    const prep = prepareKeyExchange(isEufylife ? EUFYLIFE_LOCAL_KEY_HEX : undefined);
    const res = await this.httpPost(
      `https://${host}${kxPath}`,
      { client_public_key: prep.encryptedClientPublicKey },
      {
        ...this.baseHeaders(),
        ...prep.headers,
        ...this.authTokenHeaders(),
        "content-type": "application/json",
      },
    );
    this.logger.debug(
      `[mega] key/exchange ${isEufylife ? "eufylife " : ""}(${this.auth_ ? "authed" : "anon"}) ->`,
      res.status,
      JSON.stringify(res.data).slice(0, 160),
    );
    const env = res.data as ApiEnvelope<{ server_public_key: string }>;
    if (res.status !== 200 || env?.code !== 0 || !env?.data?.server_public_key) {
      throw new Error(
        `key/exchange failed (${res.status}/${env?.code}): ${env?.msg ?? JSON.stringify(res.data).slice(0, 160)}`,
      );
    }
    const entry = finishKeyExchange(prep, env.data.server_public_key);
    if (isEufylife) this.sessionKeys.set(host, entry);
    else this.sessionKey = entry;
    return entry;
  }

  /**
   * Signed + encrypted POST. Content-type auto-falls-back (text/plain ↔ json). A `null` body sends none: no
   * content-type, and the signature over the timestamp and nonce alone, as the app sends a body-less call. An
   * encrypted reply whose `signature` does not match its `data` under the `X-Request-Ts` and `X-Request-Once` this
   * request sent is refused, as the app's `checkSignatureAndDecrypt` refuses it; a gzipped one is inflated after
   * decryption.
   *
   * `retry` is this method's own bookkeeping across the two recoveries it performs on itself — a re-exchanged
   * session key, and a re-login — so each is attempted once per call. A caller leaves it out.
   */
  async postSigned<T = unknown>(
    host: string,
    path: string,
    body: unknown = {},
    authed = true,
    retry: SignedRetry = {},
    headerOverrides: Record<string, string> = {},
  ): Promise<T> {
    const entry = await this.ensureSessionKey(host);
    // Remembered because a rejection can arrive after another call has already replaced the session, and the
    // two cases need opposite handling: replace a token that is still held, use one that is already fresh.
    const sentToken = authed ? this.auth_?.authToken : undefined;
    const encBody = body === null ? undefined : encryptBody(JSON.stringify(body ?? {}), entry.shareKey);
    // The gateway wants a specific Content-Type per host and 4416s ("signature
    // invalid") on the wrong one — so we probe, then REMEMBER the winner per host
    // to avoid re-probing (and the resulting noise/double-requests) next time.
    // eufylife data calls want text/plain (application/json → 403 at the proxy); mega hosts take
    // json, as the app's esiotkit client sends every body. Prefer the right one first so the HTML 403 doesn't end the probe.
    const cached = this.contentTypeByHost.get(host);
    const wantsText = host.includes(".eufylife.com");
    const preferred = cached ?? (wantsText ? "text/plain" : "application/json");
    const order =
      encBody === undefined
        ? [undefined]
        : preferred === "text/plain"
          ? ["text/plain", "application/json"]
          : ["application/json", "text/plain"];

    let last: { code?: number; msg?: string; status?: number } | undefined;
    for (const contentType of order) {
      const headers: Record<string, string> = {
        ...this.baseHeaders(),
        ...(contentType && { "content-type": contentType }),
        ...signedHeaders(entry, encBody ?? ""),
        "x-replay-info": "replay",
        // Per-call header overrides (e.g. app-name=eufy_security to request a security-scoped
        // MQTT cert on an existing eufy_mega session — see EufyMega.getUserMqttInfo).
        ...headerOverrides,
      };
      if (!headers.category && !path.includes("app/cloudstor/get_app_up_token_general")) {
        const category = this.categoryOf(deviceSnOf(body) ?? "");
        if (category) headers.category = category;
      }
      // The app's request pipeline mirrors `app-tab` and `Category` into each other when only one is set.
      const tab = headers["app-tab"] || headers.category;
      if (tab) Object.assign(headers, { "app-tab": headers["app-tab"] || tab, category: headers.category || tab });
      if (authed) Object.assign(headers, this.authTokenHeaders());
      const res = await this.httpPost(`https://${host}${path}`, encBody, headers);
      const env = res.data as ApiEnvelope<unknown>;
      if (res.status === 200 && env?.code === 0) {
        if (authed) this.noteSessionWorking();
        if (contentType) this.contentTypeByHost.set(host, contentType); // remember what worked
        if (typeof env.data === "string" && env.data.length > 0) {
          if (
            env.signature &&
            env.signature !==
              signRequest(entry.shareKey, headers["x-request-ts"]!, headers["x-request-once"]!, env.data)
          )
            throw new MegaApiError(
              `${path} failed (${res.status}): reply signature does not match`,
              undefined,
              res.status,
            );
          const pt = inflated(decryptBody(env.data, entry.shareKey)).toString("utf-8");
          try {
            return JSON.parse(pt) as T;
          } catch {
            return pt as unknown as T;
          }
        }
        return env.data as T;
      }
      // Surface a decrypted error payload when present (e.g. a captcha challenge
      // arrives as an encrypted `data` field alongside a non-zero code).
      let detail = env?.msg ?? JSON.stringify(res.data).slice(0, 200);
      if (typeof env?.data === "string" && env.data.length > 0) {
        try {
          detail = `${detail} | data=${decryptBody(env.data, entry.shareKey).toString("utf-8").slice(0, 300)}`;
        } catch {
          /* not decryptable */
        }
      }
      last = { code: env?.code, msg: withoutTokenEcho(detail), status: res.status };
      const retryable =
        (res.status === 403 && env?.code === EufyCloudErrorCode.SIGNATURE_INVALID) ||
        env?.code === EufyCloudErrorCode.PROBE_RETRY ||
        res.status === 400;
      // 4416/10000 on the first content-type is expected probing — don't log it as
      // an error; only surface genuinely unexpected envelopes in debug.
      if (env?.code !== 0 && !retryable)
        this.logger.debug("[mega] err envelope:", withoutTokenEcho(JSON.stringify(res.data).slice(0, 500)));
      if (!retryable) break;
    }
    // "get identity error" (4404, usually HTTP 463): the server no longer knows
    // our x-key-ident — the ECDH session key was rotated/expired server-side
    // (common after a restored session sits idle for days). The token may still
    // be fine, so first re-run the key exchange ONCE and retry; only if that
    // fails too do we treat it as a dead session.
    const identityError =
      authed &&
      (last?.code === EufyCloudErrorCode.IDENTITY_KEY_STALE ||
        /get identity error|identity error/i.test(last?.msg ?? ""));
    // The app's `HttpSendInterceptKt.needExchanged`: HTTP 463, or 403 on a host of its domain map (every host signed
    // here), re-exchanges the key and sends once more (`retryIfNeedExchangeKey`).
    const exchange = identityError || last?.status === 463 || last?.status === 403;
    if (exchange && !retry.identity && this.auth_) {
      this.logger.debug(`[mega] ${last?.status}/${last?.code} → re-exchanging session key and retrying`);
      // Only the key this call was signed with: one another call already replaced is the fresh one to use.
      const security = this.securityExchangeHost(host);
      if (security) {
        if (this.sessionKeys.get(security) === entry) this.sessionKeys.delete(security);
      } else if (this.sessionKey === entry) this.sessionKey = undefined;
      try {
        await this.ensureSessionKey(host);
      } catch {
        this.clearSession();
        throw new SessionExpiredError(`${path} failed (key re-exchange rejected): ${last?.msg}`);
      }
      this.persist(); // remember the fresh key-ident
      return this.postSigned<T>(host, path, body, authed, { ...retry, identity: true }, headerOverrides);
    }
    // Two ways to conclude the TOKEN is finished rather than this request refused: a fresh key-ident that
    // was still rejected, or a 401 whose code/wording says so. Only these drop the persisted session — a
    // transient 401 (rate limit, captcha cooldown) must not wipe a good one and force re-2FA.
    const tokenFinished =
      (identityError && retry.identity) || (authed && last?.status === 401 && tokenRejected(last.code, last.msg));
    if (tokenFinished) {
      const reason = `${path} failed (${last?.status}/${last?.code}): ${last?.msg}`;
      this.rejectedTokenPending = true;
      const recovery = retry.reauth ? "unrecoverable" : await this.recoverRejectedSession(sentToken);
      if (recovery === "retry")
        return this.postSigned<T>(host, path, body, authed, { ...retry, reauth: true }, headerOverrides);
      if (!this.sessionReplacedSince(sentToken)) this.clearSession();
      const contended = recovery === "held-off";
      throw new SessionExpiredError(contended ? `${reason} — ${CONTENDED_SESSION_HINT}` : reason, {
        retryAfterMs: this.holdOffRemainingMs(),
        contended,
      });
    }
    throw new MegaApiError(`${path} failed (${last?.status}/${last?.code}): ${last?.msg}`, last?.code, last?.status);
  }

  /** Authed call to a mega service host: app-{service}-{region}.eufy.com. */
  post<T = unknown>(
    service: string,
    path: string,
    body: unknown = {},
    headerOverrides: Record<string, string> = {},
  ): Promise<T> {
    return this.postSigned<T>(`app-${service}-${this.region}.eufy.com`, path, body, true, {}, headerOverrides);
  }

  /**
   * Fetch the per-station DSK key using each station's reported cloud category. Mirrors
   * the legacy `get_dsk_keys` body shape on the mega devicerelation service, sent with `Category: eufy_security`,
   * the default of the app's `DeviceRelationNetApi.getDeviceDskKeys`.
   * The P2P *local* lookup path does not need this; only the cloud path does.
   */
  async getDskKeys(
    stations: ReadonlyArray<Pick<EufyDevice, "sn" | "category">>,
    priorDsks: Record<string, string> = {},
  ): Promise<Record<string, { dskKey: string; expiration: number }>> {
    // Captured v6 shape (app-devicerelation): the server keys off a `device_dsks`
    // ARRAY — omitting it yields `type mismatch for field "device_dsks"`. Each
    // entry is { invalid_dsk, device_sn, category }; `invalid_dsk` is the prior
    // (now-stale) key being rotated out, empty string on a first fetch. The flat
    // `invalid_dsks` map mirrors the same data. No `transaction` field.
    const invalid: Record<string, string> = {};
    const deviceDsks: Array<{ invalid_dsk: string; device_sn: string; category: string }> = [];
    for (const { sn, category } of stations) {
      const prev = priorDsks[sn] ?? "";
      invalid[sn] = prev;
      deviceDsks.push({ invalid_dsk: prev, device_sn: sn, category: category || "eufy_security" });
    }
    // Response echoes a `device_dsks` array keyed by `device_sn` (each entry:
    // { device_sn, dsk_key, expiration, enabled, about_to_be_replaced }).
    const res = await this.post<{
      device_dsks?: Array<{ device_sn: string; dsk_key: string; expiration: number }>;
    }>(
      "devicerelation",
      "/app/devicerelation/get_dsk_keys",
      { device_dsks: deviceDsks, invalid_dsks: invalid, station_sns: stations.map(({ sn }) => sn) },
      { category: "eufy_security" },
    );
    const out: Record<string, { dskKey: string; expiration: number }> = {};
    for (const k of res.device_dsks ?? []) out[k.device_sn] = { dskKey: k.dsk_key, expiration: k.expiration };
    return out;
  }

  /**
   * Register an FCM push token with the eufy cloud so it pushes this account's
   * events (motion/doorbell/thumbnail) to us. v6 exposes this on the mega push
   * service; body mirrors the legacy `register_push_token` shape.
   */
  /**
   * Fetch the per-SKU **data-point (param) schema** from the mega `things` service. This is
   * the authoritative source for what each `param_type` means on a given product code — the
   * same call the v6 app uses, so its ids are guaranteed accepted by the mega API (unlike the
   * possibly-stale third-party catalogue). Works for ANY SKU code, not just owned devices.
   *
   * Body shape is `{ code: <SKU> }` (e.g. "T8210", "90C0"). Returns the raw response so callers
   * can adapt to the (not-yet-pinned) field layout.
   */
  getProductDataPoint<T = unknown>(code: string): Promise<T> {
    return this.post<T>("things", "/app/things/get_product_data_point", { code });
  }

  /**
   * Fetch the **thing descriptions** of the given product codes from the mega `things` service: per
   * product, every named property with its type and offered values, its actions and events. The v6 app
   * fetches the same list for the products an account holds and reads each setting's options from it.
   * Product-level data, not account data. The body is the app's `GetThingListRequest` with its defaults
   * (`rn_bundle_version` `9.9.9.9`, `use_network_version`), asking for a gzipped reply. `codeTimeMap` names, per product code, the `update_time` of the
   * description already held: a product whose description has not changed since comes back with that
   * `update_time` and no properties, one that has (or is not named) comes back in full. Returns the raw
   * `data`.
   *
   * Each product's last full description is kept with the session, as the app keeps its own locally, and
   * answers in place of a failed call for the products it covers. A dead session still throws.
   *
   * A request for several products that times out switches the client to one product per request, three in
   * flight, for the rest of its life, as the app's `TDRepositoryImpl` does (`fetchSinglePnMode`,
   * `fetchSinglePnConcurrently`); each product then keeps its own stored description on failure.
   */
  async getThingsList<T = unknown>(
    productCodes: readonly string[],
    codeTimeMap: Readonly<Record<string, number>> = {},
  ): Promise<T> {
    if (this.singlePnThings && productCodes.length > 1) return this.thingsOnePerProduct(productCodes, codeTimeMap);
    const code = (t: unknown) => (t as { profile?: { product_code?: unknown } })?.profile?.product_code;
    try {
      const data = await this.post<{ things_list?: unknown }>(
        "things",
        "/app/things/get_things_list",
        {
          product_codes: productCodes,
          code_time_map: codeTimeMap,
          rn_bundle_version: "9.9.9.9",
          use_network_version: true,
        },
        GZIP,
      );
      const fresh = (Array.isArray(data?.things_list) ? data.things_list : []).filter(
        (t) => (t as { properties?: unknown[] })?.properties?.length,
      );
      this.things = [...this.things.filter((t) => !fresh.some((f) => code(f) === code(t))), ...fresh];
      this.persist();
      return data as T;
    } catch (e) {
      if (productCodes.length > 1 && !(e instanceof SessionExpiredError) && isTimeoutFailure(e)) {
        this.singlePnThings = true;
        return this.thingsOnePerProduct(productCodes, codeTimeMap);
      }
      const cached = this.things.filter((t) => productCodes.includes(code(t) as string));
      if (e instanceof SessionExpiredError || !cached.length) throw e;
      this.logger.debug(`[mega] thing descriptions unavailable, using the stored ones: ${(e as Error)?.message ?? e}`);
      return { things_list: cached } as T;
    }
  }

  /** {@link getThingsList} for each product alone, at most three at a time, answering their joined `things_list`. */
  private async thingsOnePerProduct<T>(codes: readonly string[], codeTimeMap: Readonly<Record<string, number>>) {
    const lists: unknown[][] = [];
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < codes.length; i = next++) {
        const c = codes[i]!;
        const data = await this.getThingsList<{ things_list?: unknown[] }>(
          [c],
          c in codeTimeMap ? { [c]: codeTimeMap[c]! } : {},
        ).catch((e: unknown) => {
          if (e instanceof SessionExpiredError) throw e;
          return { things_list: [] };
        });
        lists[i] = data.things_list ?? [];
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return { things_list: lists.flat() } as T;
  }

  /**
   * The product number the mega `things` service holds for a serial (`{ pn, device_sn }`), the lookup the
   * v6 app's `snToPn` makes for a record without `device_new_pn`. `""` when the reply carries none.
   */
  async getPnBySn(deviceSn: string): Promise<string> {
    const res = await this.post<{ pn?: unknown }>("things", "/app/things/get_pn_by_sn", { device_sn: deviceSn });
    return typeof res?.pn === "string" ? res.pn : "";
  }

  /**
   * Fetch the account's devices as the `devicerelation` service lists them, `{attribute: 7, house_id: ""}`.
   *
   * Each entry is `{device: {device_sn, dps, …}}`, and `dps` is the cloud's last-known value of every
   * data point that device has reported, keyed by DP number. Answered for an account a device is shared
   * with as well as for its owner. Sent with `category: eufy_home`, without which the service answers
   * `10000`.
   */
  getDeviceRelationList<T = unknown>(): Promise<T> {
    return this.post<T>(
      "devicerelation",
      "/app/devicerelation/get_device_list",
      { attribute: 7, house_id: "" },
      { category: "eufy_home" },
    );
  }

  /**
   * Share devices with another eufy account by email, as the app's family module sends it
   * (`app/devicerelation/device_invite`, `transaction: ""`, `email` and `nick_name` both the invitee's email in
   * lower case). Each invite names a station or a standalone device and the role it grants: `member_type` 0 guest,
   * 1 admin (the app forces 1 on `eufy_pet`). `permissions` goes out 0, as every app invite does. `subData` lists
   * a station's devices, each `checked` when shared; a standalone device's names itself, checked, where none is
   * given. The app offers to share only a device this account owns: no `member`, or `memberType` 2.
   *
   * When any invite is `eufy_security`, the app seals a fresh 6-digit share code into every invite's
   * `encrypted_data` (`email=…&type=DEVICE&deviceSn=<first serial>&ts=…`); the invitee must enter that code
   * before accepting. Answers whether the cloud mailed the invitee, and that code when one was sealed.
   *
   * A Home-category device (`eufy_home`) goes first and alone, as the app's clean path sends it: the Home host's
   * `GET v1/user/info/{email}` must know the invitee, then one `device_invite` per device with `nick_name` the email,
   * `member_type` 1, `extension: ""` and a `subData` entry, no `transaction` and no share code.
   */
  async inviteShare(
    email: string,
    invites: ReadonlyArray<{
      device_sn: string;
      category: string;
      member_type: number;
      device_name?: string;
      sub_sns?: string;
      subData?: ReadonlyArray<{ device_sn: string; device_name?: string; checked: boolean }>;
    }>,
  ): Promise<{ emailSent: boolean; authCode?: string }> {
    let emailSent = false;
    for (const i of invites.filter((i) => isHomeCategory(i.category))) {
      const user = await this.homeRequest<{ user_info?: { id?: string } }>(
        "GET",
        `v1/user/info/${encodeURIComponent(email)}`,
      );
      const userId = user?.user_info?.id;
      if (!userId) throw new Error("no eufy account holds this email");
      const extension =
        i.category === "eufy_home_tuya" ? await this.tuyaSharing().inviteShare(i.device_sn, userId) : "";
      const r = await this.post<{ email_sent?: boolean }>("devicerelation", "/app/devicerelation/device_invite", {
        email,
        nick_name: email,
        invites: [
          {
            category: i.category,
            sub_sns: "",
            member_type: 1,
            device_sn: i.device_sn,
            device_name: "",
            permissions: 0,
            extension,
            subData: [{ device_sn: i.device_sn, checked: true, device_name: "" }],
          },
        ],
      });
      emailSent ||= !!r?.email_sent;
    }
    invites = invites.filter((i) => !isHomeCategory(i.category));
    if (!invites.length) return { emailSent };
    const sealed = invites.some((i) => i.category === "eufy_security")
      ? await sealShareCode(`email=${email}&type=DEVICE&deviceSn=${invites[0]?.device_sn ?? ""}&ts=${Date.now()}`)
      : undefined;
    const body = invites.map((i) => ({
      permissions: 0,
      encrypted_data: sealed?.encrypted ?? "",
      sub_sns: "",
      subData: [{ device_sn: i.device_sn, checked: true }],
      ...i,
      member_type: i.category === "eufy_pet" ? 1 : i.member_type,
    }));
    const invitee = email.toLowerCase();
    const r = await this.post<{ email_sent?: boolean }>("devicerelation", "/app/devicerelation/device_invite", {
      transaction: "",
      email: invitee,
      nick_name: invitee,
      invites: body,
    });
    return { emailSent: emailSent || !!r?.email_sent, ...(sealed && { authCode: sealed.code }) };
  }

  /**
   * Whether the invitee's newest eufy app predates share codes, as the app asks before sealing one
   * (`passport/get_latest_app_version_by_email`): its `app_version`, else `os_app_version_map.android`, else
   * `.ios`, read as `major minor patch` digits joined (`v6.1.32_x` → 6132) and outdated below 6030. No answer
   * within 2 s, a failed call or an unreadable version count as current.
   */
  async inviteeAppOutdated(email: string): Promise<boolean> {
    type V = { app_version?: string; os_app_version_map?: { android?: string; ios?: string } };
    const parse = (v = "") => {
      const digits = v
        .split("_")[0]!
        .replace(/^[vV]+/, "")
        .split(".")
        .slice(0, 3)
        .join("");
      return /^\d+$/.test(digits) ? Number(digits) : undefined;
    };
    const ask = this.post<V>("passport", "/passport/get_latest_app_version_by_email", { email }).catch(() => undefined);
    const d = await Promise.race([ask, new Promise<undefined>((r) => setTimeout(() => r(undefined), 2000).unref())]);
    const code = parse(d?.app_version) ?? parse(d?.os_app_version_map?.android) ?? parse(d?.os_app_version_map?.ios);
    return code !== undefined && code < 6030;
  }

  /** The members this account shares devices with (`get_related`, `relateds`), one page of 300 as the app asks. */
  async getShareMembers<T = unknown>(): Promise<T[]> {
    const r = await this.post<{ relateds?: T[] }>("devicerelation", "/app/devicerelation/get_related", {
      transaction: "",
      num: 300,
      page: 0,
      orderby: "",
      categories: [],
      add_pns: [],
    });
    return r?.relateds ?? [];
  }

  /**
   * Pending device-share invitations (`get_invites`, `invites`): the ones this account sent when `asOwner`, else the
   * ones addressed to it. The app's `is_inviter` is the inverse of its `own` flag: 0 on the owner's screen (family
   * module, `transaction: ""`), 1 on the invitee's (home screen, a {@link transactionStamp}).
   */
  async getShareInvites<T = unknown>(asOwner: boolean): Promise<T[]> {
    const r = await this.post<{ invites?: T[] }>("devicerelation", "/app/devicerelation/get_invites", {
      transaction: asOwner ? "" : transactionStamp(),
      is_inviter: asOwner ? 0 : 1,
      categories: [],
      add_pns: [],
    });
    return r?.invites ?? [];
  }

  /**
   * Accept invitations addressed to this account (`confirm_invite`). An invitation carrying `encrypted_data` is
   * accepted, as the app does, only once `authCode` opens it, and then goes out with a {@link transactionStamp};
   * without one the request has no `transaction`. A Home-category invitation is accepted on the Home host instead
   * (`v1/share/active/accept_invitation {device_id, owner, category}`), one call each, and left out of the batch.
   */
  async confirmShareInvites(invites: ReadonlyArray<ShareInviteRef>, authCode?: string): Promise<void> {
    const sealed = invites.find((i) => i.encrypted_data)?.encrypted_data;
    if (sealed) await openShareCode(sealed, authCode);
    for (const i of invites.filter((i) => isHomeCategory(i.category))) {
      if (i.category === "eufy_home_tuya") await this.tuyaSharing().acceptShare(i.extension);
      await this.homeRequest("POST", "v1/share/active/accept_invitation", {
        device_id: i.device_sn,
        owner: i.owner_user_id,
        category: i.category,
      });
    }
    invites = invites.filter((i) => !isHomeCategory(i.category));
    if (!invites.length) return;
    await this.post("devicerelation", "/app/devicerelation/confirm_invite", {
      ...(sealed && { transaction: transactionStamp() }),
      invites: invites.map(inviteItem),
    });
  }

  /**
   * Decline a received invitation, or with `asOwner` withdraw one this account sent (`ignore_invite`). The owner's
   * withdrawal sends `transaction: ""`; a decline sends a {@link transactionStamp} when an invitation carries
   * `encrypted_data`, and no `transaction` otherwise. A Home-category invitation is declined here too, with no
   * Home-host or Tuya call: unlike accepting, the app declines every invitation through `ignore_invite`.
   */
  async ignoreShareInvites(
    invites: ReadonlyArray<ShareInviteRef & { recevicer_user_id?: string }>,
    asOwner: boolean,
  ): Promise<void> {
    const stamp = asOwner ? "" : invites.some((i) => i.encrypted_data) ? transactionStamp() : undefined;
    await this.post("devicerelation", "/app/devicerelation/ignore_invite", {
      ...(stamp !== undefined && { transaction: stamp }),
      invites: invites.map(inviteItem),
      is_inviter: asOwner ? 0 : 1,
    });
  }

  /**
   * Change what a member holds (`update_share`): per device its role, or `is_delete` to take it away. The app
   * removes a member by sending every shared device with `is_delete: true`.
   */
  async updateShare(
    member: { user_id: string; nick_name: string; receive_email: string },
    devices: ReadonlyArray<{
      device_sn: string;
      category: string;
      member_type: number;
      is_delete?: boolean;
      sub_devices?: ReadonlyArray<{ device_sn: string; is_delete: boolean }>;
    }>,
  ): Promise<void> {
    await this.post("devicerelation", "/app/devicerelation/update_share", {
      transaction: "",
      ...member,
      devices: devices.map((d) => ({ permissions: 0, is_delete: false, sub_devices: [], ...d })),
    });
  }

  /** Promote a guest on the given devices (`promote_guest`). */
  async promoteGuest(userId: string, devices: ReadonlyArray<{ device_sn: string; category: string }>): Promise<void> {
    await this.post("devicerelation", "/app/devicerelation/promote_guest", {
      transaction: "",
      device_sn: "",
      user_id: userId,
      promote_devices: devices,
    });
  }

  /**
   * Leave a device shared with this account (`clear_share`), what the app sends where an owner would unbind:
   * `device_sn` the device's station (its own serial when it has none), `sub_sns` the device, `owner_user_id` the
   * record's `user_id`, with a {@link transactionStamp}.
   */
  async clearShare(share: {
    device_sn: string;
    sub_sns: string;
    category: string;
    owner_user_id: string;
  }): Promise<void> {
    await this.post("devicerelation", "/app/devicerelation/clear_share", { transaction: transactionStamp(), ...share });
  }

  /**
   * Who a Home-category device (`eufy_home`) is shared with (`GET v1/share/active/single_device_share/{sn}` on the
   * Home host): `{device_info, share_list[{device_id, owner, receiver, receiver_name, status, …}], is_ever_shared}`.
   */
  getHomeDeviceShares<T = unknown>(deviceSn: string): Promise<T> {
    return this.homeRequest<T>("GET", `v1/share/active/single_device_share/${encodeURIComponent(deviceSn)}`);
  }

  /**
   * Take a Home-category device away from the account `receiver` (`DELETE v1/share/active/owner_remove_share`),
   * an `eufy_home_tuya` one after its Tuya-side share.
   */
  async removeHomeDeviceShare(deviceSn: string, receiver: string, category = "eufy_home"): Promise<void> {
    if (category === "eufy_home_tuya") await this.tuyaSharing().removeShare(deviceSn, receiver);
    await this.homeRequest("DELETE", "v1/share/active/owner_remove_share", { device_id: deviceSn, receiver });
  }

  /**
   * Leave a Home-category device `owner` shared with this account (`DELETE v1/share/active/receiver_remove_share`),
   * an `eufy_home_tuya` one after its Tuya-side share.
   */
  async leaveHomeDeviceShare(deviceSn: string, owner: string, category = "eufy_home"): Promise<void> {
    if (category === "eufy_home_tuya") await this.tuyaSharing().leaveShare(deviceSn);
    await this.homeRequest("DELETE", "v1/share/active/receiver_remove_share", { device_id: deviceSn, owner });
  }

  /**
   * Invite an account by email into a whole home (`app/house/invite_house_member`). The app seals a fresh share
   * code into `encrypted_data` (`email=…&type=HOUSE&houseId=…&ts=…`) on every home invitation; answers that code,
   * which the invitee must enter before accepting.
   */
  async inviteHouseMember(houseId: string, email: string): Promise<string> {
    const { code, encrypted } = await sealShareCode(`email=${email}&type=HOUSE&houseId=${houseId}&ts=${Date.now()}`);
    await this.post("house", "/app/house/invite_house_member", {
      transaction: transactionStamp(),
      house_id: houseId,
      email,
      encrypted_data: encrypted,
      categories: [],
      add_pns: [],
    });
    return code;
  }

  /** Home invitations addressed to this account (`get_house_invite_records`, `house_invite_records`). */
  async getHouseInvites<T = unknown>(): Promise<T[]> {
    const r = await this.post<{ house_invite_records?: T[] }>("house", "/app/house/get_house_invite_records", {
      transaction: `transaction_${Date.now()}`,
      is_inviter: 1,
    });
    return r?.house_invite_records ?? [];
  }

  /**
   * Accept a home invitation (`confirm_house_invited`) read off {@link getHouseInvites}. One carrying
   * `encrypted_data` is accepted only once `authCode` opens it, as the app does.
   */
  async confirmHouseInvite(
    invite: { house_id: string; id: number; encrypted_data?: string },
    authCode?: string,
  ): Promise<void> {
    if (invite.encrypted_data) await openShareCode(invite.encrypted_data, authCode);
    await this.post(
      "house",
      "/app/house/confirm_house_invited",
      houseInvite(transactionStamp(), invite.house_id, { is_inviter: 1, invite_id: invite.id }),
    );
  }

  /**
   * Decline a home invitation (a {@link transactionStamp}), or with `asOwner` withdraw one this account sent
   * (`transaction: "transaction_id"`, as the app's house repository sends it) (`ignore_house_invited`).
   */
  async ignoreHouseInvite(houseId: string, inviteId: number, asOwner: boolean): Promise<void> {
    await this.post(
      "house",
      "/app/house/ignore_house_invited",
      houseInvite(asOwner ? "transaction_id" : transactionStamp(), houseId, {
        is_inviter: asOwner ? 0 : 1,
        invite_id: inviteId,
      }),
    );
  }

  /** Remove a member from a home this account owns (`remove_house_user`). */
  async removeHouseUser(houseId: string, userId: string): Promise<void> {
    await this.post(
      "house",
      "/app/house/remove_house_user",
      houseInvite("transaction_id", houseId, { user_id: userId }),
    );
  }

  /** Leave a home shared with this account (`clear_share_member`). */
  async leaveHouse(houseId: string): Promise<void> {
    await this.post("house", "/app/house/clear_share_member", houseInvite(`transaction_${Date.now()}`, houseId));
  }

  /**
   * Fetch one page of a device's **cleaning history** from the mega `clean` service.
   *
   * Body is `{ device_sn, num, page }` — `num` is the page SIZE and `page` is 1-based. Returns the raw
   * response so the caller owns the shape; `parseCleanRecords` in `model/` is what reads it.
   *
   * Each record carries a `download_url` to a binary detail blob. That blob is NOT fetched here: the
   * host it points at is unconfirmed, and this client's binary path (`downloadMediaResource`) is
   * host-allowlisted by design.
   */
  getCleanRecords<T = unknown>(deviceSn: string, num = 20, page = 1): Promise<T> {
    return this.post<T>("clean", "/app/clean/get_device_clean_record_list", {
      device_sn: deviceSn,
      num,
      page,
    });
  }

  /**
   * Fetch one page of a device's stored **map data** from the mega `clean` service.
   *
   * Paginated by both `page` and a byte `last_offset`, because one map is larger than one response: the
   * answer carries `offset`, `last_offset`, `len`, `total` and `is_next_page`.
   *
   * Returns the raw response, `content` included. **The content is not decoded anywhere in this SDK and
   * deliberately so** — the decoder is the vendor's clean-native library, which is absent from the base
   * APK, and the extracted `.so` set contains no clean-native module. Handing over bytes a caller can
   * take elsewhere is the honest surface; a decode here would be invention.
   */
  getDeviceMapList<T = unknown>(deviceSn: string, channelId = 0, num = 1, page = 1, lastOffset = 0): Promise<T> {
    return this.post<T>("clean", "/app/clean/get_device_map_list", {
      device_sn: deviceSn,
      channel_id: channelId,
      num,
      page,
      last_offset: lastOffset,
    });
  }

  /**
   * Fetch the stored map content for several channels of one device in a single call.
   *
   * The batch counterpart of {@link getDeviceMapList}, answering `content` keyed by channel id. Same
   * standing on the bytes: returned as they arrive, never decoded here.
   */
  getManyDeviceMapContent<T = unknown>(deviceSn: string, channelIds: readonly number[]): Promise<T> {
    return this.post<T>("clean", "/app/clean/get_many_device_map_content", {
      device_sn: deviceSn,
      channel_ids: [...channelIds],
    });
  }

  /**
   * Generic authed signed POST to `app-{service}-{region}.eufy.com{path}` with an arbitrary body.
   * The typed wrappers above cover the known endpoints; this is the generic escape hatch for one that
   * has none yet — {@link fetchLightCatalog} drives the `things` service through it.
   */
  request<T = unknown>(service: string, path: string, body: unknown = {}): Promise<T> {
    return this.post<T>(service, path, body);
  }

  /**
   * The per-user secure-MQTT certificate, as the app asks for it per stack: `eufy_security` is
   * `POST app/mqtt/register/iot` and `eufy_life` is `POST app/devicemanage/get_user_mqtt_info`, both on the
   * Basic host (`estimate_domain`'s `domain`, persisted) with `app-tab: <scope>`; without a scope, the clean line's headerless
   * `get_user_mqtt_info`. Both are sent without a body, as the app sends them.
   *
   * The security certificate is kept with the session as the app caches it: the cached one is answered first,
   * a fresh one replaces it, and a failed `register/iot` falls back to it. `fresh` skips the cached one, as the
   * app's force refresh does.
   */
  async getUserMqttInfo(scope?: "eufy_security" | "eufy_life", fresh = false): Promise<SecureMqttCredentials> {
    if (!scope) return this.post<SecureMqttCredentials>("devicemanage", "/app/devicemanage/get_user_mqtt_info", {});
    const basic = this.megaDomain ?? `mega-${this.region}.eufy.com`;
    const ask = (path: string) =>
      this.postSigned<SecureMqttCredentials>(basic, path, null, true, {}, { "app-tab": scope });
    if (scope === "eufy_life") return ask("/app/devicemanage/get_user_mqtt_info");
    if (this.securityMqtt && !fresh) return this.securityMqtt;
    try {
      this.securityMqtt = await ask("/app/mqtt/register/iot");
      this.persist();
      return this.securityMqtt;
    } catch (e) {
      if (this.securityMqtt) return this.securityMqtt;
      throw e;
    }
  }

  /** Drop the cached security certificate, as the app's `clearSecurityCertificateCache`: the next one is fetched. */
  forgetSecurityMqtt(): void {
    this.securityMqtt = undefined;
    this.persist();
  }

  /** The app's `PushManager.uploadToken` body: the push token, also as `voip_token`. */
  async registerPushToken(token: string): Promise<void> {
    await this.post("push", "/app/push/register_push_token", {
      token,
      is_notification_enable: true,
      voip_token: token,
    });
  }

  /** Download raw bytes from a push-media URL using the active account session. */
  async downloadMedia(url: string): Promise<Buffer> {
    if (!this.auth_) throw new Error("login() first");
    try {
      return await downloadMediaResource(url, {
        "x-auth-token": this.auth_.authToken,
        gtoken: gtoken(this.gtokenUserId()),
        "app-name": "eufy_mega",
        "model-type": "PHONE",
        "user-agent": this.mediaUserAgent,
      });
    } catch (error) {
      if (error instanceof MediaDownloadAuthenticationError) {
        throw new SessionExpiredError("media download rejected the active session");
      }
      throw error;
    }
  }

  /**
   * Download push image bytes and decrypt a recognized v1 wrapper when its device key input is available.
   *
   * A decoder throw is tagged `decode-failed`: to anything downstream, the difference between "the
   * bytes never arrived" and "the bytes arrived and the wrapper would not decrypt" is the difference
   * between a network problem and a key problem, and one of them is this SDK's to fix.
   */
  async downloadImage(url: string, p2pDid?: string): Promise<Buffer> {
    const data = await this.downloadMedia(url);
    try {
      return normalizePushImage(data, p2pDid);
    } catch (error) {
      throw mediaFailureError("Push image could not be decoded", "decode-failed", error);
    }
  }

  /** The security-app data host for this region (face recognition, media, etc.). */
  private securityAppHost(): string {
    // The app's Security category host: `estimate_domain`'s `product_domains.eufy_security`, else its default
    // (`IotSdkManager.setUserConfig`, `MegaDomain.SECURITY_DOMAIN`). A session stored before one was recorded keeps
    // the region's host until its next `estimate_domain`.
    if (this.securityDomain !== undefined) return this.securityDomain || "security-app.eufylife.com";
    const shard = this.region.split("-")[0]; // "eu-pr" → "eu", "us-pr" → "us"
    // US is the DEFAULT host with NO region suffix; `security-app-us.eufylife.com` does not exist
    // (ENOTFOUND). Other regions get a suffix (eu → security-app-eu). Verified via DNS.
    return shard === "us" ? "security-app.eufylife.com" : `security-app-${shard}.eufylife.com`;
  }

  /**
   * The device's long-lived P-256 public key, as the cloud publishes it for key-wrapped commands
   * (`type=2`): 64 bytes hex with no `04` prefix. The app's `SecurityNetApi.getPublicKey`: `GET v3/app/public_key/query`
   * on the security host with `app-tab: eufy_security`, signed like every call there (no body to encrypt).
   * Cached per serial for the client's lifetime; the key does not rotate in normal operation.
   */
  async getDevicePublicKey(deviceSn: string): Promise<string> {
    const cached = this.devicePublicKeys.get(deviceSn);
    if (cached) return cached;
    const data = await this.securityAppGet<{ public_key?: string }>(
      `/v3/app/public_key/query?device_sn=${encodeURIComponent(deviceSn)}&type=2`,
    );
    const key = data?.public_key;
    if (typeof key !== "string" || !key.length)
      throw new MegaApiError("public_key/query failed: no public key", undefined, undefined);
    this.devicePublicKeys.set(deviceSn, key);
    return key;
  }

  /** Per-serial cache for {@link getDevicePublicKey}. */
  private readonly devicePublicKeys = new Map<string, string>();

  /**
   * The voice clips the cloud keeps for a device, `GET /v3/voice/response/lists/{device_sn}` on the security-app
   * host: each row's `voice_id`, its `desc` as the name, its `voice_link`, and `voice_type` 0 for one eufy ships.
   */
  async getVoiceClips(deviceSn: string): Promise<VoiceClip[]> {
    const rows = await this.securityAppGet<
      { voice_id?: unknown; desc?: unknown; voice_link?: unknown; voice_type?: unknown }[]
    >(`/v3/voice/response/lists/${encodeURIComponent(deviceSn)}`);
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      voiceId: Number(r.voice_id),
      name: typeof r.desc === "string" ? r.desc : "",
      path: typeof r.voice_link === "string" ? r.voice_link : "",
      custom: r.voice_type !== 0,
    }));
  }

  /**
   * A signed GET on the security-app host with `app-tab: eufy_security`; answers the envelope's `data`, decrypted. HTTP
   * 463 or 403 drops the session key the call was signed with, so the next call exchanges a fresh one.
   */
  private async securityAppGet<T>(path: string): Promise<T | undefined> {
    const host = this.securityAppHost();
    const entry = await this.ensureSessionKey(host);
    const res = await fetch(`https://${host}${path}`, {
      method: "GET",
      headers: {
        ...this.baseHeaders(),
        ...signedHeaders(entry, ""),
        "x-replay-info": "replay",
        "app-tab": "eufy_security",
        ...this.authTokenHeaders(),
      },
      signal: AbortSignal.timeout(20_000),
    });
    if ((res.status === 463 || res.status === 403) && this.sessionKeys.get(host) === entry)
      this.sessionKeys.delete(host);
    const env = parseMaybeJson(await res.text()) as ApiEnvelope<T | string> | undefined;
    if (res.status !== 200 || env?.code !== 0) {
      throw new MegaApiError(
        `${path.split("?")[0]} failed (${res.status}/${env?.code}): ${env?.msg}`,
        env?.code,
        res.status,
      );
    }
    return typeof env.data === "string" && env.data
      ? (parseMaybeJson(decryptBody(env.data, entry.shareKey).toString("utf-8")) as T)
      : ((env.data || undefined) as T | undefined);
  }

  /**
   * Signed+encrypted POST to the security-app data host (face recognition, etc.).
   * Despite the different host, these endpoints use the SAME algo_ecdh pipeline as
   * the mega hosts (captured header set: `x-encryption-info: algo_ecdh` +
   * x-request-ts/once + ecdh-encrypted body) — NOT a plain JSON POST (that 403s).
   * So we reuse {@link postSigned}, which handles the key exchange, body encryption,
   * signature and response decryption.
   *
   * The `*.eufylife.com` gateway uses a SEPARATE ecdh key from the mega `*.eufy.com` gateway
   * (own bootstrap localKey `118c12c8…`, own `/v3/openapi/oauth/key/exchange` path, and data
   * calls want `Content-Type: text/plain`). {@link ensureSessionKey} keeps that key apart from the mega
   * one and exchanges it against this host, so `getFaces()`/`getCiphers()` work.
   * Note `getFaces` returns an empty roster for accounts whose faces live on the HomeBase — the P2P
   * database path carries the real roster.
   */
  async securityAppPost<T = any>(path: string, body: Record<string, unknown> = {}): Promise<T> {
    return this.postSigned<T>(this.securityAppHost(), path, body, true);
  }

  /** The Tuya session an `eufy_home_tuya` share runs its Tuya-side step on, which `EufyMega` binds. */
  private tuyaSharing(): TuyaCommandRouter {
    if (!this.tuya) throw new Error("eufy_home_tuya sharing needs the Tuya session EufyMega binds after login");
    return this.tuya;
  }

  /**
   * A call on the app's Home category host (`product_domains.eufy_home`, default `api.eufylife.com`), as its esiotkit
   * client makes it: `category: Home`, signed and encrypted under the mega session key, answered in the
   * `{res_code, message, data}` envelope with `res_code` 1 for success. Answers `data`.
   */
  private async homeRequest<T>(method: "GET" | "POST" | "DELETE", path: string, body?: object): Promise<T> {
    const host = this.homeDomain || "api.eufylife.com";
    const entry = await this.ensureSessionKey(host);
    const enc = body ? encryptBody(JSON.stringify(body), entry.shareKey) : "";
    const res = await fetch(`https://${host}/${path}`, {
      method,
      headers: {
        ...this.baseHeaders(),
        "content-type": "text/plain",
        ...signedHeaders(entry, enc),
        "x-replay-info": "replay",
        category: "Home",
        ...this.authTokenHeaders(),
      },
      ...(body && { body: enc }),
      signal: AbortSignal.timeout(20_000),
    });
    const env = parseMaybeJson(await res.text()) as { res_code?: number; message?: string; data?: unknown } | undefined;
    if (res.status !== 200 || env?.res_code !== 1)
      throw new MegaApiError(
        `${path} failed (${res.status}/${env?.res_code}): ${env?.message}`,
        env?.res_code,
        res.status,
      );
    const data = env.data;
    return (
      typeof data === "string" && data ? parseMaybeJson(decryptBody(data, entry.shareKey).toString("utf-8")) : data
    ) as T;
  }

  /**
   * A cloud call a settings bundle names by `domain`, as the app resolves it: `eufy_security` is the
   * security-app host; a cloud module name (case-insensitive) is the mega host with `mega` replaced by
   * `app-<module>` (`Basic` the mega host itself, `CloudStorage` `app-cloudstor`, `ProMonitor`
   * `pro-monitoring`), the path under its root. Signed and encrypted like every call here, so POST only: another method, another
   * category's host and an unknown domain throw.
   */
  async cloudRequest<T = unknown>(req: {
    method: string;
    domain: string;
    path: string;
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
  }): Promise<T> {
    const name = req.domain.toLowerCase();
    const prefix = CLOUD_MODULES.has(name) ? (CLOUD_MODULE_HOSTS[name] ?? `app-${name}`) : undefined;
    const host = name === "eufy_security" ? this.securityAppHost() : prefix && `${prefix}-${this.region}.eufy.com`;
    if (!host) throw new Error(`cloud request ${req.path}: no host for domain ${req.domain}`);
    if (req.method !== "POST") throw new Error(`cloud request ${req.path}: ${req.method} is not signed by this client`);
    const path = req.path.startsWith("/") ? req.path : `/${req.path}`;
    return this.postSigned<T>(host, path, req.body ?? {}, true, {}, req.headers ?? {});
  }

  /**
   * Create a local user on a device, `POST /v3/app/device/local_user/add` on the security-app host; answers
   * the 4-hex-digit short id the cloud assigns. `stationSn` is the parent station, empty for a device that is
   * its own. Rejects when the answer carries no short id of that shape.
   */
  async addDeviceLocalUser(deviceSn: string, stationSn: string, nickName: string): Promise<string> {
    const out = await this.securityAppPost<{ short_user_id?: unknown }>("/v3/app/device/local_user/add", {
      device_sn: deviceSn,
      nick_name: nickName,
      station_sn: stationSn,
    });
    const id = out?.short_user_id;
    if (typeof id !== "string" || !/^[0-9a-fA-F]{4}$/.test(id))
      throw new Error("local_user/add answered no short_user_id");
    return id;
  }

  /**
   * Record a keypad code (`password_type` 1) a device stored under one of its local users,
   * `POST /v3/app/device/password/save_or_update` on the security-app host. `schedule` is the cloud's JSON,
   * sent verbatim; `stationSn` is as {@link addDeviceLocalUser} takes it.
   */
  async saveDevicePassword(
    deviceSn: string,
    stationSn: string,
    shortUserId: string,
    passwordId: string,
    schedule: string,
  ): Promise<void> {
    await this.securityAppPost("/v3/app/device/password/save_or_update", {
      device_sn: deviceSn,
      short_user_id: shortUserId,
      station_sn: stationSn,
      password_list: [{ password_id: passwordId, password_type: 1, schedule }],
    });
  }

  /**
   * Remove one of a device's local users and the passwords recorded under it, `POST /v3/app/device/user/delete` on
   * the security-app host. `stationSn` is as {@link addDeviceLocalUser} takes it.
   */
  async deleteDeviceLocalUser(deviceSn: string, stationSn: string, shortUserId: string): Promise<void> {
    await this.securityAppPost("/v3/app/device/user/delete", {
      device_sn: deviceSn,
      short_user_ids: [shortUserId],
      station_sn: stationSn,
    });
  }

  /**
   * List the account's enrolled AI faces (the recognition roster). Each entry is keyed by `ai_user_id` —
   * the id an `IDENTITY_PERSON_DETECTION` push carries as `person_id` — so this is the lookup table for
   * naming a recognised person. Endpoint: `/v3/aiassis/get_faces` on the security-app host.
   *
   * Answers an empty roster for an account whose faces live on the HomeBase; that roster is read over
   * the P2P database path instead.
   */
  async getFaces(opts: { aiGroupId?: number; num?: number; page?: number } = {}): Promise<any> {
    return this.securityAppPost("/v3/aiassis/get_faces", {
      ai_group_id: opts.aiGroupId ?? 0,
      num: opts.num ?? 2000,
      page: opts.page ?? 0,
      orderby: "-ai_user_id",
    });
  }

  /** Resolve specific AI face ids (e.g. a push `person_id`) → face records. */
  async getFacesByIds(aiUserIds: number[]): Promise<any> {
    return this.securityAppPost("/v3/aiassis/get_faces_by_ids", { ai_user_ids: aiUserIds });
  }

  /**
   * Fetch E2E cipher material for a station's `cipher_id`(s). Returns
   * `[{ cipher_id, ecc_private_key, private_key }]` in cleartext (the algo_ecdh transport
   * is the only wrapping). The `ecc_private_key` is the root of trust for the P2P **level-2**
   * session key: `CMD_GATEWAYINFO(1100)` ships an ECIES envelope decrypted with it
   * (see `deriveLevel2KeyFromGatewayInfo` in `p2p/codec`). `userId` must be the station
   * `member.admin_user_id`. Endpoint: `/v3/app/cipher/get_ciphers` on the eufylife host. `snField` names the
   * serial's body key: the app's version-8 gateway lookup sends `station_sn`, its RSA lookup `sn`.
   */
  async getCiphers(
    cipherIds: number[],
    userId: string,
    stationSn: string,
    snField: "station_sn" | "sn" = "station_sn",
  ): Promise<Array<{ cipher_id: number; ecc_private_key?: string; private_key?: string }>> {
    const out = await this.securityAppPost<any>("/v3/app/cipher/get_ciphers", {
      cipher_ids: cipherIds,
      user_id: userId,
      [snField]: stationSn,
    });
    // server may return the array directly or under {ciphers|data}
    return (Array.isArray(out) ? out : (out?.ciphers ?? out?.data ?? [])) as Array<{
      cipher_id: number;
      ecc_private_key?: string;
      private_key?: string;
    }>;
  }

  /** Build the /passport/login body (verify_code empty unless 2FA) around `password`, plain or hashed. */
  private loginBody(opts: LoginChallenge, password: string): Record<string, unknown> {
    const base = loginCredentials(this.cfg.email, password, this.cfg.countryCode);
    // Captured shapes: 2FA verify-login is minimal (verify_code + login_id);
    // captcha-solve carries answer + captcha_id; the initial login has empties.
    if (opts.verifyCode) return { ...base, verify_code: opts.verifyCode, login_id: "" };
    if (opts.captchaId)
      return { ...base, answer: opts.answer ?? "", captcha_id: opts.captchaId, verify_code: "", login_id: "" };
    return { ...base, answer: "", captcha_id: "", verify_code: "", login_id: "" };
  }

  /** Fetch a fresh captcha challenge: { captchaId, image (data:image/png;base64) }. */
  async generateCaptcha(): Promise<{ captchaId: string; image: string }> {
    const r = await this.passport<{ captcha_id: string; item: string }>("/passport/generate/captcha", {});
    return { captchaId: r.captcha_id, image: r.item };
  }

  /** An unauthenticated passport call on `app-passport-{region}`, as the app's sign-up screens make them. */
  private passport<T = unknown>(path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
    return this.postSigned<T>(`app-passport-${this.region}.eufy.com`, path, body, false, {}, headers);
  }

  /** Whether an account already holds `email` (`passport/validate_email`, `status` other than `"unregistered"`). */
  async accountRegistered(email: string): Promise<boolean> {
    const r = await this.passport<{ status?: string }>("/passport/validate_email", { email });
    return r?.status !== "unregistered";
  }

  /**
   * Mail the sign-up verification code to `email` (`passport/verification_sending`). A {@link MegaApiError} with
   * code `CAPTCHA_REQUIRED` / `CAPTCHA_WRONG` asks for {@link generateCaptcha} and a retry carrying its answer.
   */
  async sendRegisterCode(
    email: string,
    captcha: { answer: string; captchaId: string } = { answer: "", captchaId: "" },
  ) {
    await this.passport("/passport/verification_sending", {
      email,
      answer: captcha.answer,
      captcha_id: captcha.captchaId,
    });
  }

  /** Check the sign-up code the cloud mailed (`passport/verification_check`, `type: "regist"`). */
  async checkRegisterCode(email: string, verifyCode: string): Promise<void> {
    await this.passport("/passport/verification_check", { email, verify_code: verifyCode, type: "regist" });
  }

  /**
   * Create the account for `email` once its code checked out (`passport/register_create_account`): `password`
   * goes out as the SHA-256 hex of the trimmed password, `country_code` and the `country` header are the client's
   * `countryCode`. Captcha codes answer as on {@link sendRegisterCode}. The account is
   * not logged in; {@link login} follows, as the app's next call.
   */
  async registerAccount(opts: {
    email: string;
    password: string;
    verifyCode: string;
    subscribe?: boolean;
    captcha?: { answer: string; captchaId: string };
  }): Promise<void> {
    const country = this.cfg.countryCode;
    await this.passport(
      "/passport/register_create_account",
      {
        email: opts.email,
        password: sha256Hex(opts.password),
        verify_code: opts.verifyCode,
        answer: opts.captcha?.answer ?? "",
        captcha_id: opts.captcha?.captchaId ?? "",
        is_subscribe: !!opts.subscribe,
        country_code: country,
      },
      { country },
    );
  }

  /**
   * Mail an activation code for an account that is not yet active (`passport/resend_active_email`), what the app
   * does when login answers `26105`. Answers the `active_token` {@link activateAccount} sends back.
   */
  async sendActivationCode(
    email: string,
    captcha: { answer: string; captchaId: string } = { answer: "", captchaId: "" },
  ): Promise<string> {
    const r = await this.passport<{ active_token?: string }>("/passport/resend_active_email", {
      email,
      answer: captcha.answer,
      captcha_id: captcha.captchaId,
    });
    return r?.active_token ?? "";
  }

  /** Activate the account with the mailed code (`passport/activate_register {activation_code, verify_code}`). */
  async activateAccount(activeToken: string, verifyCode: string): Promise<void> {
    await this.passport("/passport/activate_register", { activation_code: activeToken, verify_code: verifyCode });
  }

  /**
   * Trigger the 2FA verify code. POST app-push-{region}/app/sendmsg/verify_code
   * with biz_type 1004 (login 2FA). message_type 2 = email, 1 = SMS.
   * Requires the (limited) token from the first login attempt.
   */
  async sendVerifyCode(messageType = 2): Promise<void> {
    await this.postSigned(
      `app-push-${this.region}.eufy.com`,
      "/app/sendmsg/verify_code",
      { biz_type: 1004, message_type: messageType, transaction: Date.now().toString() },
      true,
    );
  }

  /**
   * Begin (or resume) login. Returns a {@link LoginResult} discriminated union rather than throwing
   * for the expected captcha/2FA flow — the caller switches on `status`:
   *  - `ok` → authenticated.
   *  - `captcha` → show `image`, then {@link solveCaptcha}(answer).
   *  - `2fa` → a code was sent; {@link submitVerifyCode}(code).
   *
   * A restored session short-circuits to `ok` with no network, so `ok` there states that a session was
   * RESTORED, not that the cloud still honours it — `session.raw.restored` marks that case. Nothing is spent
   * proving it here: the first authenticated call is where the cloud says, and a token it rejects is replaced
   * by a fresh login and the call retried, without the caller seeing anything (see {@link postSigned}). What
   * reaches the caller, as {@link SessionExpiredError}, is a replacement this client cannot complete by
   * itself — one needing a captcha or a 2FA code, one with no credentials to use, one attempted while a login
   * is already part-way through, or a login that failed outright.
   *
   * `messageType` picks the 2FA channel (2 = email, 1 = SMS) for the code that gets sent when 2FA is required.
   */
  async login(opts: { messageType?: number } = {}): Promise<LoginResult> {
    // Reuse a restored session — no network, no 2FA — until it expires. NOT while a 2FA code is
    // outstanding: `auth_` then holds only the limited pre-verify token, which would 401 on real
    // calls — the caller must continue via submitVerifyCode(), not re-enter login().
    if (this.auth_ && this.sessionKey && !this.pending2fa) {
      return {
        status: LoginStatus.Ok,
        session: {
          userId: this.auth_.userId,
          authToken: this.auth_.authToken,
          geoKey: this.auth_.geoKey,
          raw: { restored: true },
        },
      };
    }
    return this.attemptLogin({}, opts.messageType ?? 2);
  }

  /**
   * Whether the session this call was made against has already been replaced.
   *
   * A rejection can arrive after another call's recovery has finished — the request was in flight with the old
   * token, and the answer to it is late news. Such a call needs no recovery of its own, and must not clear the
   * session: doing so discards the token that was just obtained and logs the client out while it is being
   * fixed.
   */
  private sessionReplacedSince(sentToken: string | undefined): boolean {
    const held = this.auth_?.authToken;
    return !!held && held !== sentToken;
  }

  /**
   * Deal with a rejection that means the token is finished; answers what the caller may do about it.
   *
   * The cheap answers first. A session already replaced by another call's recovery just needs using, and a
   * recovery already in flight is JOINED rather than duplicated — a device-list refresh fires several calls at
   * once, and each starting its own login would spend N of them to learn one thing. A store SHARED with
   * another client may already hold that client's token, which is both cheaper than a login and the difference
   * between adopting a working session and destroying it.
   *
   * Only then is a login spent, and its rate is bounded — see {@link recoveryDue}. Dropping the dead session
   * first is what keeps the login state machine from short-circuiting on it.
   */
  private async recoverRejectedSession(sentToken: string | undefined): Promise<SessionRecovery> {
    if (this.sessionReplacedSince(sentToken)) return "retry";
    const joining = this.reauthAttempt;
    if (joining) return (await joining) ? "retry" : "unrecoverable";
    if (this.hydrateFromStore() && this.sessionReplacedSince(sentToken)) return "retry";
    if (!this.canReauthenticate()) return "unrecoverable";
    if (!this.recoveryDue()) return "held-off";
    this.noteTokenReplacement();
    this.clearSession();
    return (await this.reauthenticate()) ? "retry" : "unrecoverable";
  }

  /**
   * Whether a token may be replaced now, given how recently the last one was.
   *
   * A client's device identity defaults to one derived from its credentials, so two clients on one account look
   * like the same device — and the cloud keeps one session per device. Each finds its token rejected, replaces
   * it, and evicts the other: an unbounded login war, silent, and repeated logins are exactly what makes an
   * account start demanding captchas. The first replacement is immediate, because a token displaced once is
   * the ordinary case; a second one soon after has the shape of contention rather than expiry, so the wait grows
   * and a caller is told what was seen instead of being served a fight.
   */
  private recoveryDue(): boolean {
    const remaining = this.holdOffRemainingMs();
    if (remaining === 0) return true;
    this.logger.warn(
      `[mega] holding off ${Math.round(remaining / 1000)}s more before replacing the token again ` +
        `(last replaced ${Math.round((Date.now() - this.lastRecoveryAt) / 1000)}s ago): ${CONTENDED_SESSION_HINT}`,
    );
    return false;
  }

  /**
   * How much longer a token replacement must wait, in milliseconds; `0` when one may run now.
   *
   * The wait doubles per consecutive replacement and is capped, and it is what {@link recoveryDue} gates
   * this client's own recovery on — and what {@link SessionExpiredError.retryAfterMs} hands a host that
   * drives its own. One function so the two cannot disagree about the rate, which they would have to for
   * a host to be told it may retry while this client is still holding off.
   */
  private holdOffRemainingMs(): number {
    if (this.recoveries === 0) return 0;
    const wait = Math.min(REAUTH_HOLD_OFF_MS * 2 ** (this.recoveries - 1), REAUTH_HOLD_OFF_CAP_MS);
    return Math.max(0, wait - (Date.now() - this.lastRecoveryAt));
  }

  /**
   * Count one token replacement against the hold-off, and clear the rejection it answered.
   *
   * Every replacement passes through here, wherever it was spent from: {@link recoverRejectedSession}, and
   * a {@link login} that follows a rejection this client surfaced. A hold-off that counted only its own
   * would be no bound at all — the wait would sit at its first value however many sessions had been spent,
   * and {@link SessionExpiredError.retryAfterMs} would report a minute while logins ran every few seconds.
   * Which of the two counted a given replacement is the flag: the recovery path clears it before logging
   * in, so the login cannot count the same one again.
   */
  private noteTokenReplacement(): void {
    this.recoveries++;
    this.lastRecoveryAt = Date.now();
    this.rejectedTokenPending = false;
  }

  /**
   * Note that the held session is working. A replacement that keeps serving calls for long enough is not
   * contention, so the hold-off is forgotten and the next genuine expiry recovers immediately.
   */
  private noteSessionWorking(): void {
    this.rejectedTokenPending = false;
    if (this.recoveries > 0 && Date.now() - this.lastRecoveryAt > REAUTH_STABLE_MS) this.recoveries = 0;
  }

  /**
   * Whether a rejected token is worth trying to replace without asking the host anything.
   *
   * Structural rather than a list of paths: a login round trip is itself an authenticated call while a limited
   * token is held, so re-logging in from inside one would recurse — and a path list would have to be
   * maintained alongside every request the login flow makes. A 2FA code already outstanding is a login a human
   * is part-way through, and restarting it silently would discard it. A re-login that already came back needing
   * a captcha or a 2FA code would need the same again, and each attempt sends the account another code, so
   * none is tried until a login completes or a stored session is adopted. No credentials means nothing to try,
   * so the rejection surfaces instead.
   */
  private canReauthenticate(): boolean {
    return !!this.cfg.email && !!this.cfg.password && !this.loggingIn && !this.pending2fa && !this.reloginChallenged;
  }

  /**
   * Replace a rejected token by running the login state machine again, at most once at a time.
   *
   * Answers whether a usable session was obtained; a login that needs a captcha or a 2FA code answers `false`,
   * because neither can be satisfied from here — the caller then surfaces the rejection so the host can drive
   * the flow it owns. A login that fails outright answers `false` too, with the reason logged.
   *
   * One attempt is SHARED by every call that was in flight against the dead token. A device-list refresh fires
   * several at once, and each starting its own login would spend N of them to learn one thing — worse, on an
   * account that limits concurrent sessions, each login displaces the token the previous one just obtained.
   */
  private reauthenticate(): Promise<boolean> {
    this.reauthAttempt ??= this.login()
      .then((result) => {
        if (result.status === LoginStatus.Ok) this.logger.debug("[mega] token was rejected — logged in again");
        else {
          this.reloginChallenged = true;
          this.logger.warn(`[mega] token was rejected and the re-login needs ${result.status} — cannot recover`);
        }
        return result.status === LoginStatus.Ok;
      })
      .catch((e: unknown) => {
        this.logger.warn(`[mega] re-login failed: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      })
      .finally(() => (this.reauthAttempt = undefined));
    return this.reauthAttempt;
  }

  /**
   * Continue a login that returned `{status:"captcha"}` — submit the human's answer to the pending
   * challenge. Returns the next {@link LoginResult} (`ok`, another `captcha` if wrong, or `2fa`).
   */
  async solveCaptcha(answer: string, opts: { messageType?: number } = {}): Promise<LoginResult> {
    if (!this.pendingCaptchaId) throw new Error("no pending captcha — call login() first");
    return this.attemptLogin({ captchaId: this.pendingCaptchaId, answer }, opts.messageType ?? 2);
  }

  /**
   * Continue a login that returned `{status:"2fa"}` — submit the verify code that was sent. Returns
   * the next {@link LoginResult} (normally `ok`).
   */
  async submitVerifyCode(code: string): Promise<LoginResult> {
    return this.attemptLogin({ verifyCode: code }, 2);
  }

  /**
   * One `/passport/login` round-trip + outcome classification. Shared by {@link login} /
   * {@link solveCaptcha} / {@link submitVerifyCode}; the caller-facing methods only name the challenge answered.
   */
  private async attemptLogin(challenge: LoginChallenge, messageType: number): Promise<LoginResult> {
    this.loggingIn = true;
    try {
      return await this.loginRoundTrip(challenge, messageType);
    } finally {
      this.loggingIn = false;
    }
  }

  /**
   * The round trip itself. Wrapped by {@link attemptLogin}, which marks it in flight.
   *
   * As the app's `MegaAccountNetManager.login`: `passport/validate_email` first, whose `enc_text: "sha2"` means
   * the password goes out as its SHA-256 hex; a `DOMAIN_MISMATCH` runs `estimate_domain` again and retries once
   * (`domainSwitched`), on either call except the 2FA login itself.
   */
  private async loginRoundTrip(
    challenge: LoginChallenge,
    messageType: number,
    domainSwitched = false,
  ): Promise<LoginResult> {
    if (!this.cfg.region) await this.estimateDomain();
    await this.ensureSessionKey();
    const passportHost = `app-passport-${this.region}.eufy.com`;
    const isVerify = !!challenge.verifyCode;

    let res: Record<string, unknown>;
    let checked = false;
    try {
      const account = await this.passport<{ enc_text?: unknown }>("/passport/validate_email", {
        email: this.cfg.email,
      });
      checked = true;
      const password = account?.enc_text === "sha2" ? sha256Hex(this.cfg.password) : this.cfg.password;
      const body = this.loginBody(challenge, password);
      res = await this.postSigned<Record<string, unknown>>(passportHost, "/passport/login", body, !!this.auth_);
    } catch (e) {
      const retryable = !domainSwitched && !(checked && isVerify);
      if (retryable && e instanceof MegaApiError && e.code === EufyCloudErrorCode.DOMAIN_MISMATCH) {
        await this.estimateDomain();
        this.sessionKey = undefined;
        return this.loginRoundTrip(challenge, messageType, true);
      }
      const msg = e instanceof Error ? e.message : String(e);
      // Captcha required / wrong answer — the code is matched in the thrown message (postSigned embeds
      // `(status/code)`), so the patterns are built from the consts. Hold the id for solveCaptcha().
      const captchaWrong = new RegExp(`\\b${EufyCloudErrorCode.CAPTCHA_WRONG}\\b`);
      const captchaAny = new RegExp(
        `\\b${EufyCloudErrorCode.CAPTCHA_REQUIRED}\\b|\\b${EufyCloudErrorCode.CAPTCHA_WRONG}\\b`,
      );
      if (captchaAny.test(msg)) {
        const cap = await this.generateCaptcha();
        this.pendingCaptchaId = cap.captchaId;
        return { status: LoginStatus.Captcha, image: cap.image, retry: captchaWrong.test(msg) };
      }
      throw e;
    }
    {
      const cap = Object.keys(res).filter((k) => /captcha|answer|picture|image|fa_/i.test(k));
      this.logger.debug("[mega] login resp keys:", Object.keys(res).join(","));
      this.logger.debug("[mega] ids agree:", res.ap_cloud_user_id === res.user_id);
      if (cap.length)
        this.logger.debug("[mega] captcha/fa:", JSON.stringify(Object.fromEntries(cap.map((k) => [k, res[k]]))));
    }
    const reply = readLoginReply(res);
    if (!reply) throw new Error(`login returned no session: ${JSON.stringify(res).slice(0, 200)}`);
    const { userId, accountUserId, authToken, geoKey, nickName } = reply;

    if (!isVerify && reply.twoFactorPending) {
      // Keep the limited token: sendVerifyCode() AND the follow-up verify-login must both be authed
      // with it (captured: attempts 4 & 5 carry this token), so the gateway links the code to this
      // pending 2FA session.
      this.auth_ = { userId, accountUserId, authToken, geoKey };
      // Captcha (if any) is satisfied once we reach the 2FA step — drop its id so a later retry
      // doesn't resubmit an already-consumed challenge. Mark 2FA outstanding (see login()).
      this.pendingCaptchaId = undefined;
      this.pending2fa = true;
      await this.sendVerifyCode(messageType);
      return { status: LoginStatus.TwoFactor, method: "code sent via app-push/sendmsg/verify_code" };
    }

    this.pendingCaptchaId = undefined;
    this.pending2fa = false;
    this.reloginChallenged = false;
    this.auth_ = { userId, accountUserId, authToken, geoKey, nickName };
    this.tokenExpiresAt = reply.tokenExpiresAt;
    // Re-exchange WITH the auth token so the gateway binds the key-ident to the user.
    this.sessionKey = undefined;
    await this.ensureSessionKey();
    this.persist();
    if (this.rejectedTokenPending) this.noteTokenReplacement();
    return { status: LoginStatus.Ok, session: { userId, authToken, geoKey: this.auth_.geoKey, raw: res } };
  }

  /** Save the current token + session key for reuse across runs. */
  private persist(): void {
    if (!this.auth_ || !this.sessionKey) return;
    this.store.save({
      userId: this.auth_.userId,
      accountUserId: this.auth_.accountUserId ?? this.auth_.userId,
      authToken: this.auth_.authToken,
      geoKey: this.auth_.geoKey,
      nickName: this.auth_.nickName,
      region: this.region,
      countryCode: this.cfg.countryCode,
      account: accountKey(this.cfg.email),
      securityDomain: this.securityDomain,
      homeDomain: this.homeDomain,
      megaDomain: this.megaDomain,
      securityMqtt: this.securityMqtt,
      openudid: this.openudid,
      phoneModel: this.phoneModel,
      mediaUserAgent: this.mediaUserAgent,
      shareKey: this.sessionKey.shareKey,
      keyIdent: this.sessionKey.keyIdent,
      tokenExpiresAt: this.tokenExpiresAt,
      savedAt: Date.now(),
      things: this.things,
      rtc: this.rtcTokens,
    });
  }

  /**
   * A cached RTC signalling login and server list, the app's `sp_webrtc[<sn>]` and `sp_webrtc_servers[<sn>]`. The key is
   * the station's serial, or `<station sn>#live:<channel>` for a camera's own client, with `:<view>`
   * after it for one of its lenses.
   */
  rtcToken(key: string): RtcToken | undefined {
    return this.rtcTokens[key];
  }

  /**
   * Cache an RTC signalling login and server list (`onWebrtcToken`, `onWebrtcServerInfo`) with the session, under the same
   * key as {@link rtcToken}.
   */
  saveRtcToken(key: string, token: RtcToken): void {
    this.rtcTokens[key] = token;
    this.persist();
  }

  /** Forget the persisted session (e.g. after the token is rejected). */
  clearSession(): void {
    this.auth_ = undefined;
    this.sessionKey = undefined;
    this.pendingCaptchaId = undefined;
    this.pending2fa = false;
    this.store.clear();
  }

  /** True if a usable (restored or fresh) session is held. */
  get loggedIn(): boolean {
    return !!this.auth_ && !!this.sessionKey;
  }
}
