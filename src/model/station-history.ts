import type { StationHistoryQuery } from "../core/contracts.js";

/** A single page of a station's recording history. */
export interface StationHistoryPage {
  /** Recording rows for known cameras on this station, with the station's column names and values. */
  readonly rows: Record<string, unknown>[];
  /** The unfiltered response filled the request. A page can omit recordings even when no rows survive filtering. */
  readonly limitReached: boolean;
  /** Oldest usable id for a further page, absent on a dated, short, stalled or final page. */
  readonly nextBeforeId?: number;
}

/** A repeated boundary, an invalid id and a row from another station or day cannot move the cursor. */
export function parseStationHistoryPage(
  raw: unknown[],
  station: string,
  cameras: ReadonlySet<string>,
  { limit, beforeId, day }: StationHistoryQuery,
): StationHistoryPage {
  const rows: Record<string, unknown>[] = [];
  const limitReached = raw.length === limit;
  let oldest = Infinity;
  for (const item of raw) {
    const row = (item as { payload?: unknown } | null)?.payload ?? item;
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const { station_sn, device_sn, record_id, start_time } = record;
    if (station_sn !== station || typeof device_sn !== "string" || !cameras.has(device_sn)) continue;
    const id = typeof record_id === "string" && /^[1-9]\d*$/.test(record_id) ? Number(record_id) : record_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || id >= (beforeId ?? Infinity)) continue;
    if (
      day !== undefined &&
      (typeof start_time !== "string" ||
        !/^\d{4}-\d{2}-\d{2}[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(start_time) ||
        start_time.slice(0, 10).replaceAll("-", "") !== day)
    )
      continue;
    oldest = Math.min(oldest, id);
    rows.push(record);
  }
  return {
    rows,
    limitReached,
    ...(day === undefined && limitReached && oldest > 1 && oldest < Infinity && { nextBeforeId: oldest }),
  };
}
