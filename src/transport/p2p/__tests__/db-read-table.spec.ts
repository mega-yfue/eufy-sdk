import { describe, expect, it, vi } from "vitest";
import { P2PSession } from "../p2p-session.js";

/**
 * `readDatabase` assembles a `CMD_DATABASE` reply into its rows.
 *
 * The frames carry no index, no total and no terminator, and the last is padded past the document's
 * closing brace — so the accumulation is never valid JSON in its entirety, and the document's own
 * structure is the only completion signal in the stream. These pin that, and the two ways the scan
 * can answer a WRONG list rather than none: a stale tail from an earlier reply, and latin1 text.
 */
const STATION_SN = "T8000P0000000000";
const P2P_DID = "XXXXXXX-000000-XXXXX";

/**
 * A connected session whose socket write is stubbed, so a spec drives the reply without one.
 *
 * `queryDatabase` itself runs: it carries the in-flight guard, so stubbing it would stub out the
 * behaviour half these specs are about.
 */
function session(): P2PSession {
  const built = new P2PSession({ stationSn: STATION_SN, p2pDid: P2P_DID });
  const internals = built as unknown as { connectAddress: unknown; send: () => void };
  internals.connectAddress = { host: "127.0.0.1", port: 0 };
  internals.send = vi.fn();
  return built;
}

/** Feed decrypted frame text in, as `onData` would. */
function chunk(target: P2PSession, text: string): void {
  target.emit("dbChunk", { stationSn: STATION_SN, text });
}

const TABLE = JSON.stringify({
  cmd: 10000,
  count: 2,
  data: [
    { age: 0, name: "Alex", person_id: 1, relation: "1" },
    { age: 0, name: "stranger1", person_id: 2, relation: "0" },
  ],
});

