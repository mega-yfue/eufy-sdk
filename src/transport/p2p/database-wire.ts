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
 * `COMBINATION_WITH_AI` is the AI event-history read that bundles the face roster.
 */
export const DB_QUERY = { FULL_TABLE: 10000, COMBINATION_WITH_AI: 10011, QUERY_LOCAL: 10017 } as const;

/** Rows asked per page of one day's `COMBINATION_WITH_AI` read. */
export const DB_DAY_PAGE_ROWS = 50;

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

/** Date bounds for the station's local calendar. Date-only ISO strings count days independently of host time zones. */
export function recordDayRange(day: string) {
  const dayStart = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
  const start = Date.parse(dayStart);
  const next = new Date(start + 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
  return { dayStart, start, next };
}

/** The common fields of a date-ranged recording page. */
export function recordDateQuery(count: number, startDate: string, endDate: string, startTime?: string) {
  return {
    count,
    start_date: startDate,
    end_date: endDate,
    start_time: startTime ?? "0",
    event_type: 0,
    ai_type: 0,
    storage_cloud: -1,
    trigger_type: 0,
    detection_type: 0,
    flag: 0,
  };
}
