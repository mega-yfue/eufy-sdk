import { isBluetoothLock, isClassicWifiLock, isSmartDrop, isVideoSmartLock, lockMqttWire } from "../device-family.js";
import { DeviceType } from "../device-types.js";
import { WEEKDAYS, type Weekday } from "../weekdays.js";
import { u16le } from "../../core/util.js";
import { LockPushEvent } from "../push-events.js";
import { describeDevice } from "./access.js";
import { thingWrite, timezoneRead } from "./bundle.js";
import { method, propertiesOf, provided, type Members, type Surface } from "./members.js";
import type { AvailabilityContext, CapabilityModule, CommandContext, InboundSignal } from "./types.js";
import type {
  Command,
  CommandSink,
  AutoLockSnapshot,
  DeviceUserDirectory,
  Ff09SettingsReader,
  MediaProvider,
} from "../../core/contracts.js";

/**
 * Bound lock controls — the object returned by `dev.lock()`.
 *
 * Everything is DERIVED from `LOCK_MEMBERS`. `lock`/`unlock` drive every lock-family actuator over the
 * wire its family takes: the shared `ff09` frame on the T8531 video smart lock and the T85D0 garage door,
 * the T8530 video lock's own `set-payload`, the keyed-payload envelope on the classic Wi-Fi lock (the
 * `T8520`-range unit that never negotiates a session key) and, as `lockV12`, on the T8501/T8503, and the station's door-lock pass-through on the
 * Bluetooth lock. This module emits ONE transport-neutral intent per
 * wire (identity fields only, no wire bytes, no cipher, no routing key) and names no transport: the command
 * sink routes P2P vs MQTT by the device's topology, and the chosen transport's command router builds the
 * frame + envelope and re-resolves its own routing tail. `addPasscode` encodes its `ff09` field values itself
 * and hands them to the injected `Ff09SettingsReader.exchange`, which builds the frame, cipher and envelope
 * around them and answers the reply; the cloud's records go through the injected `DeviceUserDirectory`.
 * Which pipe it is does not reach `dev.lock()` — its surface is identical either way, the same way
 * P2P-vs-cloud is hidden for live media.
 *
 * Classic Wi-Fi lock: it answers every command with a result code (0 = done), so on it the two reject on a refusal or an unanswered command as well as on missing identity.
 */
export type LockActions = Surface<typeof LOCK_MEMBERS>;

/** Native video-lock command vocabulary, sent to its station under the station's member account. */
const VIDEO_LOCK_CMD = { ACTUATE: 1961, STATUS: 1955, NOTIFY: 1351 } as const;

/**
 * A T8501/T8503 stating `"1"` here takes the app's G3 wire (an ECDH key, version `14`), not ported, so it keeps the
 * `ff09` frame; any other takes `lockV12`, whatever its device type (`ESLAnkerBleV12P2PService`, app 6.1.61).
 */
const G3_LOCK_PARAM = 6610;

/** The `ff09` opcode of the status notify a lock on secure MQTT sends after its state changes. */
const FF09_STATUS_NOTIFY = 74;

/**
 * Opens a SmartDrop lid with `SET_PAYLOAD` 2100 at level 2, the only direction its wire has; the lid does not
 * open on the same frame at level 1.
 */
function openLid(ctx: CommandContext, sink: CommandSink): Promise<void> {
  return sink.dispatch({
    kind: "set-payload",
    cmd: 2100,
    payload: { isOpen: 1, userIndex: 0 },
    channel: ctx.channel,
    mValue3: 0,
  });
}

/**
 * The actuation intent, or a refusal naming what is missing. Identity is a genuine precondition — the
 * frame carries the member fields — and a generated "not a valid value" message would misreport it. Only the
 * `ff09` frame needs an admin id (its key is built from it); the video lock's and the keyed payload's `userId`
 * is left out on a member stating none, as the app's Gson does, and the pass-through keys with the user's own id.
 */
function actuate(engage: boolean, ctx: CommandContext, sink: CommandSink): Promise<void> {
  const lockV12 = /^T850[13]/.test(ctx.serial ?? "") && ctx.paramValue?.(G3_LOCK_PARAM) !== "1";
  const kind = isVideoSmartLock(ctx)
    ? undefined
    : isClassicWifiLock(ctx) || lockV12
      ? "keyed-payload-actuate"
      : isBluetoothLock(ctx)
        ? "doorlock-pass-through-actuate"
        : "ff09-actuate";
  if (!ctx.shortUserId || (!kind && !ctx.accountName) || (kind === "ff09-actuate" && !ctx.adminUserId)) {
    return Promise.reject(
      new Error(
        `lock: missing member identity (short_user_id, user name on video locks, admin_user_id on ff09 locks) [${describeDevice(ctx)}]`,
      ),
    );
  }
  if (!kind) {
    return sink.dispatch({
      kind: "set-payload",
      cmd: VIDEO_LOCK_CMD.ACTUATE,
      channel: ctx.channel,
      mValue3: 0,
      stationAccount: true,
      payload: {
        shortUserId: ctx.shortUserId,
        slOperation: engage ? 1 : 0,
        userId: ctx.adminUserId,
        userName: ctx.accountName,
      },
    });
  }
  const identity = {
    engage,
    username: ctx.accountName ?? "",
    shortUserId: ctx.shortUserId,
    deviceSn: ctx.serial ?? "",
  };
  if (kind === "ff09-actuate" && nativeMqtt(ctx))
    return sink.dispatch(
      serviceWrite(35, 6018, [
        tlv(0xa3, Buffer.from([engage ? 0 : 1])),
        tlv(0xa4, Buffer.from(identity.username, "utf8")),
        tlv(0xa5, Buffer.from(ctx.shortUserId, "hex")),
      ]),
    );
  if (kind === "doorlock-pass-through-actuate") return sink.dispatch({ kind, ...identity });
  if (kind === "keyed-payload-actuate")
    return sink.dispatch({ kind, adminUserId: ctx.adminUserId, ...identity, ...(lockV12 && { lockV12 }) });
  return sink.dispatch({ kind, adminUserId: ctx.adminUserId!, ...identity });
}