describe("P2PSession.readDatabase", () => {
  it("answers the rows once the document closes", async () => {
    const s = session();
    const read = s.readDatabase("person_basic_info", { accountId: "ADMIN-0000" });
    const mid = Math.floor(TABLE.length / 2);
    chunk(s, TABLE.slice(0, mid));
    chunk(s, TABLE.slice(mid));
    expect((await read).map((r) => (r as { name: string }).name)).toEqual(["Alex", "stranger1"]);
  });

  it("reads past the trailing padding the last frame carries", async () => {
    const s = session();
    const read = s.readDatabase("person_basic_info");
    chunk(s, `${TABLE}\u0000\u0000padding`);
    expect(await read).toHaveLength(2);
  });

  /**
   * The blocker this scan exists for. A reply that timed out leaves a tail starting mid-row, which
   * closes into a perfectly valid object carrying no rows — answering it would report an empty table
   * for a full one, which is exactly the partial answer the completion rule is meant to prevent.
   */
  it("skips a stale tail from an earlier reply instead of answering it empty", async () => {
    const s = session();
    const read = s.readDatabase("person_basic_info");
    chunk(s, `{"person_id":9,"name":"Leftover","relation":"1"}]}${TABLE}`);
    expect((await read).map((r) => (r as { name: string }).name)).toEqual(["Alex", "stranger1"]);
  });

  it("answers a name outside ASCII in the encoding it was written in", async () => {
    // `dbChunk` carries latin1 — one byte per character — so a UTF-8 name arrives as its bytes and
    // reads `JosÃ©` until the whole document is decoded back.
    const s = session();
    const read = s.readDatabase("person_basic_info");
    const table = JSON.stringify({ data: [{ name: "José", person_id: 3 }] });
    chunk(s, Buffer.from(table, "utf8").toString("latin1"));
    expect((await read)[0]).toMatchObject({ name: "José" });
  });

  it("does not answer a truncated document", async () => {
    const s = session();
    const read = s.readDatabase("person_basic_info", { timeoutMs: 20 });
    chunk(s, TABLE.slice(0, TABLE.length - 8));
    await expect(read).rejects.toThrow(/no complete person_basic_info/);
  });

  it("refuses a second read while one is accumulating", async () => {
    // The frames tie no chunk to its request, so two in flight would share one buffer.
    const s = session();
    const first = s.readDatabase("person_basic_info", { timeoutMs: 30 });
    await expect(s.readDatabase("person_basic_info")).rejects.toThrow(/already reading/);
    await expect(first).rejects.toThrow(/no complete/);
  });

  /**
   * The guard is on `queryDatabase`, not on `readDatabase`, because any query answers `{data:[…]}`:
   * a `face_feature_info` reply landing in this buffer would be answered as the roster.
   */
  it("refuses any other query while a read is accumulating", async () => {
    const s = session();
    const read = s.readDatabase("person_basic_info", { timeoutMs: 30 });
    expect(() => s.requestFaceFeatures()).toThrow(/already reading/);
    expect(() => s.queryDatabase("history_record_info")).toThrow(/already reading/);
    await expect(read).rejects.toThrow(/no complete/);
  });

  it("lets a query through once the read has answered", async () => {
    const s = session();
    const read = s.readDatabase("person_basic_info");
    chunk(s, TABLE);
    await read;
    expect(() => s.requestFaceFeatures()).not.toThrow();
  });

  it("releases the read once it has answered", async () => {
    const s = session();
    const first = s.readDatabase("person_basic_info");
    chunk(s, TABLE);
    await first;
    const second = s.readDatabase("person_basic_info");
    chunk(s, TABLE);
    expect(await second).toHaveLength(2);
  });

  it("stops listening on every exit", async () => {
    const s = session();
    const read = s.readDatabase("person_basic_info");
    chunk(s, TABLE);
    await read;
    expect(s.listenerCount("dbChunk")).toBe(0);

    const timedOut = s.readDatabase("person_basic_info", { timeoutMs: 20 });
    await expect(timedOut).rejects.toThrow();
    expect(s.listenerCount("dbChunk")).toBe(0);
  });

  it("gives up when the caller aborts", async () => {
    const control = new AbortController();
    const s = session();
    const read = s.readDatabase("person_basic_info", { signal: control.signal });
    control.abort();
    await expect(read).rejects.toThrow(/aborted/);
  });

  it("queries a dated recording page with the station's record command", async () => {
    const s = session();
    const query = vi.spyOn(s, "queryDatabase");
    const read = s.queryRecordPage({
      accountId: "ADMIN-0000",
      startDate: "20260101",
      endDate: "20261004",
      startTime: "20260930100000",
      count: 700,
    });
    expect(query).toHaveBeenCalledWith("history_record_info", {
      accountId: "ADMIN-0000",
      innerCmd: 10017,
      query: {
        count: 700,
        start_date: "20260101",
        end_date: "20261004",
        start_time: "20260930100000",
        event_type: 0,
        ai_type: 0,
        storage_cloud: -1,
        trigger_type: 0,
        detection_type: 0,
        flag: 0,
      },
    });
    chunk(s, JSON.stringify({ data: [{ table_name: "history_record_info", payload: [{ record_id: 1 }] }] }));
    expect(await read).toEqual([{ table_name: "history_record_info", payload: [{ record_id: 1 }] }]);
  });

  it("rejects a station refusal even if the reply includes an empty data array", async () => {
    const s = session();
    const read = s.queryRecordPage({ startDate: "20260101", endDate: "20261004" });
    chunk(s, JSON.stringify({ mIntRet: -104, data: [] }));
    await expect(read).rejects.toThrow("history_record_info refused: -104");
  });

  it("answers an empty recording page whose data is the station's string-encoded array", async () => {
    const s = session();
    const read = s.queryRecordPage({ startDate: "20260101", endDate: "20260102" });
    chunk(s, JSON.stringify({ cmd: 10017, mIntRet: 0, data: "[]" }));
    expect(await read).toEqual([]);
    expect(s.listenerCount("dbChunk")).toBe(0);
  });

  /** A HomeBase 3 answers a query that matches no rows with an empty string for `data`. */
  it("answers no rows when the station's data is an empty string", async () => {
    const s = session();
    const read = s.readDatabase("history_record_info", { timeoutMs: 20 });
    chunk(s, JSON.stringify({ mIntRet: 0, data: "" }));
    expect(await read).toEqual([]);
    expect(s.listenerCount("dbChunk")).toBe(0);
  });
});

/** `count` rows of 2026-01-02, the newest `record_id` first. */
const dayRows = (newestId: number, count: number): { record_id: number; start_time: string }[] =>
  Array.from({ length: count }, (_, i) => ({ record_id: newestId - i, start_time: "2026-01-02 12:00:00" }));

