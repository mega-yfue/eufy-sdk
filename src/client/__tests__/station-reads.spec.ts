import { describe, expect, it, vi } from "vitest";
import { DeviceType } from "../../model/device-types.js";
import { EufyMega } from "../eufy-mega.js";

/**
 * `readStationTable`, `readStationHistory`, `readStationImage` and `readStationStorage` resolve which
 * station, which transport and which account id, and hand the read to that transport, which owns assembling
 * the reply and is specced with it. These cover the facade's half: a station on an RTC route reads over its
 * data channel, a table on any other station over its P2P session, an image only on an RTC route, a storage
 * report on a T8030 or T8N00, a day of history with the cmd the station's description names, and all refuse a station they cannot name.
 */
const HUB = "T8010P0000000000";
const T9000 = "T9000P0000000001";
const CAMERA = "T8000P0000000002";
const HB3 = "T8030P0000000003";
const NVR = "T8N00P0000000000";
const NVR_CAMERA = "T8E00-test";
const HDD = {
  disk_size_1024: 953869,
  video_size: 899752,
  video_used: 800489,
  health: 0,
  hdd_type: 1,
  parted_status: 1,
};
const STORAGE = { mIntRet: 0, body: { hdd_info: HDD } };
const THUMB = "/zx/hdd_data0/Camera020000/event/202604/20260410/20260410153000_thumb.jpg";
const ROWS = [{ device_sn: CAMERA, record_id: 7, thumb_path: THUMB }];
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
/** The record inputs the native RTC route needs, synthetic. */
const RTC_INPUTS = { p2p_did: "SYNTH-000000-AAAAA", p2p_license: "SYNLIC", signaling_servers: ["https://192.0.2.7"] };

function harness(
  opts: { noRtc?: true; signedOut?: true; session?: null; member?: Record<string, unknown> | null } = {},
) {
  const eufy = new EufyMega({ email: "t@example.com", password: "x", autoRealtime: false, pollMs: 0 });
  const auth = opts.signedOut ? undefined : { userId: "MEMBER-0000", authToken: "t" };
  Object.defineProperty((eufy as unknown as { mega: object }).mega, "auth", { get: () => auth });
  const readDatabase = vi.fn().mockResolvedValue(ROWS);
  const readStorageInfo = vi.fn().mockResolvedValue(STORAGE);
  const readRecordDay = vi.fn().mockResolvedValue(ROWS);
  const session = opts.session === null ? null : { readDatabase, readStorageInfo, readRecordDay };
  const internals = eufy as unknown as {
    registry: {
      list: () => unknown[];
      thingsOf: (sn: string) => unknown;
      thingDefault: (sn: string, identifier: string) => string | undefined;
    };
    rtc: {
      readTable: unknown;
      readImage: unknown;
      readStorageInfo: () => Promise<unknown>;
      readRecordDay: () => Promise<unknown[]>;
    };
    p2p: {
      stationKeyOf: (sn: string) => string;
      ensureStation: (sn: string, signal?: AbortSignal) => Promise<void>;
      getSessions: () => Map<string, unknown>;
    };
  };
  // A station the signed-in member was shared: its database is queried as its owner.
  const member =
    opts.member === null
      ? {}
      : { member: opts.member ?? { admin_user_id: "ADMIN-0000", member_user_id: "MEMBER-0000", member_type: 1 } };
  vi.spyOn(internals.registry, "list").mockReturnValue([
    { sn: HUB, model: "T8010", raw: { device_type: DeviceType.STATION, ...member } },
    { sn: T9000, model: "T9000", raw: { device_type: DeviceType.STATION_9000, ...member, ...RTC_INPUTS } },
    { sn: CAMERA, model: "T8425", stationSn: T9000, raw: { parent_sn: T9000, device_channel: 2 } },
    { sn: NVR, model: "T8N00", raw: { device_type: DeviceType.NVR_S4_MAX, ...member, ...RTC_INPUTS } },
    { sn: NVR_CAMERA, model: "T8E00", stationSn: NVR, raw: { parent_sn: NVR, device_channel: 0 } },
    { sn: HB3, model: "T8030", raw: { device_type: DeviceType.HB3, ...member } },
  ]);
  vi.spyOn(internals.registry, "thingsOf").mockImplementation((sn) =>
    sn === T9000 || (sn === NVR && !opts.noRtc)
      ? { properties: { is_connect_webrtc: { defaultValue: "2" } } }
      : undefined,
  );
  // The product descriptions name inner cmd 10011 for the HomeBase 3 and the T9000, not for the HomeBase 2.
  vi.spyOn(internals.registry, "thingDefault").mockImplementation((sn, identifier) =>
    identifier === "query_event_list_cmd" && (sn === HB3 || sn === T9000) ? "10011" : undefined,
  );
  const rtcTable = vi
    .spyOn(internals.rtc as { readTable: () => Promise<unknown[]> }, "readTable")
    .mockResolvedValue(ROWS);
  const rtcDay = vi.spyOn(internals.rtc, "readRecordDay").mockResolvedValue(ROWS);
  const rtcImage = vi.spyOn(internals.rtc as { readImage: () => Promise<Buffer> }, "readImage").mockResolvedValue(JPEG);
  const rtcStorage = vi.spyOn(internals.rtc, "readStorageInfo").mockResolvedValue(STORAGE);
  internals.p2p = {
    stationKeyOf: (sn: string) => (sn === CAMERA ? T9000 : sn === NVR_CAMERA ? NVR : sn),
    ensureStation: async () => undefined,
    getSessions: () => new Map(session ? [HUB, HB3].map((sn) => [sn, session]) : []),
  };
  return { eufy, readDatabase, readStorageInfo, readRecordDay, rtcTable, rtcImage, rtcStorage, rtcDay };
}

