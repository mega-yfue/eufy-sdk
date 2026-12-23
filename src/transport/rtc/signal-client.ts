/**
 * The vendor app's native RTC signalling client, up to registration: UDP to the device record's signalling
 * server on port 5062 (15062 or 55062 after a call failover), every datagram in the type-8 wrapper of
 * {@link wrapRtcPacket}.
 *
 * 1. DISCOVER (kind 9, no body) at once and every 20 s until a reply settles it. A 200 reply carries JSON body
 *    kind 2: `server_addr` (`"self"` keeps the server, another address becomes the server), `timestamp`,
 *    `saddrs`; a `server_addr` shorter than 2 leaves it unsettled. Any other status settles it on the current
 *    server. A settled reply sends reg. A received packet flagged re-discover (header byte 19 bit 0x01) unsettles
 *    it and sends DISCOVER at once.
 * 2. reg (kind 1): no body while unregistered; once registered, body kind 6 = contact_id[32] ‖ u16 N ‖
 *    AES(`did:lic`) under the session key.
 * 3. 401 with body kind 3 = default-key AES of the server's RSA modulus as 256 hex chars. The client draws a
 *    16-char `[0-9a-zA-Z]` session key and answers reg2: the 401's header echoed as a request with a new seq,
 *    body kind 4 = RSA(session key) ‖ u16 N ‖ AES(`did:lic`) under the session key and the 401's ts. A second 401
 *    without a reg between is a login failure, which resets the client at once (below).
 * 4. 200 with body kind 6 = the NUL-terminated contact_id; header byte 44 is echoed in later regs.
 *
 * Quick login: with a station's cached {@link RtcToken} no older than 23 h, the client starts registered with the
 * cached session key and contact_id, and sends neither DISCOVER nor reg (the app's work protocol 2 path of
 * `Webrtc_SignalInit` and `rtc_signal_network`); a re-discover flag still sends one DISCOVER. Every first 200 after
 * a key exchange hands out a new token (`onWebrtcToken`).
 *
 * Servers (`rtc_server_manager`): records per (type DNS 0 / DISCOVER 1, protocol UDP 0 / TCP 1), keyed by ip. At start
 * the token's cached list (entries of another signalling domain dropped) is imported, then the cached login's addr
 * is added as DISCOVER UDP and TCP and the device record's host as DNS UDP. The first DISCOVER goes to the best DNS
 * UDP record, a quick login to the best DISCOVER UDP one. A DISCOVER reply's `server_addr` equal to the login
 * address is added silently; another one, with no call up, is added and the client switches to the best DISCOVER UDP
 * record (new socket); `saddrs` (16 at most) are added after. A CALL with none up goes to the best DISCOVER UDP record
 * (the login address when there is none); the client's server becomes that one. Best = one not failed in the last 60 s,
 * then the one that failed first, then the highest {@link score}, ties to the lowest ip in byte order (`generic_map`
 * keys compared with `strncmp`, walked in order).
 * The client's server copy keeps stats: every answer to a DISCOVER, reg, CALL (first send) or INFO of ours stamps
 * last use and folds its round trip into the average over every answer since the last switch, and the record takes that
 * average (`rtc_server_manager_update_success`). Each added record and, for DISCOVER, reg and CALL answers, the stamped
 * copy goes into the token's list (`onWebrtcServerInfo`).
 *
 * Call failover (`WebrtcApp_ReportCallNoTrying` → `ClientSwitchServerOnCallTimeout`): a call that draws neither 100 nor
 * 200 within {@link NOREPLY_WAIT_S} of its start second is hung up. Unless the server answered a reg 200 or a CALL 100
 * in the last 8 s, no CALL went out in the last 20 s, or the client switched in the last 3 s, that counts a round and
 * rotates the server's port: a new socket to the same server on each other policy port in a random order
 * (`rtc_port_rotator`, a round per server that a reg 200 or a server switch ends). With the round spent, it marks the
 * server's DISCOVER UDP record failed and switches to the best other DISCOVER UDP record: a new socket, which becomes
 * the login address, and a reg whose 200 logs in again. A 100 or 200 ends the rounds. Once failures have run 30 s without
 * a reg 200 or CALL 100, at most once per 30 s, it rediscovers instead: a new socket to the best other DNS record and a
 * DISCOVER (with no such record, the switch and then a DISCOVER). A DISCOVER reply that keeps the server but adds DISCOVER
 * UDP records during such a run switches to the best other one, 3 s after the last switch at the earliest.
 *
 * Endpoint deadline (`ClientArmEndpointDeadline` → `ClientEndpointDeadline_callback`): a 200 DISCOVER reply with a
 * `server_addr` while unregistered arms {@link ENDPOINT_DEADLINE_MS} once; still unregistered when it fires, the
 * client's server is marked failed and, unless every DISCOVER UDP record failed within {@link FAIL_WINDOW_MS}, the
 * client switches to the best other DISCOVER UDP record, else the best other DNS one.
 *
 * Token refresh: when a PRIV1 or PM call connects while both are connected, a login 12 h old or more (and no check in
 * the last 21 s) sends a bare reg, so the 401 / reg2 / 200 exchange draws a new session key and token
 * (`WebrtcApp_Check_Token_UpdateTime` → `ClientTokenRefresh`).
 *
 * The app's work protocol (2, header byte 15 of reg) starts no login timer: reg goes out once per settled
 * DISCOVER. Until a 200 logs it in, the app's login check (`WebrtcApp_Event_CheckChannelState`) retries every 9 s:
 * first a bare reg, then each time a reset that hangs up every call, reopens the signalling socket and sends a bare
 * reg (`rtc_retry_login` → `ClientRetryLogin`), never within 8 s of the last retry or token refresh. A request the
 * server leaves unanswered for 5 s is not resent otherwise: the app's timeout scan has no caller.
 *
 * 5. CALL (kind 2, header byte 15 = 2, byte 18 = 1, byte 44 = the process-wide call counter from 1) on the UDP socket
 *    of its call type, shared by that type's calls, each to the server it was placed on; body kind 7 =
 *    {@link callBody} of the session uuid and the contact_id, attach = the call JSON under the session key. The sealed packet goes out again unchanged on {@link nextCallRepeat}.
 * 6. Answers on that socket, by status: 100 Trying = `turn`, once; 200 = `ftv`, `pbsdp` (else `transport_caps`) and
 *    `turn` if no Trying came, then once per session the ack (kind 3, fresh ts and seq, byte 43 echoed, body =
 *    {@link callBodyHead}). Any other status deletes only the session, unless header byte 13 is in 4..8: then 480
 *    is a call made under a login the server no longer holds: the client logs in again with a bare reg (at most once per
 *    8 s, arming no reset) and, once that login lands, places the call again under it, keeping its uuid and
 *    `sdp_info`. A second 480, one after Trying, or one while a login made within the 8 s still holds hangs the call
 *    up. 486 is busy (repeat ends, socket stays). A station kind 3 request is answered 200 with its own header and body head.
 * 7. A station INFO (kind 4) request is answered 200 with its own header: for a session of ours its whole body,
 *    twice 15 ms apart; otherwise, or when its seq is one of the last 16 such INFOs', the body head, once, on the
 *    signalling socket, and it is read no further. A PM session reads `sdp` once
 *    (`ice-u`, `ice-p`, `asc`, `vsc`, `sg`, `sgc`) and `candidate`, one per host / srflx / relay.
 *    A PRIV1 session, once its call drew a 100 or 200, reads `file_candidate` with its `file_candidate_num`; an INFO 200
 *    on it whose attach, decrypted then base64-decoded, is `{"file_candidate_num": n}` acks our candidate n.
 *    An INFO of ours (kind 4, byte 15 = 0, byte 18 = 1, byte 44 = 1 for a candidate) goes out once on the call socket,
 *    its attach JSON under the session key. The call's ICE reaching connected ends the CALL repeat.
 * 8. Hang-up of a PRIV1 or PM call sends nothing: the session closes, and its socket with the type's last call.
 */