/** A session answering each dated query with the rows `page` gives for its `start_id`. */
function dated(page: (startId: number) => unknown[]) {
  const s = session();
  const queries: Record<string, unknown>[] = [];
  vi.spyOn(s, "queryDatabase").mockImplementation((_table, opts = {}) => {
    queries.push({ innerCmd: opts.innerCmd, accountId: opts.accountId, ...opts.query });
    const data = [
      { table_name: "event_person_list", payload: [{ record_id: 1, person_id: 9 }] },
      { table_name: "history_record_info", payload: page(Number(opts.query?.start_id)) },
    ];
    queueMicrotask(() => chunk(s, JSON.stringify({ mIntRet: 0, data })));
  });
  return { s, queries };
}

describe("P2PSession.readRecordDay", () => {
  it("pages back from the oldest record id, answering the row a page repeats once", async () => {
    const all = dayRows(120, 120);
    const { s, queries } = dated((startId) => all.filter((r) => !startId || r.record_id <= startId).slice(0, 50));
    const day = await s.readRecordDay({ accountId: "ADMIN-0000", day: "20260102" });
    expect(day).toEqual(all);
    expect(queries.map((q) => q.start_id)).toEqual([0, 71, 22]);
    expect(queries[0]).toEqual({
      innerCmd: 10011,
      accountId: "ADMIN-0000",
      count: 50,
      start_date: "20260102",
      end_date: "20260103",
      start_id: 0,
      end_id: 1,
      flag: 0,
      need_ai: 1,
      res_unzip: 1,
      update_time: "0",
      start_time: "0",
      alarm_id: "",
    });
  });

  it("ranges the last day of a year to the first of the next, and answers an empty day", async () => {
    const { s, queries } = dated(() => []);
    expect(await s.readRecordDay({ day: "20261231" })).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ start_date: "20261231", end_date: "20270101" });
  });

  it("stops at a page that reaches the day before", async () => {
    const page = [...dayRows(100, 49), { record_id: 51, start_time: "2026-01-01 23:59:00" }];
    const { s, queries } = dated(() => page);
    expect(await s.readRecordDay({ day: "20260102" })).toEqual(page);
    expect(queries).toHaveLength(1);
  });

  it("rejects when a page does not move back", async () => {
    const { s, queries } = dated(() => dayRows(100, 50));
    await expect(s.readRecordDay({ day: "20260102" })).rejects.toThrow(/page from record 51 did not move back/);
    expect(queries).toHaveLength(2);
  });

  it("asks every page a long day takes, with no cap", async () => {
    const all = dayRows(5_000, 4_000);
    const { s, queries } = dated((startId) => all.filter((r) => !startId || r.record_id <= startId).slice(0, 50));
    expect(await s.readRecordDay({ day: "20260102" })).toHaveLength(4_000);
    expect(queries.length).toBeGreaterThan(60);
  });

  it("pages a 10017 day by time, its boundary row once, and asks a page that failed once more", async () => {
    const s = session();
    const rows = Array.from({ length: 21 }, (_, i) => ({
      record_id: 40 - i,
      start_time: `2026-01-02 10:00:${59 - i}`,
    }));
    const pages = [
      new Error("sent no complete history_record_info"),
      rows.slice(0, 20),
      rows.slice(19),
      rows.slice(20),
    ];
    const read = vi.spyOn(s, "readDatabase").mockImplementation(async () => {
      const page = pages.shift()!;
      if (page instanceof Error) throw page;
      return [{ table_name: "history_record_info", payload: page }];
    });
    expect(await s.readRecordDay({ accountId: "ADMIN-0000", day: "20260102", cmd: 10017 })).toEqual(rows);
    const query = { start_date: "20260102", end_date: "20260103", count: 20 };
    expect(read.mock.calls.map(([, opts]) => opts)).toMatchObject(
      ["0", "0", "20260102100040", "20260102100039"].map((start_time) => ({
        innerCmd: 10017,
        query: { ...query, start_time },
      })),
    );
  });

  it.each([
    ["the boundary row alone", 1],
    ["no row", 0],
  ])("reads a 10017 day on past pages shorter than asked, until one holds %s", async (_, repeated) => {
    const s = session();
    const rows = Array.from({ length: 7 }, (_, i) => ({ record_id: 40 - i, start_time: `2026-01-02 10:00:${59 - i}` }));
    const pages = [rows.slice(0, 3), rows.slice(3 - repeated, 6), rows.slice(6 - repeated), rows.slice(7 - repeated)];
    const read = vi
      .spyOn(s, "readDatabase")
      .mockImplementation(async () => [{ table_name: "history_record_info", payload: pages.shift()! }]);
    expect(await s.readRecordDay({ day: "20260102", cmd: 10017 })).toEqual(rows);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["twice by default", { cmd: 10017 } as const, 2],
    ["as often as it is told", { cmd: 10017, tries: 3 } as const, 3],
    ["once on 10011", { tries: 3 }, 1],
  ])("asks a page that gets no reply %s", async (_, opts, asked) => {
    const s = session();
    const read = vi.spyOn(s, "readDatabase").mockRejectedValue(new Error("no reply"));
    await expect(s.readRecordDay({ day: "20260102", ...opts })).rejects.toThrow("no reply");
    expect(read).toHaveBeenCalledTimes(asked);
  });

  it("does not ask a 10017 page again that the station refuses", async () => {
    const s = session();
    const asked = vi.spyOn(s, "readDatabase");
    const read = s.readRecordDay({ day: "20260102", cmd: 10017, tries: 3 });
    chunk(s, JSON.stringify({ mIntRet: -6006, data: [] }));
    await expect(read).rejects.toThrow("history_record_info refused: -6006");
    expect(asked).toHaveBeenCalledOnce();
  });

  it("rejects when the station refuses a page", async () => {
    const s = session();
    const read = s.readRecordDay({ day: "20260102" });
    chunk(s, JSON.stringify({ mIntRet: -6006, data: [] }));
    await expect(read).rejects.toThrow("history_record_info refused: -6006");
  });
});