/**
 * A lock the app's native lock screens drive over secure MQTT ({@link lockMqttWire}): its lock/unlock and auto-lock go
 * through the lock's own MQTT settings service ({@link serviceWrite}), not as an `ff09-*` intent.
 */
const nativeMqtt = (ctx: CommandContext): boolean =>
  lockMqttWire(ctx.model, !(ctx.homeBaseAttached ?? ctx.stationSerial !== undefined)) === "native";

/**
 * Whether a lock's charge reads on 1101. The app reads a lock behind a station on 1101 and a standalone lock on 6001,
 * the param its status notify lands on (`ESLLockHelper.getStationLockBatteryLevel` / `getWifiLockBatteryLevel`); both
 * write one `battery`, so a stale 1101 would overwrite it. A standalone lock that never reported 6001 keeps 1101.
 */
export const readsStandardBattery = (ctx: AvailabilityContext): boolean =>
  (ctx.homeBaseAttached ?? ctx.stationSerial !== undefined) || !ctx.paramIds?.has(6001);

const tlv = (tag: number, value: Buffer) => ({ tag, value });

/**
 * A write through the lock's own MQTT settings service: `ff09` opcode `cmdCode` under `apiCommand`, its result awaited
 * 20 s, once; `preserve` the settings read tags whose bytes follow `fields`.
 */
function serviceWrite(
  cmdCode: number,
  apiCommand: number,
  fields: { tag: number; value: Buffer }[],
  preserve?: (number | Buffer)[],
): Command {
  return {
    kind: "mqtt-dp",
    mqttCmdCode: 9,
    cmdCode,
    fields,
    subVersion: 3,
    functionType: 2,
    encrypt: true,
    lockService: true,
    apiCommand,
    ...(preserve && { preserve }),
    timeoutS: 20,
  };
}

/** A SmartDrop lid opens only standalone and never engages. Other lock families retain their controls. */
function actuationAvailable(ctx: CommandContext, engage: boolean): boolean {
  return !isSmartDrop(ctx) || (!engage && ctx.stationSerial === undefined);
}

/**
 * The T8530's auto-lock writes, as its auto-lock screen sends them over its settings read (1958 over 1959): paramType
 * 6500 with `isAutoLock` and `autoLockTime` (the read's delay where none is given), then for a schedule paramType 6501
 * with `isSchedule` and `scheduleStart`/`scheduleEnd`, each hour and minute as two lowercase hex digits.
 */
function videoLockAutoLock(
  ctx: CommandContext,
  enabled: boolean,
  delaySeconds?: number,
  schedule?: Pick<AutoLockSnapshot, "isSchedule" | "scheduleStartTime" | "scheduleEndTime">,
): Command {
  const write = (paramType: number, param: Record<string, unknown>) =>
    thingWrite("smart_lock_set_setting_params", JSON.stringify({ paramType, param }), ctx)!;
  const hex = (t: [number, number]) => t.map((n) => n.toString(16).padStart(2, "0")).join("");
  const autoLock = write(6500, { isAutoLock: enabled ? 1 : 0, autoLockTime: delaySeconds });
  if (!schedule) return autoLock;
  const window = { isSchedule: schedule.isSchedule ? 1 : 0, scheduleStart: hex(schedule.scheduleStartTime) };
  return { ...autoLock, next: write(6501, { ...window, scheduleEnd: hex(schedule.scheduleEndTime) }) };
}

/** A T8530's 1959 settings read as its auto-lock snapshot, each field the app's default where the read has none. */
function videoLockSnapshot(read: Record<string, unknown>): AutoLockSnapshot {
  const time = (v: unknown, d: string): [number, number] => {
    const t = typeof v === "string" && v.length === 4 ? v : d;
    return [parseInt(t.slice(0, 2), 16), parseInt(t.slice(2), 16)];
  };
  return {
    enabled: Number(read.isAutoLock ?? 0) === 1,
    delaySeconds: Number(read.autoLockTime ?? 30),
    isSchedule: Number(read.isSchedule ?? 0) === 1,
    scheduleStartTime: time(read.scheduleStart, "1700"),
    scheduleEndTime: time(read.scheduleEnd, "0600"),
  };
}

/** Live status read; unknown states remain unknown and device refusals reject. */
async function refreshStatus(
  query: NonNullable<MediaProvider["p2pQuery"]>,
  timezone: string,
): Promise<boolean | undefined> {
  const payload = await query(VIDEO_LOCK_CMD.STATUS, {
    payload: { timezone },
  });
  if (payload.code !== 0) throw new Error(`lock.refreshStatus: device result ${String(payload.code)}`);
  return nativeState(payload.slState);
}

/** Only the two settled states ("3", "4") carry a boolean. */
function nativeState(raw: unknown): boolean | undefined {
  if (raw === "3") return false;
  if (raw === "4") return true;
  return undefined;
}

/** Successful video-lock status reports, attributed by the resolved device type. */
function nativeReport(signal: InboundSignal): Record<string, unknown> | undefined {
  if (
    signal.source !== "p2p-frame" ||
    !isVideoSmartLock(signal) ||
    signal.commandId !== VIDEO_LOCK_CMD.NOTIFY ||
    signal.json?.cmd !== VIDEO_LOCK_CMD.STATUS
  )
    return undefined;
  const report = signal.json.payload as Record<string, unknown> | undefined;
  return report?.code === 0 ? report : undefined;
}