import { EventEmitter } from "node:events";
import { createSocket, type Socket } from "node:dgram";
import { createHash, randomInt } from "node:crypto";
import { readNullTerminatedString } from "../p2p/codec.js";
import type { Logger } from "../../core/logger.js";
import {
  RTC_CALL_BODY_LENGTH,
  RtcCallType,
  callBody,
  callBodyHead,
  callUuid,
  callUuidOf,
  nextCallRepeat,
  pbTransportCaps,
  randomChars,
  sdpInfo,
  type RtcCallSdp,
} from "./call.js";
import {
  RTC_DEFAULT_KEY,
  RTC_HEADER_LENGTH,
  RtcBody,
  RtcKind,
  parseRtcDatagram,
  rsaEncrypt,
  rtcDecrypt,
  rtcEncrypt,
  rtcHeader,
  rtcPacket,
  wrapRtcPacket,
} from "./packet.js";

/** The app's UDP signalling port policy: the first by default, the others for a call failover's port rotation. */
const RTC_SIGNAL_PORTS = [5062, 15062, 55062];
const DISCOVER_INTERVAL_MS = 20_000;
const WORK_PROTOCOL = 2;
const P2P_TYPE: Record<number, string> = { [RtcCallType.PRIV1]: "priv1", [RtcCallType.PM]: "priv_p2p" };
const SDP_KEYS = ["ice-u", "ice-p", "asc", "vsc", "sg", "sgc"] as const;
let callCount = 1;
export type RtcRemoteSdp = Record<(typeof SDP_KEYS)[number], string>;

/**
 * The device record's inputs: hub serial, `p2p_did`, `p2p_license`, first IPv4 `signaling_servers` host; the
 * account's user id and the client's app id.
 */
export interface RtcSignalOptions {
  sn: string;
  did: string;
  lic: string;
  host: string;
  /** The first host-name `signaling_servers` entry (`domain_server`): cached servers of another one are dropped. */
  domain?: string;
  port?: number;
  userId?: string;
  appId?: string;
  /** The station's cached login, for a quick login. */
  token?: RtcToken;
  /**
   * Takes one debug line per datagram sent, answered or dropped (direction, kind, status, socket, ms since `start`) and
   * one per call attach read, by shape only.
   */
  logger?: Logger;
}

/**
 * A station's signalling cache as the app keeps it: the login (`sp_webrtc`: session key, contact_id, server address,
 * UTC seconds of the 200; empty before the first) and the server list (`sp_webrtc_servers`).
 */
export interface RtcToken {
  aes: string;
  contactId: string;
  addr: string;
  authTimestamp: number;
  servers?: RtcServer[];
}

/** A signalling server record (`RTCServerInfo`): type 0 DNS, 1 DISCOVER; protocol 0 UDP, 1 TCP; last use ms; mean rtt ms. */
export interface RtcServer {
  domain: string;
  type: number;
  ip: string;
  protocol: number;
  lastUsed: number;
  avgRtt: number;
}

/** How long the app takes a cached login: `auth_timestamp` + 82800 s (`rtc_signal_set_quick_login_info`). */
const TOKEN_TTL_S = 82_800;
/** `WebrtcApp_Check_Token_UpdateTime`: refresh a login this old, at most once per 21 s. */
const TOKEN_REFRESH_S = 43_200;
const TOKEN_CHECK_S = 21;
/** The app's login check period while logged out, and `rtc_retry_login`'s gate shared with the token refresh. */
const RETRY_LOGIN_MS = 9_000;
const RETRY_GATE_S = 8;
/** `ClientGetCallNoReplyWaitS`: the wait for a call's 100 after 0, 1, and 2 or more rounds without one. */
const NOREPLY_WAIT_S = [5, 10, 20];
/** How long a record stays failed for {@link RtcSignalClient.choose}. */
const FAIL_WINDOW_MS = 60_000;
/** The fail run after which, and the gap at which, a call timeout rediscovers. */
const REDISCOVER_MS = 30_000;
/** The least gap between two switches. */
const SWITCH_GAP_MS = 3_000;
/** How long a settled DISCOVER waits for a reg 200 before its server counts as failed. */
const ENDPOINT_DEADLINE_MS = 6_000;