describe("readStationTable", () => {
  it("reads a HomeBase's table over its P2P session, scoped to the station's admin id", async () => {
    const { eufy, readDatabase, rtcTable } = harness();
    const control = new AbortController();
    expect(await eufy.readStationTable(HUB, "history_record_info", { signal: control.signal })).toEqual(ROWS);
    expect(readDatabase).toHaveBeenCalledExactlyOnceWith("history_record_info", {
      accountId: "ADMIN-0000",
      signal: control.signal,
    });
    expect(rtcTable).not.toHaveBeenCalled();
  });

  /**
   * esiotkit's `p2pRequest` quotes the record's `FamilyMember.adminUserId` as is (`""` on a member stating none), with
   * no member rule, and the signed-in user only on a record without a member.
   */
  it.each([
    ["the stated admin, whoever the member is", { admin_user_id: "ADMIN-0000", member_user_id: "OTHER" }, "ADMIN-0000"],
    ['"" on a member stating none', { member_user_id: "OTHER" }, ""],
    ["the signed-in user on a record without a member", null, "MEMBER-0000"],
  ])("quotes %s", async (_, member, accountId) => {
    const { eufy, readDatabase } = harness({ member });
    await eufy.readStationTable(HUB, "history_record_info");
    expect(readDatabase).toHaveBeenCalledWith("history_record_info", { accountId });
  });

  it("reads a T9000's table over its control channel, by the station route a camera on it resolves to", async () => {
    const { eufy, readDatabase, rtcTable } = harness();
    expect(await eufy.readStationTable(CAMERA, "history_record_info", { timeoutMs: 500 })).toEqual(ROWS);
    expect(rtcTable).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stationSn: T9000, adminUserId: "ADMIN-0000", attached: false }),
      "history_record_info",
      { timeoutMs: 500 },
    );
    expect(readDatabase).not.toHaveBeenCalled();
  });

  it("refuses a station not in the device list, one without a member signed out, and one with no session", async () => {
    const { eufy: unknown, readDatabase, rtcTable } = harness();
    await expect(unknown.readStationTable("T8010P0000000009", "history_record_info")).rejects.toThrow(
      /not in the device list/,
    );
    const { eufy: unnamed } = harness({ signedOut: true, member: null });
    await expect(unnamed.readStationTable(T9000, "history_record_info")).rejects.toThrow(/login\(\) first/);
    await expect(unnamed.readStationTable(HUB, "history_record_info")).rejects.toThrow(/login\(\) first/);
    const { eufy: sessionless } = harness({ session: null });
    await expect(sessionless.readStationTable(HUB, "history_record_info")).rejects.toThrow(/no P2P session/);
    expect(readDatabase).not.toHaveBeenCalled();
    expect(rtcTable).not.toHaveBeenCalled();
  });
});