/**
 * The keypad's `ff09` opcodes and the envelope `apiCommand` the app sends them under on a C33, C30 and S3: add a code,
 * change one, list them all, and delete a user with every code stored under it.
 */
const KEYPAD = { add: 0x24, change: 0x26, list: 0x2c, delete: 0x2d, apiCommand: 6012 } as const;

/**
 * The locks that take keypad codes over `ff09`: the Smart Lock C33, C30 and C220 and the FamiLock S3. The C220 takes
 * them over its own P2P session.
 */
const KEYPAD_LOCKS: readonly (number | undefined)[] = [
  DeviceType.LOCK_85L0,
  DeviceType.LOCK_85D0,
  DeviceType.LOCK_8506,
  DeviceType.LOCK_85V0,
];

/**
 * A code's window: its frame's user type `A4`, fields `A5`–`A9`, single-use `AA` and validity `AD`, and the cloud
 * schedule recorded for it on a C33, C30 or C220, whose instants fall on the lock's clock `tz`.
 */
interface KeypadWindow {
  userType: number;
  fields: Buffer[];
  singleUse: number;
  validity: number;
  schedule(tz: string | undefined): string;
}

/**
 * A permanent code's window: in the frame, user type `4`, start date `00000000`, end date `ffffffff`, every weekday
 * `7f` and `00:00` to no end time `ffff` (`A5`–`A9`), single-use `0`, validity `0`; in the cloud, the unbounded
 * schedule.
 */
const PERMANENT: KeypadWindow = {
  userType: 4,
  fields: [
    Buffer.from([0, 0, 0, 0]),
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    Buffer.from([0x7f]),
    Buffer.from([0, 0]),
    Buffer.from([0xff, 0xff]),
  ],
  singleUse: 0,
  validity: 0,
  schedule: () =>
    JSON.stringify({
      startDate: 0,
      endDate: -1,
      timePeriodNum: 1,
      timePeriods: [{ periodic: 127, startTime: "0:0", endTime: "-1:-1" }],
    }),
};

/**
 * A formatter on the zone the app maps the lock's reported `tz` to ({@link timezoneRead}), its days `YYYY-MM-DD`.
 * Throws on a zone it maps to none.
 */
function lockClock(tz: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-CA", { ...options, timeZone: timezoneRead(tz ?? "") });
  } catch {
    throw new Error(`lock.addPasscode: the lock's zone ${JSON.stringify(tz)} is not one the app maps`);
  }
}

/**
 * The instant, in seconds, that `wall` (a wall time read as UTC, in seconds) names on the lock's clock `tz`
 * ({@link lockClock}).
 */
function onLockClock(tz: string | undefined, wall: number): number {
  const clock = lockClock(tz, { timeZoneName: "longOffset" });
  const offset = (at: number) => {
    const [, sign = "+", h = "0", m = "0"] = /GMT([+-])(\d{2}):(\d{2})/.exec(clock.format(at * 1000)) ?? [];
    return (sign === "-" ? -1 : 1) * (Number(h) * 3600 + Number(m) * 60);
  };
  return wall - offset(wall - offset(wall));
}