interface RtcCall {
  type: number;
  /** The call's `sdp_info`, kept so the call can be placed again with the same credentials. */
  info: Buffer;
  packet: Buffer;
  socket: Socket;
  /** The server the call went to. */
  host: string;
  start: number;
  timer?: NodeJS.Timeout;
  noReply?: NodeJS.Timeout;
  /** The signalling session; an error answer deletes it while the channel keeps its repeat. */
  session: boolean;
  trying?: boolean;
  acked?: boolean;
  sdp?: boolean;
  up?: boolean;
  /** Refused with 480 and waiting for a new login to be placed again, or already placed again once. */
  redial?: "waiting" | "done";
  candidates: Set<string>;
}

export interface RtcSignalEvents {
  /** Registered: a quick login at start, or the first 200 after a key exchange. */
  login: [contactId: string];
  /** The cache changed: the first 200 after a key exchange, or the server list. */
  token: [token: RtcToken];
  /** The station's first 100 (or a 200 without one): its `turn` object. */
  trying: [uuid: string, turn: unknown];
  /** The station's 200, once per session. */
  answer: [uuid: string, answer: { ftv?: number; transportCaps?: number }];
  busy: [uuid: string];
  /** A call ended: hung up by the station, not answered in time, or refused again after a new login (`status` 480). */
  hangup: [uuid: string, status?: number];
  /** A PM session's remote description lines, once. */
  sdp: [uuid: string, sdp: RtcRemoteSdp];
  candidate: [uuid: string, candidate: string];
  /** A PRIV1 session's remote candidate line and its slot number. */
  fileCandidate: [uuid: string, candidate: string, num: number];
  /** The station acked our PRIV1 candidate `num`. */
  fileCandidateAck: [uuid: string, num: number];
}

export class RtcSignalClient extends EventEmitter<RtcSignalEvents> {
  /** The server the client speaks to; DISCOVER may switch it. */
  host: string;
  /** The client's server (`endpoint+56`); a reset reopens the socket to it. */
  private endpoint!: RtcServer;
  /** The timeout manager's copy of the server, its stats, and its answer count. */
  private tm!: { s: RtcServer; n: number };
  /** The login address (`m_addr`). */
  private mAddr: string;
  /** The server records, keyed `type protocol ip`. */
  private readonly map = new Map<string, RtcServer>();
  /** Send time (ms) of each request awaiting its answer, keyed kind << 8 | seq. */
  private readonly sent = new Map<number, number>();
  /** The seq of the last 16 station INFOs on a session (`ClientHandleInfo`'s ring, keyed kind and seq: kind is INFO here). */
  private readonly infos: number[] = [];
  private readonly cache: RtcToken;
  /** The cached list as imported: {@link start} hands it out only when the start's adds changed it. */
  private readonly imported: RtcServer[];
  contactId = "";
  sessionKey = "";
  /** The last answer the signalling heard, by kind and status (`"none"` before the first), naming no identity. */
  heard = "none";
  private startedAt = 0;
  private socket = this.signalSocket();
  private readonly route = randomInt(256);
  private seq = 0;
  private discovered = false;
  private registered = false;
  private unauthorized = 0;
  private b44 = 0;
  private discoverTimer?: NodeJS.Timeout;
  private authTimestamp = 0;
  private tokenCheck = 0;
  private retried = 0;
  private retryTimer?: NodeJS.Timeout;
  private deadline?: NodeJS.Timeout;
  /** When each record last failed a call (`last_fail_timestamp`). */
  private readonly failedAt = new Map<RtcServer, number>();
  /**
   * Call failover ms stamps: last CALL sent, last reg 200 or CALL 100, last switch, start of the fail run, last
   * rediscover; the rounds without a 100; whether the next reg 200 logs in again after a switch.
   */
  private readonly fo = { sent: 0, alive: 0, switched: 0, run: 0, rediscovered: 0, rounds: 0, relogin: false };
  /** The port rotation round: its server's ip and the policy ports it has yet to try. */
  private rot?: { ip: string; left: number[] };
  /** Each record's port once a rotation moved it off the first policy port (`rtc_server_manager_set_port`). */
  private readonly ports = new Map<RtcServer, number>();
  private readonly calls = new Map<string, RtcCall>();
  private readonly callSockets = new Map<number, Socket>();

  /** `Webrtc_SignalInit`: import the cached servers, add the cached login's and the device record's, pick the server. */
  constructor(private readonly opts: RtcSignalOptions) {
    super();
    this.host = this.mAddr = opts.host;
    const t = opts.token;
    const domain = this.domain.toLowerCase();
    const servers = (t?.servers ?? []).filter((s) => !domain || s.domain.toLowerCase() === domain);
    this.cache = { aes: "", contactId: "", addr: "", authTimestamp: 0, ...t, servers };
    this.imported = servers;
    for (const s of servers) this.map.set(this.slot(s.type, s.protocol, s.ip), { ...s, domain: this.domain });
    if (t?.aes && t.contactId && t.addr && t.authTimestamp) [0, 1].forEach((p) => this.add(1, p, t.addr));
    this.add(0, 0, opts.host);
    if (t?.aes && t.contactId && t.addr && t.authTimestamp + TOKEN_TTL_S >= Date.now() / 1000) {
      [this.sessionKey, this.contactId, this.authTimestamp] = [t.aes, t.contactId, t.authTimestamp];
      this.discovered = this.registered = true;
    }
    this.use(this.choose(this.registered ? 1 : 0)!);
  }

  /** Bind, hand out the server list if the start changed it, and log in quickly or start discovering. */
  async start(): Promise<void> {
    this.startedAt = Date.now();
    await new Promise<void>((resolve) => this.socket.bind(0, resolve));
    if (this.cache.servers !== this.imported) this.emit("token", { ...this.cache });
    if (this.registered) {
      this.trace("quick login from the cached token");
      return void this.emit("login", this.contactId);
    }
    this.discover();
    this.discoverTimer = setInterval(() => this.discovered || this.discover(), DISCOVER_INTERVAL_MS);
    this.retryTimer = setTimeout(() => this.retryLogin(false), RETRY_LOGIN_MS);
  }

