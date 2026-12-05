/**
 * A HomeBase 3's storage report, parsed from the payload of its `CMD_STORAGE_INFO_HB3` reply.
 *
 * The transport fetches the raw payload and this owns the shape, so `transport/` never learns what the
 * report means.
 *
 * @module model/station-storage
 */

/** A station's storage report. */
export interface StationStorage {
  /** The fitted drive, absent when the report carries none. */
  readonly drive?: StationDrive;
}

/** A station's drive, in MiB as the station reports it. */
export interface StationDrive {
  readonly sizeMiB: number;
  /** The share of the drive set aside for recordings. */
  readonly videoSizeMiB: number;
  readonly videoUsedMiB: number;
}

/** Parse the payload of a storage reply. Throws when it carries no storage body or a drive figure is not a number. */
export function parseStationStorage(payload: unknown): StationStorage {
  const body = (payload as { body?: unknown } | null)?.body;
  if (!isRecord(body)) throw new Error("station storage: the reply carries no storage body");
  const hdd = body.hdd_info;
  if (!isRecord(hdd)) return {};
  return {
    drive: {
      sizeMiB: num(hdd, "disk_size_1024"),
      videoSizeMiB: num(hdd, "video_size"),
      videoUsedMiB: num(hdd, "video_used"),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(parent: Record<string, unknown>, key: string): number {
  const value = parent[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`station storage: ${key} is not a number`);
  return value;
}