/** A `YYYY-MM-DDTHH:MM` wall time, it and its day's midnight read as UTC in seconds; `undefined` for no real minute. */
function wallTime(text: string) {
  const d = new Date(`${text}Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 16) !== text) return undefined;
  const [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
  const [hour, minute, at] = [d.getUTCHours(), d.getUTCMinutes(), d.getTime() / 1000];
  return { year, month, day, hour, minute, at, midnight: at - hour * 3600 - minute * 60 };
}

/** A day as the frame spells it: `u16 LE year ‖ month ‖ day`. */
const frameDate = (t: { year: number; month: number; day: number }) =>
  Buffer.from([t.year & 0xff, t.year >> 8, t.month, t.day]);

/**
 * A Time Span's window as the app adds one: in the frame, each date as {@link frameDate}, every weekday `ff`, each
 * time as `[hour, minute]`, validity `2`; in the cloud, the first day's midnight and the last day's
 * 23:59:59 as instants on the lock's clock `tz`, `periodic` 255 and the times as `HH:MM`. Throws on a bound that is
 * not a whole minute of a real date or an end not after its start; its schedule throws on a zone
 * {@link lockClock} maps to none.
 */
function timeSpan(span: { starts: string; ends: string }): KeypadWindow {
  const [s, e] = [wallTime(span.starts), wallTime(span.ends)];
  if (!s || !e || e.at <= s.at) throw new Error(`lock.addPasscode: ${JSON.stringify(span)} is not a time span`);
  return {
    ...PERMANENT,
    fields: [
      frameDate(s),
      frameDate(e),
      Buffer.from([0xff]),
      Buffer.from([s.hour, s.minute]),
      Buffer.from([e.hour, e.minute]),
    ],
    validity: 2,
    schedule: (tz) =>
      JSON.stringify({
        startDate: onLockClock(tz, s.midnight),
        endDate: onLockClock(tz, e.midnight + 86399),
        timePeriodNum: 1,
        timePeriods: [{ periodic: 255, startTime: span.starts.slice(11), endTime: span.ends.slice(11) }],
      }),
  };
}

/**
 * A Repeated Entry's window as the app adds one: in the frame, each `YYYY-MM-DD` day as {@link frameDate}, the
 * `days` as a mask in {@link WEEKDAYS} order with the top bit set (Monday, Wednesday and Friday are `aa`), all day
 * (`0000` to `ffff`), validity `1`; in the cloud, the first day's midnight and the last day's 23:59:59 as instants on
 * the lock's clock `tz`, `periodic` the frame's weekday byte and `0:0` to `-1:-1`. Throws on a bound that is not a
 * real day, an end before its start, no weekday or one not in {@link WEEKDAYS}; its schedule throws on a zone
 * {@link lockClock} maps to none.
 */
function repeatedEntry(entry: { starts: string; ends: string; days: readonly Weekday[] }): KeypadWindow {
  const [s, e] = [wallTime(`${entry.starts}T00:00`), wallTime(`${entry.ends}T00:00`)];
  const known = entry.days.length > 0 && entry.days.every((d) => WEEKDAYS.includes(d));
  if (!s || !e || e.at < s.at || !known)
    throw new Error(`lock.addPasscode: ${JSON.stringify(entry)} is not a repeated entry`);
  const week = entry.days.reduce((mask, d) => mask | (1 << WEEKDAYS.indexOf(d)), 0x80);
  return {
    ...PERMANENT,
    fields: [frameDate(s), frameDate(e), Buffer.from([week]), Buffer.from([0, 0]), Buffer.from([0xff, 0xff])],
    validity: 1,
    schedule: (tz) =>
      JSON.stringify({
        startDate: onLockClock(tz, s.midnight),
        endDate: onLockClock(tz, e.midnight + 86399),
        timePeriodNum: 1,
        timePeriods: [{ periodic: week, startTime: "0:0", endTime: "-1:-1" }],
      }),
  };
}

/**
 * A One-Time code's window as the app adds one: user type `5`, start date `starts`, the permanent code's end date
 * and times, every weekday `ff`, single-use `1`, validity `0`; in the cloud, the unbounded schedule.
 */
const oneTime = (starts: Buffer): KeypadWindow => ({
  ...PERMANENT,
  userType: 5,
  fields: [
    starts,
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    Buffer.from([0xff]),
    Buffer.from([0, 0]),
    Buffer.from([0xff, 0xff]),
  ],
  singleUse: 1,
});

/** Today on the lock's clock `tz` ({@link lockClock}), as {@link frameDate}. */
function lockToday(tz: string | undefined): Buffer {
  const [year = 0, month = 0, day = 0] = lockClock(tz, {}).format(Date.now()).split("-").map(Number);
  return frameDate({ year, month, day });
}

/**
 * A window's cloud schedule as the app records it on a FamiLock S3: the frame's `A5`–`A9` as upper-case hex, the
 * weekday byte with its top bit set, so `FF` for a permanent code, whose frame sends `7f`.
 */
function famiLockSchedule({ fields: [startDay, endDay, week, startTime, endTime] }: KeypadWindow): string {
  const hex = (b: Buffer) => b.toString("hex").toUpperCase();
  return JSON.stringify({
    startDay: hex(startDay!),
    endDay: hex(endDay!),
    week: hex(Buffer.from([week![0]! | 0x80])),
    startTime: hex(startTime!),
    endTime: hex(endTime!),
  });
}

/**
 * When a keypad code admits its holder, on the lock's own clock: wall times `YYYY-MM-DDTHH:MM` for a Time Span, days
 * `YYYY-MM-DD` and the weekdays for a Repeated Entry, `once` for a One-Time code.
 */
export type KeypadValidity =
  { starts: string; ends: string } | { starts: string; ends: string; days: readonly Weekday[] } | { once: true };

/** A two-byte short id or password id as the cloud spells it: upper-case hex. */
const shortHex = (id: Buffer) => id.toString("hex").toUpperCase();

/**
 * Add a keypad code under `window` as the app does: the cloud creates the user and assigns its short id, the lock
 * stores the code under it and answers the code's password id in `a1`, and the cloud records that id in upper-case
 * hex with `schedule`, the window's cloud record. The frame's fields are the code in ASCII, the window's user type,
 * `A5`–`A9` and single-use flag, the name, the short id and the window's validity. A code that is not digits rejects
 * before anything is sent. A failure after the user is created names it and keeps it, as the app does; an add the lock
 * does not answer may have stored the code.
 */
async function addPasscode(
  users: DeviceUserDirectory,
  exchange: NonNullable<Ff09SettingsReader["exchange"]>,
  name: string,
  passcode: string,
  window: KeypadWindow,
  schedule: string,
): Promise<{ shortUserId: string; passwordId: string }> {
  if (!/^\d+$/.test(passcode)) throw new Error("lock.addPasscode: a passcode is digits only");
  const shortUserId = await users.addUser(name);
  const remains = `cloud user ${shortUserId} remains`;
  const passwordId = await exchange(KEYPAD.add, KEYPAD.apiCommand, [
    Buffer.from(passcode, "ascii"),
    Buffer.from([window.userType]),
    ...window.fields,
    Buffer.from([window.singleUse]),
    Buffer.from(name, "utf8"),
    Buffer.from(shortUserId, "hex"),
    Buffer.from([window.validity]),
  ]).then(
    (reply) => {
      if (reply.status !== 0) throw new Error(`lock.addPasscode: device result ${reply.status} (${remains})`);
      const id = reply.fields.get(0xa1);
      if (id?.length !== 2) throw new Error(`lock.addPasscode: the reply carries no password id (${remains})`);
      return shortHex(id);
    },
    (e: Error) => {
      throw new Error(`lock.addPasscode: ${e.message}; the lock may hold the code (${remains})`, { cause: e });
    },
  );
  await users.savePassword(shortUserId, passwordId, schedule).catch((e: Error) => {
    throw new Error(
      `lock.addPasscode: code ${passwordId} of user ${shortUserId} is on the lock, not in the cloud: ${e.message}`,
      { cause: e },
    );
  });
  return { shortUserId, passwordId };
}

/**
 * A keypad code as its lock lists it: its user's short id and name, its password id, and when it admits its holder,
 * absent for a permanent code. The lock lists no digits.
 */
export interface KeypadPasscode {
  shortUserId: string;
  passwordId: string;
  name: string;
  when?: KeypadValidity;
}

/** The field `tag` of a listed code, `length` bytes long where one is given; throws on a code without it. */
function listedField(code: ReadonlyMap<number, Buffer>, tag: number, length?: number): Buffer {
  const value = code.get(tag);
  if (!value || (length !== undefined && value.length !== length))
    throw new Error(`lock.listPasscodes: a listed code carries no usable field ${tag.toString(16)}`);
  return value;
}

/**
 * When a listed code admits its holder, `undefined` for a permanent one: user type `a2` `5` is a One-Time code,
 * validity `ad` `2` a Time Span on every weekday, `1` a Repeated Entry on all day, and no `ad` with dates `00000000`
 * to `ffffffff`, every weekday and all day a permanent code, the account's own included. A C30 may leave `ad` out of
 * a scheduled code: with an end date, all day is a Repeated Entry and hours on every weekday a Time Span. The dates
 * `a4`–`a5`, weekday byte `a6` and times `a7`–`a8` are spelled as {@link KeypadWindow} sends them. Throws on any
 * other window.
 */
function listedValidity(code: ReadonlyMap<number, Buffer>): KeypadValidity | undefined {
  const two = (n: number | undefined) => String(n).padStart(2, "0");
  const day = (tag: number) => {
    const d = listedField(code, tag, 4);
    return `${String(d.readUInt16LE(0)).padStart(4, "0")}-${two(d[2])}-${two(d[3])}`;
  };
  const time = (tag: number) => [...listedField(code, tag, 2)].map(two).join(":");
  const week = listedField(code, 0xa6, 1)[0]!;
  const allDay =
    listedField(code, 0xa7, 2).readUInt16BE(0) === 0 && listedField(code, 0xa8, 2).readUInt16BE(0) === 0xffff;
  const validity = code.get(0xad)?.[0];
  if (listedField(code, 0xa2, 1)[0] === 5) return { once: true };
  const unbounded =
    listedField(code, 0xa4, 4).readUInt32BE(0) === 0 && listedField(code, 0xa5, 4).readUInt32BE(0) === 0xffffffff;
  if (validity === undefined && unbounded && allDay && (week & 0x7f) === 0x7f) return undefined;
  const unstated = validity === undefined && listedField(code, 0xa5, 4).readUInt32BE(0) !== 0xffffffff;
  if (allDay && (validity === 1 || unstated))
    return { starts: day(0xa4), ends: day(0xa5), days: WEEKDAYS.filter((_, bit) => week & (1 << bit)) };
  if (week === 0xff && (validity === 2 || unstated))
    return { starts: `${day(0xa4)}T${time(0xa7)}`, ends: `${day(0xa5)}T${time(0xa8)}` };
  const window = [0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xad].map((tag) => code.get(tag)?.toString("hex") ?? "-").join(" ");
  throw new Error(`lock.listPasscodes: code ${shortHex(listedField(code, 0xa3, 2))} has an unknown window ${window}`);
}

/**
 * List a lock's keypad codes as the app does. The lock answers in pages: each query carries the number of entries
 * received so far, and status `0` promises another page where `5` ends the list, on an empty page too. An entry is
 * the fields `a1`–`ad`, `a1` first, and stands for one credential whose type `a1` states: `1` a fingerprint, `2` a
 * keypad code, `3` an NFC card, `4` a palm vein, `5` a face. Every entry counts towards the next page and the codes
 * alone are listed, `a3` their password id and `aa` their user's short id. Any other status, and a page that promises
 * more and holds no entry, rejects the whole list.
 */
async function listPasscodes(exchange: NonNullable<Ff09SettingsReader["exchange"]>): Promise<KeypadPasscode[]> {
  const entries: Map<number, Buffer>[] = [];
  let status: number;
  do {
    const received = entries.length;
    const reply = await exchange(KEYPAD.list, KEYPAD.apiCommand, [Buffer.from([received])]);
    for (const { tag, value } of reply.run) {
      if (tag === 0xa1) entries.push(new Map());
      entries.at(-1)?.set(tag, value);
    }
    status = reply.status;
    if (status !== 5 && (status !== 0 || entries.length === received))
      throw new Error(`lock.listPasscodes: device result ${status} after ${received} entries`);
  } while (status === 0);
  return entries
    .filter((entry) => entry.get(0xa1)?.[0] === 2)
    .map((code) => ({
      shortUserId: shortHex(listedField(code, 0xaa, 2)),
      passwordId: shortHex(listedField(code, 0xa3, 2)),
      name: listedField(code, 0xa9).toString("utf8"),
      when: listedValidity(code),
    }));
}

/**
 * Change the keypad code `passwordId` as the app does: one frame carrying the code's password id and the new code in
 * ASCII, which the lock answers with status `0`. The code keeps its user, password id and schedule, and the cloud,
 * which never holds the code, is left as it is. A password id that is not 4 hex digits and a code that is not digits
 * reject before anything is sent, and a lock refusal rejects with its status. A change the lock does not answer
 * rejects with either code possibly in force.
 */
async function changePasscode(
  exchange: NonNullable<Ff09SettingsReader["exchange"]>,
  passwordId: string,
  passcode: string,
): Promise<void> {
  if (!/^[0-9a-fA-F]{4}$/.test(passwordId)) throw new Error("lock.changePasscode: a password id is 4 hex digits");
  if (!/^\d+$/.test(passcode)) throw new Error("lock.changePasscode: a passcode is digits only");
  const reply = await exchange(KEYPAD.change, KEYPAD.apiCommand, [
    Buffer.from(passwordId, "hex"),
    Buffer.from(passcode, "ascii"),
  ]);
  if (reply.status !== 0) throw new Error(`lock.changePasscode: device result ${reply.status}`);
}

/**
 * Delete a keypad user as the app does: the lock drops the user `shortUserId` and every code stored under it,
 * answering status `0`, then the cloud drops the user's record and the passwords recorded under it. A lock refusal
 * rejects with its status before the cloud is touched. A short id that is not 4 hex digits, and the acting account's
 * own `ownShortUserId`, reject before anything is sent.
 */
async function deleteUser(
  users: DeviceUserDirectory,
  exchange: NonNullable<Ff09SettingsReader["exchange"]>,
  ownShortUserId: string,
  shortUserId: string,
): Promise<void> {
  if (!/^[0-9a-fA-F]{4}$/.test(shortUserId)) throw new Error("lock.deleteUser: a short id is 4 hex digits");
  if (shortUserId.toLowerCase() === ownShortUserId.toLowerCase()) {
    throw new Error("lock.deleteUser: refusing to delete the account's own user");
  }
  const reply = await exchange(KEYPAD.delete, KEYPAD.apiCommand, [Buffer.from(shortUserId, "hex")]);
  if (reply.status !== 0) throw new Error(`lock.deleteUser: device result ${reply.status}`);
  await users.deleteUser(shortUserId);
}

/**
 * Whether the device speaks the `ff09` settings frames at all. The classic Wi-Fi lock actuates over its
 * own keyed envelope and never negotiates the session key those frames ride on, so a settings write
 * aimed at it can only time out — the members are withheld there rather than offered and failing. The
 * Bluetooth lock is withheld too: on the one unit tried, its T8021 bridge's session held only the set-payload
 * key, so the SDK refused the settings frame before sending it. Whether the lock would accept a settings frame
 * at all is untested.
 */
const speaksFf09Settings = (ctx: CommandContext): boolean =>
  !isClassicWifiLock(ctx) && !isBluetoothLock(ctx) && !isSmartDrop(ctx);

/**
 * Every `lock` feature, declared once. The lock's settings are its described things (`smart_lock_*`), written as
 * its bundle and its own settings screen send them.
 *
 * Exported but NOT published: each entry states its wire id and its gate,
 * which the reference site does not carry.
 * @internal
 */
export const LOCK_MEMBERS = {
  /**
   * The lock's state, "4" = locked, "3" = unlocked: on param 6000 when the lock is its own station, on param 1912
   * (`APP_CMD_DOORLOCK_GET_STATE`) when it sits behind one.
   * `writtenElsewhere` points at the `lock`/`unlock` methods — a single `write` cannot express two
   * verbs that carry no value.
   */
  locked: {
    param: 6000,
    readAliases: [{ paramType: 1912, available: (ctx) => ctx.homeBaseAttached ?? ctx.stationSerial !== undefined }],
    type: "bool",
    kind: "boolean",
    writtenElsewhere: true,
    coerce: (raw) => String(raw).trim() === "4",
    description: "Lock state, true=locked (param 6000 on its own station, 1912 behind one; 4=locked, 3=unlocked).",
  },
  /**
   * Cell charge as a percentage, on param 1101 or smart-lock param 6001. Named `battery`
   * within this capability rather than deferring to the `battery` capability: a lock resolves as a lock,
   * so the accessor is `dev.lock().battery`. A standalone lock that reports 6001 reads it alone, as the app does
   * ({@link readsStandardBattery}).
   */
  battery: {
    param: 1101,
    readAvailable: readsStandardBattery,
    readAliases: [{ paramType: 6001 }],
    type: "number",
    unit: "%",
    kind: "percent",
    description: "Lock battery level 0-100 (param 1101, alias 6001).",
  },

  /**
   * Lock the deadbolt/door. Resolves after sending, without confirming physical state — except on the
   * classic Wi-Fi lock, which answers: there it rejects on a device refusal or no reply as well.
   */
  lock: method(
    ({ ctx, sink }) =>
      (): Promise<void> =>
        actuate(true, ctx, sink),
    "Lock the deadbolt/door.",
    (ctx) => actuationAvailable(ctx, true),
  ),
  /**
   * Unlock the deadbolt/door, or open a SmartDrop lid. Resolves after sending, without confirming physical
   * state — except on the classic Wi-Fi lock, which answers: there it rejects on a device refusal or no
   * reply as well.
   */
  unlock: method(
    ({ ctx, sink }) =>
      (): Promise<void> =>
        isSmartDrop(ctx) ? openLid(ctx, sink) : actuate(false, ctx, sink),
    "Unlock the deadbolt/door.",
    (ctx) => actuationAvailable(ctx, false),
  ),

  /**
   * Read-modify-write the auto-lock setting: the transport GETs the device's current settings, changes
   * only `enabled` (+ `delaySeconds` if given — otherwise the current delay is preserved), and writes the
   * rest back verbatim. Works on both the T8531 video lock and the T85D0 garage/lock, which share the
   * identical settings frame. `schedule`, as `getAutoLockState` reads it, is written only on a lock that is its own
   * station, in the same frame, as its auto-lock screen sends it, and on the T8530 ({@link videoLockAutoLock}).
   *
   * **Unlike `lock`/`unlock` this can reject on a device TIMEOUT**, not just missing identity — the GET
   * step is a genuine precondition, so this one is not fire-and-forget.
   */
  setAutoLock: method(
    ({ ctx, sink }) =>
      (
        enabled: boolean,
        delaySeconds?: number,
        schedule?: Pick<AutoLockSnapshot, "isSchedule" | "scheduleStartTime" | "scheduleEndTime">,
      ): Promise<void> => {
        const times = schedule ? [schedule.scheduleStartTime, schedule.scheduleEndTime] : [];
        if (
          times.some(([h, m]) => !(Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h < 24 && m >= 0 && m < 60))
        )
          return Promise.reject(new Error(`lock.setAutoLock: schedule times must be [hour 0-23, minute 0-59]`));
        if (isVideoSmartLock(ctx)) return sink.dispatch(videoLockAutoLock(ctx, enabled, delaySeconds, schedule));
        if (!ctx.adminUserId) {
          return Promise.reject(
            new Error(`lock.setAutoLock: missing member identity (admin_user_id) [${describeDevice(ctx)}]`),
          );
        }
        // Its settings frame (paramType 0): enable, delay, the schedule flag, start and end ([hour, minute]) and the
        // door-state check, each the lock's own read where not given.
        if (nativeMqtt(ctx)) {
          const delay = delaySeconds === undefined ? 0xa2 : u16le(delaySeconds);
          const window = schedule
            ? [Buffer.from([schedule.isSchedule ? 1 : 0]), ...times.map((t) => Buffer.from(t))]
            : [0xa3, 0xa4, 0xa5];
          return sink.dispatch(
            serviceWrite(
              52,
              6015,
              [tlv(0xa3, Buffer.from([0])), tlv(0xa4, Buffer.from([enabled ? 1 : 0]))],
              [delay, ...window, 0xb4],
            ),
          );
        }
        if (schedule)
          return Promise.reject(new Error(`lock.setAutoLock: no schedule write on this lock [${describeDevice(ctx)}]`));
        return sink.dispatch({
          kind: "ff09-autolock",
          adminUserId: ctx.adminUserId,
          deviceSn: ctx.serial ?? "",
          enabled,
          delaySeconds,
        });
      },
    "Read-modify-write the auto-lock setting, preserving the fields it does not change.",
    speaksFf09Settings,
  ),

  /**
   * Add a keypad code for a new user on a Smart Lock C33, C30 or C220 or a FamiLock S3: permanent, or as `when`
   * asks, on the lock's own clock — a Time Span, a Repeated Entry or a One-Time code. An S3's One-Time code starts
   * today on that clock, as the app adds one. A code, window or schedule that cannot be sent rejects before anything
   * is sent. Answers the user's short id and the code's password id.
   */
  addPasscode: provided(
    "deviceUsers",
    (users, { ctx, ff09Settings }) => {
      const exchange = ff09Settings?.exchange?.bind(ff09Settings);
      const tz = ctx.deviceTimezone;
      const famiLock = ctx.deviceType === DeviceType.LOCK_85V0;
      return KEYPAD_LOCKS.includes(ctx.deviceType) && exchange
        ? async (name: string, passcode: string, when?: KeypadValidity) => {
            const window = !when
              ? PERMANENT
              : "once" in when
                ? oneTime(famiLock ? lockToday(tz) : Buffer.alloc(4))
                : "days" in when
                  ? repeatedEntry(when)
                  : timeSpan(when);
            const schedule = famiLock ? famiLockSchedule(window) : window.schedule(tz);
            return addPasscode(users, exchange, name, passcode, window, schedule);
          }
        : undefined;
    },
    "Add a keypad passcode for a new user: permanent, within a time span, on repeated weekdays, or once.",
  ),

  /**
   * List the keypad codes a Smart Lock C33, C30 or C220 or a FamiLock S3 holds, the account's own included: each
   * one's user, password id and window, on the lock's own clock, and never its digits.
   */
  listPasscodes: {
    ...provided(
      "ff09Settings",
      (settings, { ctx }) => {
        const exchange = settings.exchange?.bind(settings);
        return KEYPAD_LOCKS.includes(ctx.deviceType) && exchange ? () => listPasscodes(exchange) : undefined;
      },
      "List the keypad passcodes the lock holds: user, password id and schedule, without the digits.",
    ),
    answers: true,
  },

  /**
   * Change a keypad code on a Smart Lock C33, C30 or C220 or a FamiLock S3 by the password id `addPasscode` answers,
   * keeping its user, password id and schedule.
   */
  changePasscode: provided(
    "ff09Settings",
    (settings, { ctx }) => {
      const exchange = settings.exchange?.bind(settings);
      return KEYPAD_LOCKS.includes(ctx.deviceType) && exchange
        ? (passwordId: string, passcode: string) => changePasscode(exchange, passwordId, passcode)
        : undefined;
    },
    "Change a keypad passcode by its password id, keeping its schedule.",
  ),

  /**
   * Delete a keypad user and every code under it from a Smart Lock C33, C30 or C220 or a FamiLock S3 and the cloud;
   * refuses the account's own.
   */
  deleteUser: provided(
    "deviceUsers",
    (users, { ctx, ff09Settings }) => {
      const exchange = ff09Settings?.exchange?.bind(ff09Settings);
      const own = ctx.shortUserId;
      return KEYPAD_LOCKS.includes(ctx.deviceType) && exchange && own
        ? (shortUserId: string) => deleteUser(users, exchange, own, shortUserId)
        : undefined;
    },
    "Delete a keypad user and every code stored under it.",
  ),

  /** Read the current device-reported state; undefined means no settled locked/unlocked state. */
  refreshStatus: {
    ...provided(
      "media",
      (media, { ctx }) => {
        const query = media.p2pQuery?.bind(media);
        const timezone = ctx.timezone;
        return isVideoSmartLock(ctx) && timezone && query ? () => refreshStatus(query, timezone) : undefined;
      },
      "Read the current lock state from the device.",
    ),
    answers: true,
  },

  /**
   * Read the device's current auto-lock settings via a live `GET_SETTINGS` round-trip — the SAME read
   * `setAutoLock` does internally, exposed standalone with no write attached. Works over BOTH transports; on the
   * T8530 it is its 1959 settings read ({@link videoLockSnapshot}).
   * A genuine request/reply query, not a passive property, so it always talks to the device.
   *
   * `answers` for that reason: the returned snapshot IS the point, so it is not a control to offer even
   * though it takes no arguments — offering it as one would run a round-trip and discard the answer.
   */
  getAutoLockState: {
    ...provided(
      "ff09Settings",
      (f, { ctx, media }) => {
        const query = media?.p2pQuery?.bind(media);
        if (isVideoSmartLock(ctx)) return query && (() => query(1959).then(videoLockSnapshot));
        return isSmartDrop(ctx) || isBluetoothLock(ctx)
          ? undefined
          : (): Promise<AutoLockSnapshot> => f.getAutoLockState();
      },
      "Read the current auto-lock settings via a live round-trip.",
    ),
    answers: true,
  },
} as const satisfies Members;

/**
 * The lock alarm pushes: the `LockPushEvent` block 513..522, from low power to a door state error. Each is
 * announced as a `lockAlarm` event rather than a `lockState` one, because none of them is a lock
 * transition. Only an id `LockPushEvent` names is listed, so an unnamed id stays on `lockState`.
 */
const LOCK_ALARMS = [
  LockPushEvent.LOW_POWER,
  LockPushEvent.VERY_LOW_POWER,
  LockPushEvent.MULTIPLE_ERRORS,
  LockPushEvent.LOCK_OFFLINE,
  LockPushEvent.MECHANICAL_ANOMALY,
  LockPushEvent.VIOLENT_DESTRUCTION,
  LockPushEvent.LOCK_MECHANICAL_ANOMALY,
  LockPushEvent.DOOR_OPEN_LEFT,
  LockPushEvent.DOOR_TAMPER,
  LockPushEvent.DOOR_STATE_ERROR,
] as const;

/** The `LockPushEvent` name a `lockAlarm` event carries as its `alarm`, e.g. `"LOCK_MECHANICAL_ANOMALY"`. */
export type LockAlarm = {
  [K in keyof typeof LockPushEvent]: (typeof LockPushEvent)[K] extends (typeof LOCK_ALARMS)[number] ? K : never;
}[keyof typeof LockPushEvent];

/**
 * The `locked` boolean a `lockState` push carries, derived from which `LockPushEvent` fired: the seven
 * `*_LOCK` actions (262..268) → `true`, the six `*_UNLOCK` actions (257..261 + 269) → `false`. The rest
 * of the 257..771 range — offline/online, OTA/status — is not a lock transition and contributes no
 * `locked` field, so state is read only from an event that actually carries one.
 */
function decodeLockTransition(signal: InboundSignal): Record<string, unknown> {
  if (signal.source !== "push" || signal.eventType === undefined) return {};
  const e = signal.eventType;
  if (e >= LockPushEvent.MANUAL_LOCK && e <= LockPushEvent.TEMPORARY_PW_LOCK) return { locked: true };
  const unlocked =
    (e >= LockPushEvent.MANUAL_UNLOCK && e <= LockPushEvent.APP_UNLOCK) || e === LockPushEvent.TEMPORARY_PW_UNLOCK;
  return unlocked ? { locked: false } : {};
}

/**
 * The lock status notify (`ff09` opcode 74) a lock sends after its state changes, on secure MQTT or over its own P2P
 * session, read as the app's `ESLCmNotify`: on status 0, tag 0xA1 is the battery and 0xA2 the raw lock state, written
 * as-is into 6000 as the app writes its param cache.
 */
function notifyReport(signal: InboundSignal): Record<string, unknown> | undefined {
  const frame = signal.source === "mqtt" || signal.source === "p2p-frame" ? signal.frame : undefined;
  if (frame?.cmd !== FF09_STATUS_NOTIFY || frame.status !== 0) return undefined;
  const tag = (t: number) => frame.fields.find((f) => f.tag === t)?.value[0]?.toString();
  return { slBattery: tag(0xa1), slState: tag(0xa2) };
}

/**
 * `lock` — smart lock. `locked` reports lock state via param 6000 (4=locked, 3=unlocked);
 * a device that reports no stable state param carries its transitions on the `lockState` event instead,
 * whose payload names the decoded `locked`. A lock or unlock push also lands as 6000, as the app writes the
 * lock status notify into its param cache; the command's ack carries no state.
 */
export const LOCK: CapabilityModule = {
  capability: "lock",
  description: "Smart-lock locked/unlocked state and battery.",
  members: LOCK_MEMBERS,
  properties: propertiesOf(LOCK_MEMBERS),
  decodeState(signal) {
    const pushed = decodeLockTransition(signal).locked;
    if (pushed !== undefined) return { params: { 6000: pushed ? "4" : "3" } };
    const report = nativeReport(signal) ?? notifyReport(signal);
    if (!report) return null;
    const params: Record<number, string> = {};
    if (nativeState(report.slState) !== undefined) params[6000] = String(report.slState);
    if (report.slBattery !== undefined) params[6001] = String(report.slBattery);
    return { params };
  },
  /**
   * The app offers a lock where the product's thing description lists `smart_lock_onoff_status`, video
   * locks and the SmartDrop lid included. Without a description, the lock codec or a reported 6000 is the
   * evidence. Never the device's name: that is what its owner typed.
   */
  detection: {
    detect: (record, codec) =>
      record.things
        ? "smart_lock_onoff_status" in record.things.properties
        : codec === "lock" || Object.hasOwn(record.params ?? {}, 6000),
  },
  /**
   * Inbound FCM lock events. The `LockPushEvent` range 257..771 is one `lockState`, whose payload carries
   * a decoded `locked` boolean for the (un)lock actions (see decodeLockTransition). Each id in
   * {@link LOCK_ALARMS} is an exact row instead, which takes precedence over the range: a `lockAlarm`
   * whose static `alarm` is the id's `LockPushEvent` name.
   */
  events: [
    { source: "push", match: [257, 771], emit: "lockState", derive: decodeLockTransition },
    ...LOCK_ALARMS.map((id) => ({
      source: "push" as const,
      match: id,
      emit: "lockAlarm",
      payload: { alarm: LockPushEvent[id] },
    })),
  ],
};