describe("readStationHistory", () => {
  it("reads a day over the P2P session of a station whose description names cmd 10011", async () => {
    const { eufy, readRecordDay } = harness();
    const { signal } = new AbortController();
    expect(await eufy.readStationHistory(HB3, "20260410", { signal })).toEqual(ROWS);
    expect(readRecordDay).toHaveBeenCalledExactlyOnceWith({
      accountId: "ADMIN-0000",
      day: "20260410",
      cmd: 10011,
      signal,
    });
  });

  it("reads the same day over RTC when the description names cmd 10011", async () => {
    const { eufy, rtcDay, readRecordDay } = harness();
    const signal = new AbortController().signal;
    expect(await eufy.readStationHistory(T9000, "20260410", { signal, timeoutMs: 500 })).toEqual(ROWS);
    expect(rtcDay).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stationSn: T9000 }),
      "20260410",
      { signal, timeoutMs: 500 },
      10011,
      undefined,
    );
    expect(readRecordDay).not.toHaveBeenCalled();
  });

  it("returns the same history rows over both transports, independent of current camera membership", async () => {
    const { eufy, readRecordDay, rtcDay } = harness();
    const rows = [...ROWS, { device_sn: "removed" }, { device_sn: CAMERA, station_sn: HUB }];
    readRecordDay.mockResolvedValueOnce(rows);
    rtcDay.mockResolvedValueOnce(rows);
    expect(await eufy.readStationHistory(HB3, "20260410")).toEqual(rows);
    expect(await eufy.readStationHistory(T9000, "20260410")).toEqual(rows);
  });

  it("reads a station whose description names no cmd with 10017, over either transport", async () => {
    const { eufy, readRecordDay, rtcDay } = harness();
    await eufy.readStationHistory(HUB, "20260410");
    expect(readRecordDay).toHaveBeenCalledExactlyOnceWith({ accountId: "ADMIN-0000", day: "20260410", cmd: 10017 });
    vi.spyOn(eufy as any, "rtcRouteFor").mockReturnValue({ stationSn: HUB });
    await eufy.readStationHistory(HUB, "20260410");
    expect(rtcDay).toHaveBeenCalledExactlyOnceWith({ stationSn: HUB }, "20260410", {}, 10017, undefined);
  });

  it("passes on how often the description says a page is asked, over either transport", async () => {
    const { eufy, readRecordDay, rtcDay } = harness();
    vi.spyOn((eufy as any).registry, "thingDefault").mockImplementation((_sn, identifier) =>
      identifier === "device_query_event_retry_time" ? "3" : undefined,
    );
    await eufy.readStationHistory(HUB, "20260410");
    expect(readRecordDay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cmd: 10017, tries: 3 }));
    vi.spyOn(eufy as any, "rtcRouteFor").mockReturnValue({ stationSn: HUB });
    await eufy.readStationHistory(HUB, "20260410");
    expect(rtcDay).toHaveBeenCalledExactlyOnceWith({ stationSn: HUB }, "20260410", {}, 10017, 3);
  });

  it.each(["T8030", "T8040", "T9000", "T8N00", "T8025", "T7000"])(
    "reads a %s with 10011 when its description names no cmd",
    async (model) => {
      const { eufy, readRecordDay } = harness();
      const sn = `${model}P0000000009`;
      const session = (eufy as any).p2p.getSessions().get(HUB);
      vi.spyOn((eufy as any).registry, "list").mockReturnValue([{ sn, model, raw: {} }]);
      vi.spyOn(eufy as any, "rtcRouteFor").mockReturnValue(undefined);
      (eufy as any).p2p.getSessions = () => new Map([[sn, session]]);
      await eufy.readStationHistory(sn, "20260410");
      expect(readRecordDay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cmd: 10011 }));
    },
  );

  it("refuses a station with no session", async () => {
    const { readRecordDay, rtcDay } = harness();
    const { eufy: sessionless } = harness({ session: null });
    await expect(sessionless.readStationHistory(HB3, "20260410")).rejects.toThrow(/no P2P session/);
    expect(readRecordDay).not.toHaveBeenCalled();
    expect(rtcDay).not.toHaveBeenCalled();
  });
});