  close(): void {
    clearInterval(this.discoverTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.deadline);
    for (const uuid of this.calls.keys()) this.hangup(uuid);
    this.socket.close();
  }

  /** Call the station on a PRIV1 or PM channel; `flag` is `sdp_info` byte 2. */
  call(type: number, flag = 1): { uuid: string } & RtcCallSdp {
    const { sn, did, lic, appId = "" } = this.opts;
    const uuid = callUuid(type, sn, appId, did, lic);
    const s = this.calls.size
      ? this.endpoint
      : (this.choose(1) ?? (this.add(1, 0, this.mAddr, false), this.choose(1)!));
    if (s.ip !== this.endpoint.ip) [this.endpoint, this.tm.s] = [s, { ...s }];
    const { info, ...sdp } = sdpInfo(flag);
    const c: RtcCall = {
      type,
      info,
      packet: this.callPacket(uuid, type, info),
      socket: this.callSocket(type),
      host: s.ip,
      start: Math.floor(Date.now() / 1000),
      session: true,
      candidates: new Set(),
    };
    this.calls.set(uuid, c);
    this.repeatCall(c, Date.now());
    const wait = NOREPLY_WAIT_S[Math.min(this.fo.rounds, 2)]!;
    c.noReply = setTimeout(
      () => {
        if (c.trying) return;
        this.callTimeout();
        this.hangup(uuid);
        this.emit("hangup", uuid);
      },
      (c.start + wait) * 1000 - Date.now(),
    );
    return { uuid, ...sdp };
  }

  /** A sealed CALL for `uuid` under the current login, its attach the call JSON with `info` as `sdp_info`. */
  private callPacket(uuid: string, type: number, info: Buffer): Buffer {
    const { userId = "", appId = "" } = this.opts;
    const header = this.request(RtcKind.CALL, 2, callCount++ & 0xff);
    header[18] = 1;
    const ts = header.readUInt32LE(8);
    const json = JSON.stringify({
      account: createHash("md5")
        .update(`0${userId}${ts | 0}`)
        .digest("hex"),
      ftv: 20,
      call_type: "scall",
      eufy_p2p_type: P2P_TYPE[type],
      sdp_info: info.toString("base64"),
      to: "device",
      eufy_from_contact: this.contactId,
      eufy_video_format: 0,
      eufy_network_type: 1,
      eufy_app_id: appId,
      token: rtcEncrypt(this.didLic(), this.sessionKey, ts).toString("base64"),
    });
    const attach = rtcEncrypt(Buffer.from(json), this.sessionKey, ts);
    this.track(header);
    return rtcPacket(header, RtcBody.CALL, callBody(uuid, this.contactId, attach));
  }

  /**
   * An INFO request (kind 4, byte 18 = 1, byte 44 = `flag`, 1 marking a candidate) on the call's socket, attach =
   * `json` under the session key; nothing once the session is deleted.
   */
  info(uuid: string, json: object, flag = 0): void {
    const c = this.calls.get(uuid);
    if (!c?.session) return;
    const header = this.request(RtcKind.INFO, 0, flag);
    header[18] = 1;
    const attach = rtcEncrypt(Buffer.from(JSON.stringify(json)), this.sessionKey, header.readUInt32LE(8));
    this.track(header);
    this.send(rtcPacket(header, RtcBody.CALL, callBody(uuid, this.contactId, attach)), c.socket, c.host);
  }

  /**
   * The call's ICE reached the app's state 2 (connected): a PM call's CALL repeat ends. With a PRIV1 and a PM call
   * both connected, a login {@link TOKEN_REFRESH_S} old is refreshed.
   */
  connected(uuid: string): void {
    const c = this.calls.get(uuid);
    if (!c) return;
    c.up = true;
    if (c.type === RtcCallType.PM) clearTimeout(c.timer);
    const now = Date.now() / 1000;
    const up = (type: number) => [...this.calls.values()].some((x) => x.up && x.type === type);
    if (!up(RtcCallType.PRIV1) || !up(RtcCallType.PM) || now < this.authTimestamp + TOKEN_REFRESH_S) return;
    if (now - this.tokenCheck < TOKEN_CHECK_S) return;
    this.tokenCheck = now;
    if (this.gate()) this.login(true);
  }

  /** `rtc_retry_login` and `rtc_token_refresh_login`: at most one in 8 s. */
  private gate(): boolean {
    const now = Date.now() / 1000;
    if (now <= this.retried + RETRY_GATE_S) return false;
    this.retried = now;
    return true;
  }

  /**
   * Log in again with a bare reg after a call was refused, at most once per {@link RETRY_GATE_S} and without arming
   * the login check's reset. Answers whether a login is under way: false when the client logged in within the gate
   * and is still logged in.
   */
  private relogin(): boolean {
    if (this.gate()) {
      this.registered = false;
      this.contactId = "";
      this.login(true);
    }
    return !this.registered;
  }

