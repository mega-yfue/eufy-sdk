import { describe, expect, it, vi } from "vitest";
import { DeviceType } from "../../model/device-types.js";
import { EufyMega } from "../eufy-mega.js";

/**
 * `readStationTable`, `readStationHistory`, `readStationImage` and `readStationStorage` resolve which
 * station, which transport and which account id, and hand the read to that transport, which owns assembling
 * the reply and is specced with it. These cover the facade's half: a station on an RTC route reads over its
 * data channel, a table on any other station over its P2P session, an image only on an RTC route, a storage
 * report on a T8030 or T8N00, a day of history only on a station whose description reads it with cmd 10011,
 * and all refuse a station they cannot name.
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
    rtc: { readTable: unknown; readImage: unknown; readStorageInfo: () => Promise<unknown> };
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
    { sn: "camera", model: "T8E00", stationSn: NVR, raw: { parent_sn: NVR, device_channel: 1 } },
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
  const rtcImage = vi.spyOn(internals.rtc as { readImage: () => Promise<Buffer> }, "readImage").mockResolvedValue(JPEG);
  const rtcStorage = vi.spyOn(internals.rtc, "readStorageInfo").mockResolvedValue(STORAGE);
  internals.p2p = {
    stationKeyOf: (sn: string) => (sn === CAMERA ? T9000 : sn === NVR_CAMERA ? NVR : sn),
    ensureStation: async () => undefined,
    getSessions: () => new Map(session ? [HUB, HB3].map((sn) => [sn, session]) : []),
  };
  return { eufy, readDatabase, readStorageInfo, readRecordDay, rtcTable, rtcImage, rtcStorage };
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
    expect(readRecordDay).toHaveBeenCalledExactlyOnceWith({ accountId: "ADMIN-0000", day: "20260410", signal });
  });

  it("refuses an RTC station, a station whose description does not name cmd 10011, and one with no session", async () => {
    const { eufy, readRecordDay, rtcTable } = harness();
    await expect(eufy.readStationHistory(T9000, "20260410")).rejects.toThrow(/is an RTC station/);
    await expect(eufy.readStationHistory(HUB, "20260410")).rejects.toThrow(/does not read its history with cmd 10011/);
    const { eufy: sessionless } = harness({ session: null });
    await expect(sessionless.readStationHistory(HB3, "20260410")).rejects.toThrow(/no P2P session/);
    expect(readRecordDay).not.toHaveBeenCalled();
    expect(rtcTable).not.toHaveBeenCalled();
  });
});

describe("readStationHistoryPage", () => {
  const row = { station_sn: NVR, device_sn: "camera", record_id: 9, start_time: "2026-04-10 12:00:00" };

  it("advances a full page only past valid, strictly older records of attached cameras", async () => {
    const { eufy, rtcTable } = harness();
    const older = { ...row, record_id: "7" };
    const rows = [
      { ...row, record_id: 10 },
      { payload: older },
      row,
      { ...row, station_sn: T9000, record_id: 2 },
      { ...row, device_sn: CAMERA, record_id: 3 },
      { ...row, record_id: "4.0" },
      { ...row, record_id: true },
      null,
    ];
    rtcTable.mockResolvedValueOnce(rows);
    expect(await eufy.readStationHistoryPage(NVR, { limit: rows.length, beforeId: 10 })).toEqual({
      rows: [older, row],
      limitReached: true,
      nextBeforeId: 7,
    });
    expect(rtcTable).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stationSn: NVR, adminUserId: "ADMIN-0000", attached: false }),
      "history_record_info",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      { limit: rows.length, beforeId: 10 },
    );
  });

  it("keeps day samples separate and never offers a cursor for a short, dated or stalled page", async () => {
    const { eufy, rtcTable } = harness();
    rtcTable
      .mockResolvedValueOnce([
        row,
        { ...row, start_time: "2026-04-11 00:00:00" },
        { ...row, start_time: "2026-04-10 25:00:00" },
      ])
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([row, { ...row, record_id: 10 }])
      .mockResolvedValueOnce([row, { ...row, record_id: 1 }]);
    expect(await eufy.readStationHistoryPage(NVR, { day: "20260410", limit: 3 })).toEqual({
      rows: [row],
      limitReached: true,
    });
    expect(await eufy.readStationHistoryPage(NVR, { limit: 2 })).toEqual({ rows: [row], limitReached: false });
    expect(await eufy.readStationHistoryPage(NVR, { limit: 2, beforeId: 9 })).toEqual({ rows: [], limitReached: true });
    expect((await eufy.readStationHistoryPage(NVR, { limit: 2 })).nextBeforeId).toBeUndefined();
    expect(rtcTable).toHaveBeenCalledTimes(4);
  });

  it("refuses unsupported or missing RTC routes without a whole-table or P2P read", async () => {
    const { eufy, rtcTable, readDatabase, readRecordDay } = harness({ noRtc: true });
    for (const sn of [NVR, T9000, HB3, CAMERA])
      await expect(eufy.readStationHistoryPage(sn, { limit: 50 })).rejects.toThrow(/T8N00/);
    const { eufy: signedOut } = harness({ signedOut: true });
    await expect(signedOut.readStationHistoryPage(NVR, { limit: 50 })).rejects.toThrow(/login/);
    expect(rtcTable).not.toHaveBeenCalled();
    expect(readDatabase).not.toHaveBeenCalled();
    expect(readRecordDay).not.toHaveBeenCalled();
  });

  it("rejects invalid limits, clocks and cursors without a read", async () => {
    const { eufy, rtcTable } = harness();
    for (const opts of [
      { limit: 0 },
      { limit: 801 },
      { limit: 1.5 },
      { limit: 50, timeoutMs: 0 },
      { limit: 50, beforeId: 1.5 },
      { limit: 50, beforeId: 0 },
      { limit: 50, beforeId: 1, day: "20261231" },
      { limit: 50, day: "2026-10-01" },
    ])
      await expect(eufy.readStationHistoryPage(NVR, opts)).rejects.toThrow(RangeError);
    expect(rtcTable).not.toHaveBeenCalled();
  });

  it("drops a result after cancellation or a new login", async () => {
    const { eufy, rtcTable } = harness();
    const control = new AbortController();
    rtcTable.mockImplementationOnce(async () => {
      control.abort(new Error("cancelled"));
      return [row];
    });
    await expect(eufy.readStationHistoryPage(NVR, { limit: 50, signal: control.signal })).rejects.toThrow("cancelled");
    rtcTable.mockImplementationOnce(async () => {
      (eufy as unknown as { realtimeEpoch: number }).realtimeEpoch++;
      return [row];
    });
    await expect(eufy.readStationHistoryPage(NVR, { limit: 50 })).rejects.toThrow("login changed");
  });

  it("bounds discovery and abandons the read before any send", async () => {
    const { eufy, rtcTable } = harness();
    const control = new AbortController();
    const lookup = vi
      .spyOn(eufy as unknown as { stationReadTarget: () => Promise<never> }, "stationReadTarget")
      .mockReturnValue(new Promise<never>(() => {}));
    control.abort(new Error("cancelled"));
    await expect(eufy.readStationHistoryPage(NVR, { limit: 50, signal: control.signal })).rejects.toThrow("cancelled");
    expect(lookup).not.toHaveBeenCalled();
    await expect(eufy.readStationHistoryPage(NVR, { limit: 50, timeoutMs: 15 })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(rtcTable).not.toHaveBeenCalled();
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