describe("readStationImage", () => {
  it("fetches a T9000's stored image over its control channel", async () => {
    const { eufy, rtcImage } = harness();
    const control = new AbortController();
    expect((await eufy.readStationImage(T9000, THUMB, { signal: control.signal })).equals(JPEG)).toBe(true);
    expect(rtcImage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stationSn: T9000, adminUserId: "ADMIN-0000", attached: false }),
      THUMB,
      { signal: control.signal },
    );
  });

  it("refuses a station on no RTC route, one not in the device list, and one without a member signed out", async () => {
    const { eufy, rtcImage } = harness();
    await expect(eufy.readStationImage(HUB, THUMB)).rejects.toThrow(/is not an RTC station/);
    await expect(eufy.readStationImage("T8010P0000000009", THUMB)).rejects.toThrow(/not in the device list/);
    const { eufy: unnamed, rtcImage: unnamedImage } = harness({ signedOut: true, member: null });
    await expect(unnamed.readStationImage(T9000, THUMB)).rejects.toThrow(/login\(\) first/);
    expect(rtcImage).not.toHaveBeenCalled();
    expect(unnamedImage).not.toHaveBeenCalled();
  });
});

describe("readStationStorage", () => {
  it("reads a T8030's storage report over its P2P session, scoped to the station's admin id", async () => {
    const { eufy, readStorageInfo } = harness();
    expect(await eufy.readStationStorage(HB3, { timeoutMs: 500 })).toEqual({
      drive: {
        sizeMiB: 953869,
        videoSizeMiB: 899752,
        videoUsedMiB: 800489,
        health: 0,
        type: 1,
      },
      driveStatus: 1,
    });
    expect(readStorageInfo).toHaveBeenCalledExactlyOnceWith({ accountId: "ADMIN-0000", timeoutMs: 500 });
  });

  it.each([NVR, NVR_CAMERA])("reads the T8N00 storage for %s on the recorder route", async (sn) => {
    const { eufy, rtcStorage, readStorageInfo } = harness();
    const opts = { timeoutMs: 500, signal: new AbortController().signal };
    expect(await eufy.readStationStorage(sn, opts)).toMatchObject({
      drive: { sizeMiB: HDD.disk_size_1024, videoUsedMiB: HDD.video_used },
      driveStatus: 1,
    });
    expect(rtcStorage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stationSn: NVR, adminUserId: "ADMIN-0000", attached: false }),
      opts,
    );
    expect(readStorageInfo).not.toHaveBeenCalled();
  });

  it("refuses a T8N00 with no RTC route and other RTC station models", async () => {
    const { eufy, rtcStorage, readStorageInfo } = harness({ noRtc: true });
    await expect(eufy.readStationStorage(NVR)).rejects.toThrow("no RTC route");
    await expect(eufy.readStationStorage(NVR_CAMERA)).rejects.toThrow(`no RTC route for ${NVR}`);
    await expect(eufy.readStationStorage(T9000)).rejects.toThrow("is not a T8030 or T8N00");
    expect(rtcStorage).not.toHaveBeenCalled();
    expect(readStorageInfo).not.toHaveBeenCalled();
  });

  it("refuses an unsupported station and a HomeBase with no session", async () => {
    const { eufy, readStorageInfo } = harness();
    await expect(eufy.readStationStorage(HUB)).rejects.toThrow(/is not a T8030/);
    const { eufy: sessionless } = harness({ session: null });
    await expect(sessionless.readStationStorage(HB3)).rejects.toThrow(/no P2P session/);
    expect(readStorageInfo).not.toHaveBeenCalled();
  });
});