  /** The app's login check while logged out: a bare reg, after a `reset` that hangs every call up and reopens the socket. */
  private retryLogin(reset: boolean): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.retryLogin(true), RETRY_LOGIN_MS);
    if (reset)
      for (const uuid of [...this.calls.keys()]) {
        this.hangup(uuid);
        this.emit("hangup", uuid);
      }
    if (!this.gate()) return;
    this.registered = false;
    this.contactId = "";
    if (reset) this.reset(this.endpoint);
    this.login(true);
  }

  private signalSocket(): Socket {
    return createSocket("udp4").on("message", (msg) => this.onDatagram(msg));
  }

  /** A call type's socket (`EndpointSendCommonCallData`'s per-type slot), opened by its first call. */
  private callSocket(type: number): Socket {
    let s = this.callSockets.get(type);
    if (!s) this.callSockets.set(type, (s = this.signalSocket()));
    return s;
  }

  /** End a call: a PRIV1 or PM hang-up sends nothing, the session closes, and its socket with the type's last call. */
  hangup(uuid: string): void {
    const c = this.calls.get(uuid);
    if (!c) return;
    clearTimeout(c.timer);
    clearTimeout(c.noReply);
    this.calls.delete(uuid);
    if ([...this.calls.values()].some((x) => x.socket === c.socket)) return;
    this.callSockets.delete(c.type);
    c.socket.close();
  }

  private repeatCall(c: RtcCall, now: number): void {
    this.fo.sent = Date.now();
    this.send(c.packet, c.socket, c.host);
    const at = nextCallRepeat(c.start, now);
    if (at !== undefined) c.timer = setTimeout(() => this.repeatCall(c, at), at - Date.now());
  }

  private nextSeq(): number {
    const s = Math.max(this.seq, 1);
    this.seq = (s + 1) & 0xff;
    return s;
  }

  private send(packet: Buffer, socket = this.socket, host = this.host): void {
    this.trace(`sent ${describe(packet)} on the ${socket === this.socket ? "signalling" : "call"} socket`);
    socket.send(wrapRtcPacket(packet), this.port, host);
  }

  private get port(): number {
    return this.ports.get(this.endpoint) ?? this.opts.port ?? RTC_SIGNAL_PORTS[0]!;
  }

  private get domain(): string {
    return this.opts.domain ?? "";
  }

  private key(type: number, protocol: number, ip: string): string {
    return `${type} ${protocol} ${ip}`;
  }

  /** The key a record of that type, protocol and ip lands on: one the ip prefixes (`strncmp` over its length), or its own. */
  private slot(type: number, protocol: number, ip: string): string {
    const key = this.key(type, protocol, ip);
    return [...this.map.keys()].find((k) => k.startsWith(key)) ?? key;
  }

  /** Place each call the server refused with 480 again, once, under the new login, keeping its uuid and `sdp_info`. */
  private redialRefused(): void {
    for (const [uuid, c] of this.calls) {
      if (c.redial !== "waiting") continue;
      c.redial = "done";
      c.session = true;
      c.packet = this.callPacket(uuid, c.type, c.info);
      this.repeatCall(c, Date.now());
    }
  }

  /** `rtc_server_manager_add`: a new record unless its key is taken; `emit` stores it as `rtc_signal_add_server` does. */
  private add(type: number, protocol: number, ip: string, emit = true): void {
    const key = this.slot(type, protocol, ip);
    if (this.map.has(key)) return;
    const s: RtcServer = { domain: this.domain, type, ip, protocol, lastUsed: 0, avgRtt: 0 };
    this.map.set(key, s);
    if (emit) this.store(s);
  }

  /**
   * `rtc_server_manager_choose` over the UDP records of `type` but the one of ip `exclude`, in key order: one not failed
   * within {@link FAIL_WINDOW_MS} over one that did, of two that did the earlier failure, else a higher {@link score}.
   */
  private choose(type: number, exclude?: string): RtcServer | undefined {
    const now = Date.now();
    let best: RtcServer | undefined;
    for (const [k, s] of [...this.map].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!k.startsWith(this.key(type, 0, "")) || s.ip === exclude) continue;
      const [fs, fb] = [this.failedAt.get(s) ?? 0, best ? (this.failedAt.get(best) ?? 0) : 0];
      const [rs, rb] = [within(fs, FAIL_WINDOW_MS, now), within(fb, FAIL_WINDOW_MS, now)];
      if (!best || (rs !== rb ? !rs : rs && fs !== fb ? fs < fb : score(s, now, fs) > score(best, now, fb))) best = s;
    }
    return best;
  }

  /**
   * `ClientSwitchServerOnCallTimeout`: count the round, rotate the port, or with the round spent mark the server
   * failed and switch to the best other DISCOVER UDP record or, once the fail run is {@link REDISCOVER_MS} old,
   * rediscover (see the module doc).
   */
  private callTimeout(): void {
    const now = Date.now();
    const f = this.fo;
    if (within(f.alive, 8_000, now) || !within(f.sent, 20_001, now) || within(f.switched, SWITCH_GAP_MS, now)) return;
    f.switched = now;
    f.rounds++;
    const ip = this.endpoint.ip;
    if (this.rot?.ip !== ip) {
      const left = RTC_SIGNAL_PORTS.filter((p) => p !== this.port);
      if (randomInt(2)) left.reverse();
      this.rot = { ip, left };
    }
    const port = this.rot.left.shift();
    if (port !== undefined) return void (this.ports.set(this.endpoint, port), this.reset(this.endpoint));
    this.rot = undefined;
    const failed = this.map.get(this.key(1, 0, ip));
    if (failed) this.failedAt.set(failed, now);
    const next = this.choose(1, ip);
    if (!f.run || f.run > now) f.run = now;
    let rediscover = false;
    if (now - f.run >= REDISCOVER_MS && !within(f.rediscovered, REDISCOVER_MS, now)) {
      f.rediscovered = now;
      const dns = this.choose(0, ip);
      if (dns) {
        this.reset(dns);
        this.mAddr = dns.ip.slice(0, 31);
        return this.rediscover();
      }
      rediscover = true;
    }
    if (!next) return;
    this.switchTo(next);
    if (rediscover) this.rediscover();
  }

  /** The endpoint deadline fired (see the module doc). */
  private endpointDeadline(): void {
    this.deadline = undefined;
    if (this.registered) return;
    const now = Date.now();
    const ip = this.endpoint.ip;
    this.failedAt.set(this.endpoint, now);
    const best = this.choose(1);
    if (best && within(this.failedAt.get(best) ?? 0, FAIL_WINDOW_MS, now)) return;
    const next = this.choose(1, ip) ?? this.choose(0, ip);
    if (next) this.switchTo(next);
  }

  /** `_client_switch_to_server`: a new socket to `s`, which becomes the login address, and a reg that logs in again. */
  private switchTo(s: RtcServer): void {
    this.reset(s);
    this.mAddr = s.ip.slice(0, 31);
    this.fo.relogin = true;
    this.login();
  }

  /** Unsettle the discovery and send DISCOVER. */
  private rediscover(): void {
    this.discovered = false;
    this.discover();
  }

  /** The client's server becomes `s`, with a fresh timeout manager (`EndpointInitNetwork`). */
  private use(s: RtcServer): void {
    [this.endpoint, this.host, this.tm] = [s, s.ip, { s: { ...s }, n: 0 }];
    this.sent.clear();
  }

  /** `EndpointResetCommonNetwork`: a new socket to `s`. */
  private trace(event: string): void {
    this.opts.logger?.debug(`[rtc-signal] ${event} +${Date.now() - this.startedAt} ms`);
  }

  private reset(s: RtcServer): void {
    this.trace("reset: calls hung up, signalling socket reopened");
    this.use(s);
    this.socket.close();
    this.socket = this.signalSocket();
  }

  /** `signal_timeout_manager_send_req`: await the answer to this request. */
  private track(header: Buffer): void {
    this.sent.set((header.readUInt16LE(4) << 8) | header[42]!, Date.now());
  }

  /**
   * `signal_timeout_manager_recv_resp`: an answer to a tracked request stamps the server copy (u32 running mean over
   * the manager's answers); a DISCOVER, reg or CALL answer stores the copy.
   */
  private answered(kind: number, seq: number): void {
    const at = this.sent.get((kind << 8) | seq);
    if (at === undefined) return;
    this.sent.delete((kind << 8) | seq);
    const now = Date.now();
    const s = this.tm.s;
    s.avgRtt = Math.floor(((this.tm.n * s.avgRtt + ((now - at) >>> 0)) >>> 0) / ++this.tm.n);
    s.lastUsed = now;
    const record = this.map.get(this.key(s.type, s.protocol, s.ip));
    if (record) record.avgRtt = s.avgRtt;
    if (kind === RtcKind.REG || kind === RtcKind.CALL || kind === RtcKind.DISCOVER) this.store({ ...s });
  }

  /**
   * `RTCSdkClient.onWebrtcServerInfo` with one record: it replaces the entry of its type, ip and protocol at the head;
   * over 8 of its type and protocol, the last entry of its type with the highest mean rtt goes.
   */
  private store(s: RtcServer): void {
    const list = [
      s,
      ...this.cache.servers!.filter((o) => o.type !== s.type || o.ip !== s.ip || o.protocol !== s.protocol),
    ];
    if (list.filter((o) => o.type === s.type && o.protocol === s.protocol).length > 8) {
      let drop = -1;
      list.forEach((o, i) => o.type === s.type && o.avgRtt >= (list[drop]?.avgRtt ?? 0) && (drop = i));
      if (drop >= 0) list.splice(drop, 1);
    }
    this.cache.servers = list;
    this.emit("token", { ...this.cache });
  }

  private request(kind: number, extra = 0, b44 = 0) {
    return rtcHeader({ kind, sn: this.opts.sn, seq: this.nextSeq(), route: this.route, extra, b44 });
  }

  private discover(): void {
    const header = this.request(RtcKind.DISCOVER);
    this.track(header);
    this.send(rtcPacket(header));
  }

  /** reg; `refresh` sends it bare whatever the login state, as `ClientTokenRefresh` does. */
  private login(refresh = false): void {
    const header = this.request(RtcKind.REG, WORK_PROTOCOL, this.b44);
    this.track(header);
    if (!refresh && this.registered && this.contactId) {
      const contact = Buffer.alloc(32);
      contact.write(this.contactId, "latin1");
      const auth = rtcEncrypt(this.didLic(), this.sessionKey, header.readUInt32LE(8));
      this.send(rtcPacket(header, RtcBody.KEEP_ALIVE, Buffer.concat([contact, u16(auth.length), auth])));
    } else this.send(rtcPacket(header));
    this.unauthorized = 0;
  }

  private didLic(): Buffer {
    return Buffer.from(`${this.opts.did}:${this.opts.lic}`, "latin1");
  }

  private onDatagram(msg: Buffer): void {
    const p = parseRtcDatagram(msg);
    if (!p) return this.trace(dropped(msg));
    const kind = p.header.readUInt16LE(4);
    if (p.header[14]) this.answered(kind, p.header[42]!);
    if (kind !== RtcKind.DISCOVER && p.header[19]! & 0x01) {
      this.discovered = false;
      this.discover();
    }
    const ours = readNullTerminatedString(p.header.subarray(20, 36), "latin1") === this.opts.sn;
    const response = p.header[14] === 1;
    if (response) this.heard = `${describe(p.header)}${ours ? "" : " for another serial"}`;
    this.trace(`heard ${p.header[14] ? this.heard : describe(p.header)}`);
    if (!ours) return;
    if (kind === RtcKind.DISCOVER && response) this.onDiscover(p.header, p.body);
    else if (kind === RtcKind.REG && response) this.onLogin(p.header, p.body);
    else if (p.body.length < RTC_CALL_BODY_LENGTH) return;
    else if (kind === RtcKind.CALL && response) this.onCallAnswer(p.header, p.body);
    else if (kind === RtcKind.ACK && !response) this.send(reply200(p.header, callBodyHead(p.body)));
    else if (kind === RtcKind.INFO && !response) this.onInfo(p.header, p.body);
    else if (kind === RtcKind.INFO && p.header.readUInt16LE(16) === 200) this.onInfoAck(p.header, p.body);
  }

  /**
   * The decrypted attach JSON of a call body (base64 text first when `base64`), `{}` when absent or unreadable. Traces
   * its shape: length, byte 18, key names, the type and length of `sdp`, and for the attach and a string `sdp` how a
   * strict JSON parse fares, whether text follows the last `}` and whether a control character occurs.
   */
  private attach(header: Buffer, body: Buffer, base64 = false): Record<string, unknown> {
    const n = body.readUInt16LE(4);
    const head = `${describe(header)} attach: ${n} bytes, byte 18 ${header[18]}`;
    let a = body.subarray(RTC_CALL_BODY_LENGTH, RTC_CALL_BODY_LENGTH + n);
    try {
      if (header[18] === 1 && n) a = rtcDecrypt(a, this.sessionKey, header.readUInt32LE(8));
    } catch {
      this.trace(`${head}, unreadable`);
      return {};
    }
    const raw = readNullTerminatedString(a);
    const text = base64 ? Buffer.from(raw, "base64").toString() : raw;
    const o = jsonObject(text);
    const sdp = o?.sdp;
    this.trace(
      `${head}, ${o ? `keys ${Object.keys(o).join(",")}` : "unreadable"}; ${shape(text)}; sdp ${typeof sdp}` +
        (typeof sdp === "string" ? ` of ${sdp.length} chars, ${shape(sdp)}` : ""),
    );
    return o ?? {};
  }

  private onCallAnswer(header: Buffer, body: Buffer): void {
    const uuid = callUuidOf(body);
    const c = this.calls.get(uuid);
    if (!c?.session) return;
    const status = header.readUInt16LE(16);
    if (status !== 100 && status !== 200) {
      c.session = false;
      if (header[13]! < 4 || header[13]! > 8) return;
      if (status === 480 && !c.trying && c.redial === undefined && this.relogin()) {
        clearTimeout(c.timer);
        c.redial = "waiting";
      } else if (status === 480) {
        this.hangup(uuid);
        this.emit("hangup", uuid, 480);
      } else if (status === 486) {
        clearTimeout(c.timer);
        this.emit("busy", uuid);
      }
      return;
    }
    const a = this.attach(header, body);
    if (!c.trying) {
      c.trying = true;
      this.emit("trying", uuid, a.turn);
    }
    this.fo.rounds = 0;
    if (status === 100) Object.assign(this.fo, { alive: Date.now(), run: 0, rediscovered: 0 });
    if (status !== 200 || c.acked) return;
    c.acked = true;
    const caps = typeof a.pbsdp === "string" ? pbTransportCaps(a.pbsdp) : a.transport_caps;
    this.emit("answer", uuid, {
      ftv: typeof a.ftv === "number" ? a.ftv : undefined,
      transportCaps: typeof caps === "number" ? caps : undefined,
    });
    const ack = rtcHeader({ kind: RtcKind.ACK, sn: this.opts.sn, seq: this.nextSeq(), route: header[43]! });
    this.send(rtcPacket(ack, RtcBody.CALL, callBodyHead(body)), c.socket, c.host);
  }

  private onInfo(header: Buffer, body: Buffer): void {
    const uuid = callUuidOf(body);
    const c = this.calls.get(uuid);
    if (!c?.session || this.infos.includes(header[42]!)) return this.send(reply200(header, callBodyHead(body)));
    if (this.infos.push(header[42]!) > 16) this.infos.shift();
    const ok = reply200(header, body);
    this.send(ok, c.socket, c.host);
    setTimeout(() => this.calls.has(uuid) && this.send(ok, c.socket, c.host), 15);
    const a = this.attach(header, body);
    if (c.type === RtcCallType.PRIV1) {
      const { file_candidate: line, file_candidate_num: num } = a;
      if (c.trying && typeof line === "string" && typeof num === "number") this.emit("fileCandidate", uuid, line, num);
      return;
    }
    const o = !c.sdp && typeof a.sdp === "string" ? jsonObject(a.sdp) : undefined;
    if (o) {
      c.sdp = true;
      this.emit(
        "sdp",
        uuid,
        Object.fromEntries(SDP_KEYS.map((k) => [k, typeof o[k] === "string" ? o[k] : ""])) as RtcRemoteSdp,
      );
    }
    const cand = typeof a.candidate === "string" ? a.candidate : "";
    const kind = ["host", "srflx", "relay"].find((t) => cand.includes(t));
    if (kind && !c.candidates.has(kind)) {
      c.candidates.add(kind);
      this.emit("candidate", uuid, cand);
    }
  }

  private onInfoAck(header: Buffer, body: Buffer): void {
    const uuid = callUuidOf(body);
    if (this.calls.get(uuid)?.type !== RtcCallType.PRIV1) return;
    const num = this.attach(header, body, true).file_candidate_num;
    if (typeof num === "number") this.emit("fileCandidateAck", uuid, num);
  }

  private onDiscover(header: Buffer, body: Buffer): void {
    if (header.readUInt16LE(16) !== 200) {
      this.discovered = true;
      return;
    }
    if (header[41] !== RtcBody.JSON) return;
    const discovers = () => [...this.map.keys()].filter((k) => k.startsWith(this.key(1, 0, ""))).length;
    const before = discovers();
    let moved = false;
    const o = jsonObject(readNullTerminatedString(body));
    const addr = o?.server_addr;
    if (typeof addr === "string" && addr.length >= 2) {
      if (!this.registered) this.deadline ??= setTimeout(() => this.endpointDeadline(), ENDPOINT_DEADLINE_MS);
      if (addr === "self" || addr === this.mAddr) {
        if (addr === this.mAddr) [1, 0].forEach((p) => this.add(1, p, addr, false));
        this.discovered = true;
      } else if (!this.calls.size) {
        [1, 0].forEach((p) => this.add(1, p, addr));
        const s = this.choose(1)!;
        this.reset(s);
        this.mAddr = s.ip.slice(0, 31);
        this.discovered = moved = true;
      }
      this.login();
    }
    const saddrs = Array.isArray(o?.saddrs) ? (o.saddrs as unknown[]).slice(0, 16) : [];
    for (const a of saddrs) if (typeof a === "string" && a) [1, 0].forEach((p) => this.add(1, p, a));
    const now = Date.now();
    if (moved || discovers() <= before || !this.fo.run || within(this.fo.switched, SWITCH_GAP_MS, now)) return;
    this.fo.switched = now;
    const next = this.choose(1, this.endpoint.ip);
    if (next) this.switchTo(next);
  }

  private onLogin(header: Buffer, body: Buffer): void {
    const status = header.readUInt16LE(16);
    if (status === 401 && header[41] === RtcBody.PUBKEY && body.length && this.opts.did && this.opts.lic) {
      if (++this.unauthorized >= 2) return this.retryLogin(true);
      this.registered = false;
      this.contactId = "";
      const ts = header.readUInt32LE(8);
      const modulus = readNullTerminatedString(rtcDecrypt(body, RTC_DEFAULT_KEY, ts), "latin1");
      if (modulus.length !== 256) return;
      this.sessionKey = randomChars(16);
      const rsa = rsaEncrypt(Buffer.from(this.sessionKey, "latin1"), modulus);
      const auth = rtcEncrypt(this.didLic(), this.sessionKey, ts);
      this.send(
        rtcPacket(echo(header, this.nextSeq()), RtcBody.SESSION_KEY, Buffer.concat([rsa, u16(auth.length), auth])),
      );
    } else if (status === 200) {
      this.unauthorized = 0;
      this.b44 = header[44]!;
      if (body.length && header[41] === RtcBody.KEEP_ALIVE) this.contactId = readNullTerminatedString(body, "latin1");
      const relogin = this.fo.relogin;
      Object.assign(this.fo, { alive: Date.now(), run: 0, rediscovered: 0, relogin: false });
      this.rot = undefined;
      if (this.registered && !relogin) return;
      this.registered = true;
      clearTimeout(this.retryTimer);
      clearTimeout(this.deadline);
      this.deadline = undefined;
      this.emit("login", this.contactId);
      this.authTimestamp = Math.floor(Date.now() / 1000);
      const { sessionKey: aes, contactId, host: addr, authTimestamp } = this;
      Object.assign(this.cache, { aes, contactId, addr, authTimestamp });
      this.emit("token", { ...this.cache });
      this.redialRefused();
    }
  }
}

