/**
 * Database wire — the ids and the whole-table query a station's storage, table and stored-image
 * reads are built from.
 *
 * On-station reads travel over P2P or the RTC data channel. Both transports build their reads
 * from the shared command ids in this module. The barrel does not
 * re-export it: these are wire ids, not part of the package surface.
 *
 * @module p2p/database-wire
 */

/** CMD_DATABASE_IMAGE (1308) — fetch one stored image by its on-station path. */
export const CMD_DATABASE_IMAGE = 1308;
/** CMD_DATABASE (1306) — query one on-station table; reply carries `{cmd:10000,count,data:[…]}`. */
export const CMD_DATABASE = 1306;
/** The inner `cmd` a `CMD_STORAGE_INFO_HB3` request carries. */
export const STORAGE_INFO_QUERY = 11001;
/**
 * Inner query cmds carried in a {@link CMD_DATABASE} payload. `FULL_TABLE` reads one table whole;
 * `COMBINATION_WITH_AI` is the AI event-history read that bundles the face roster, `QUERY_LOCAL` the event-history
 * read of every station whose product description does not name that one.
 */
export const DB_QUERY = { FULL_TABLE: 10000, COMBINATION_WITH_AI: 10011, QUERY_LOCAL: 10017 } as const;

/** Rows asked per page of one day's `COMBINATION_WITH_AI` read. */
export const DB_DAY_PAGE_ROWS = 50;

/** Rows asked per page of a `QUERY_LOCAL` read, as the app asks. */
const DB_LOCAL_PAGE_ROWS = 20;

/** How often a `QUERY_LOCAL` page is asked in all, where the product description states no number. */
const DB_LOCAL_TRIES = 2;

/** A station's own refusal of a database read, which asking again does not change. */
export class DatabaseRefusal extends Error {}

/** How long a station's database reply has to arrive whole, when the caller states no bound. */
export const DB_TABLE_TIMEOUT_MS = 15_000;

/**
 * The query params the vendor app sends with a whole-table `CMD_DATABASE` read (inner `cmd 10000`).
 * `count` bounds the row count.
 */
export function fullTableQuery(count = 2000): Record<string, unknown> {
  return {
    count,
    start_date: "",
    end_date: "",
    start_id: 0,
    end_id: 1,
    flag: 0,
    need_ai: 1,
    res_unzip: 1,
    update_time: "0",
    start_time: "0",
    alarm_id: "",
  };
}

/**
 * The query params of a `QUERY_LOCAL` page: `startTime` is `"0"` for the newest page, else a `yyyyMMddHHmmss`
 * cursor older rows are read from.
 */
export function localPageQuery(opts: {
  startDate: string;
  endDate: string;
  startTime?: string;
  count?: number;
}): Record<string, unknown> {
  return {
    count: opts.count ?? DB_LOCAL_PAGE_ROWS,
    start_date: opts.startDate,
    end_date: opts.endDate,
    start_time: opts.startTime ?? "0",
    event_type: 0,
    ai_type: 0,
    storage_cloud: -1,
    trigger_type: 0,
    detection_type: 0,
    flag: 0,
  };
}

/** The inner cmd a station's day of history is read with, see {@link readRecordDay}. */
export type RecordDayCmd = typeof DB_QUERY.COMBINATION_WITH_AI | typeof DB_QUERY.QUERY_LOCAL;

/**
 * Read one station-local day, newest first. `COMBINATION_WITH_AI` pages by record id, `QUERY_LOCAL` by the oldest
 * row's `start_time`; either way a page's oldest row can come again on the next and is answered once.
 * Only the recording group contributes rows or advances the cursor.
 *
 * A `COMBINATION_WITH_AI` page shorter than asked ends the day. A `QUERY_LOCAL` day ends on a page with no new row,
 * however short the pages before it were, and a page of it that gets no reply is asked up to `tries` times in all, as
 * the app does.
 */
export async function readRecordDay(
  day: string,
  readPage: (table: string, innerCmd: number, query: Record<string, unknown>) => Promise<unknown[]>,
  cmd: RecordDayCmd = DB_QUERY.COMBINATION_WITH_AI,
  tries = DB_LOCAL_TRIES,
): Promise<unknown[]> {
  const local = cmd === DB_QUERY.QUERY_LOCAL;
  const pageRows = local ? DB_LOCAL_PAGE_ROWS : DB_DAY_PAGE_ROWS;
  const dayStart = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
  const next = new Date(Date.parse(dayStart) + 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
  const rows: unknown[] = [];
  const seen = new Set<number>();
  let cursor = 0;
  for (;;) {
    const query = local
      ? localPageQuery({ startDate: day, endDate: next, startTime: String(cursor) })
      : { ...fullTableQuery(pageRows), start_date: day, end_date: next, start_id: cursor };
    const ask = (left: number): Promise<unknown[]> =>
      readPage("history_record_info", cmd, query).catch((e: unknown) => {
        if (left <= 1 || e instanceof DatabaseRefusal) throw e;
        return ask(left - 1);
      });
    const groups = (await ask(local ? tries : 1)) as {
      table_name?: string;
      payload?: { record_id?: unknown; start_time?: unknown }[];
    }[];
    const got = groups.flatMap((group) =>
      group?.table_name === "history_record_info" && Array.isArray(group.payload) ? group.payload : [],
    );
    let oldest = Infinity;
    let reachedDayBefore = false;
    const had = rows.length;
    for (const row of got) {
      const id = Number(row.record_id);
      const at = local ? Number(String(row.start_time ?? "").replace(/\D/g, "")) : id;
      if (at > 0) oldest = Math.min(oldest, at);
      if (typeof row.start_time === "string" && row.start_time && row.start_time < dayStart) reachedDayBefore = true;
      if (id > 0 && seen.has(id)) continue;
      seen.add(id);
      rows.push(row);
    }
    const ended = local ? rows.length === had : got.length < pageRows;
    if (ended || reachedDayBefore) return rows;
    if (oldest === Infinity || (cursor && oldest >= cursor))
      throw new Error(
        `readRecordDay: history_record_info page from ${local ? "time" : "record"} ${cursor} did not move back`,
      );
    cursor = oldest;
  }
}