/** Deliver a decoded `CMD_NOTIFY_PAYLOAD`-or-other frame, as `handleFrame` would. */
function frame(target: P2PSession, commandId: number, json: Record<string, unknown>): void {
  target.emit("data", { stationSn: STATION_SN, commandId, channel: 255, json });
}

const STORAGE = { cmd: 11001, version: 0, mIntRet: 0, body: { hdd_info: {} } };

describe("P2PSession.readStorageInfo", () => {
  it("asks on the station channel and answers the payload of the 1351 reply for 1307", async () => {
    const s = session();
    const send = vi.spyOn(s, "sendSetPayload");
    const listening = s.listenerCount("data");
    const read = s.readStorageInfo({ accountId: "ADMIN-0000" });
    frame(s, 1351, { cmd: 1194, payload: { other: true } });
    frame(s, 1350, { cmd: 1307, payload: { other: true } });
    frame(s, 1351, { cmd: 1307, payload: STORAGE });
    expect(await read).toEqual(STORAGE);
    expect(send).toHaveBeenCalledWith(1307, { version: 0, cmd: 11001 }, { accountId: "ADMIN-0000", channel: 255 });
    expect(s.listenerCount("data")).toBe(listening);
  });

  it("rejects a station refusal", async () => {
    const s = session();
    const read = s.readStorageInfo({ accountId: "ADMIN-0000" });
    frame(s, 1351, { cmd: 1307, payload: { ...STORAGE, mIntRet: -2 } });
    await expect(read).rejects.toThrow("refused: -2");
  });

  it("gives up when no report arrives in time", async () => {
    await expect(session().readStorageInfo({ accountId: "ADMIN-0000", timeoutMs: 20 })).rejects.toThrow(
      "sent no storage report",
    );
  });

  it("gives up when the caller aborts, and sends nothing when already aborted", async () => {
    const s = session();
    const abort = new AbortController();
    const read = s.readStorageInfo({ accountId: "ADMIN-0000", signal: abort.signal });
    abort.abort();
    await expect(read).rejects.toThrow("aborted");
    const send = vi.spyOn(s, "sendSetPayload");
    await expect(s.readStorageInfo({ accountId: "ADMIN-0000", signal: abort.signal })).rejects.toThrow("aborted");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects without listening when the session is not connected", async () => {
    const s = new P2PSession({ stationSn: STATION_SN, p2pDid: P2P_DID });
    const listening = s.listenerCount("data");
    await expect(s.readStorageInfo({ accountId: "ADMIN-0000" })).rejects.toThrow("not connected");
    expect(s.listenerCount("data")).toBe(listening);
  });
});