/** `_rtc_server_compare`'s rtt term below 101 ms: 20 under 11 ms, one less per step. */
const RTT_STEPS = [11, 21, 31, 41, 51, 101].map((below, i) => [below, 20 - i] as const);

/**
 * `_rtc_server_compare` in f32: the seconds/10 since the last failure `failedAt`, half the seconds/10 since last use (both
 * capped at 100, a stamp unset or ahead of now counts as 100), a quarter of the rtt term plus 20 for the never-written
 * retransmissions.
 */
function score(s: RtcServer, now: number, failedAt: number): number {
  const f = Math.fround;
  const since = (t: number) => (t > now ? 100 : Math.min(f(f(now - t) / 10_000), 100));
  const b = since(s.lastUsed);
  const x = s.avgRtt;
  const rtt =
    RTT_STEPS.find(([below]) => x < below)?.[1] ??
    (x <= 150
      ? f(((x - 100) * -3) / 50 + 15)
      : x <= 200
        ? f((2 * (x - 150)) / -50 + 12)
        : x > 500
          ? 0
          : f(((x - 200) * -5) / 300 + 10));
  return f((failedAt ? since(failedAt) : 100) + 0.5 * b + 0.25 * f(rtt + 20));
}

/** Whether the ms stamp `t` is set, not ahead of `now`, and less than `ms` old. */
function within(t: number, ms: number, now: number): boolean {
  return t > 0 && t <= now && now - t < ms;
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}

/**
 * A JSON object as the app's `cJSON_Parse` reads it: a control character is whitespace outside a string and kept inside
 * one, anything after the top-level value is ignored, and keys match case-insensitively (lowercased here, the first of
 * equals kept). `undefined` when no object parses.
 */
function jsonObject(text: string): Record<string, unknown> | undefined {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const code = c.charCodeAt(0);
    if (quoted && c === "\\") out += c + (text[++i] ?? "");
    else if (code < 0x20) out += quoted ? `\\u${code.toString(16).padStart(4, "0")}` : " ";
    else out += c;
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "{" || c === "[")) depth++;
    else if (!quoted && (c === "}" || c === "]") && --depth === 0) break;
  }
  try {
    const o: unknown = JSON.parse(out);
    if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
    const lower: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) if (!(k.toLowerCase() in lower)) lower[k.toLowerCase()] = v;
    return lower;
  } catch {
    return undefined;
  }
}

/** A datagram {@link parseRtcDatagram} refused: its length, its first u16 and, under a type-8 wrapper, the inner one. */
function dropped(msg: Buffer): string {
  const type = msg.length >= 2 ? msg.readUInt16LE(0) : "none";
  const inner = type === 8 && msg.length >= 24 ? (msg[22]! ^ msg[4]!) | ((msg[23]! ^ msg[5]!) << 8) : "none";
  return `dropped a ${msg.length}-byte datagram, type ${type}, inner type ${inner}`;
}

/** How JSON text fares: a strict `JSON.parse` (ok or the error's name), text after the last `}`, a control character. */
function shape(text: string): string {
  let parse = "ok";
  try {
    JSON.parse(text);
  } catch (e) {
    parse = e instanceof Error ? e.name : "error";
  }
  const tail = text.slice(text.lastIndexOf("}") + 1).length > 0;
  return `JSON.parse ${parse}, text after the last }: ${tail ? "yes" : "no"}, control chars: ${/[\x00-\x1f]/.test(text) ? "yes" : "no"}`;
}

/** A received request's header answered 200, seq kept, over `body`. */
function reply200(rx: Buffer, body: Buffer): Buffer {
  const h = echo(rx, rx[42]!);
  h[14] = 1;
  h.writeUInt16LE(200, 16);
  return rtcPacket(h, RtcBody.CALL, body);
}

/** A received header copied as a request (the app's `NewRTCProtocolByHead`): flags and bytes 37..39 cleared. */
function echo(rx: Buffer, seq: number): Buffer {
  const h = Buffer.alloc(RTC_HEADER_LENGTH);
  for (const [from, to] of [
    [4, 6],
    [8, 19],
    [20, 37],
    [42, 57],
  ] as const)
    rx.copy(h, from, from, to);
  h[14] = 0;
  h.writeUInt16LE(0, 16);
  h[42] = seq;
  return h;
}

/** A datagram's kind by name, and its status when it is an answer (header byte 14), naming no identity. */
function describe(header: Buffer): string {
  const kind = header.readUInt16LE(4);
  const name = Object.entries(RtcKind).find(([, v]) => v === kind)?.[0] ?? String(kind);
  return header[14] ? `${name} ${header.readUInt16LE(16)}` : name;
}
