/**
 * A HomeBase 3's storage report, parsed from the payload of its `CMD_STORAGE_INFO_HB3` reply.
 *
 * @module model/station-storage
 */

/** A station's storage report. */
export interface StationStorage {
  /** The storage built into the station, absent when the report carries none. */
  readonly internal?: StationInternalStorage;
  /** The fitted drive, absent when the report carries none or one of size 0. */
  readonly drive?: StationDrive;
  /**
   * The state of the drive bay, absent when the report carries none. 0 no drive, 1 ready, 2 formatting,
   * 3 not partitioned, 4 not a eufy drive, 5 not formatted, 6 another user's drive, 7 bad, 8 waiting for the
   * network, 9 partitioned, 10 mounting.
   */
  readonly driveStatus?: number;
}

/** A station's drive, its sizes in MiB as the station reports them. */
export interface StationDrive {
  readonly sizeMiB: number;
  /** The share of the drive set aside for recordings. */
  readonly videoSizeMiB: number;
  readonly videoUsedMiB: number;
  readonly temperatureC: number;
  /** 0 normal, 1 warning, 2 critical, 3 bad. */
  readonly health: number;
  /** 1 an SSD, 2 a hard disk, 3 eMMC, 4 a USB drive. */
  readonly type: number;
  /** How many days of recordings it holds. */
  readonly recordedDays: number;
}

/** A station's internal storage, its sizes in MB as the station reports them. */
export interface StationInternalStorage {
  readonly sizeMB: number;
  /** The share of the internal storage set aside for recordings. */
  readonly videoSizeMB: number;
  readonly videoUsedMB: number;
  /** The same codes as {@link StationDrive.health}. */
  readonly health: number;
}

/** Parse the payload of a storage reply. Throws when it carries no storage body or a figure is not a number. */
export function parseStationStorage(payload: unknown): StationStorage {
  const body = (payload as { body?: unknown } | null)?.body;
  if (!isRecord(body)) throw new Error("station storage: the reply carries no storage body");
  const { emmc_info: emmc, hdd_info: hdd } = body;
  return {
    ...(isRecord(emmc) && {
      internal: {
        sizeMB: num(emmc, "disk_size"),
        videoSizeMB: num(emmc, "video_size"),
        videoUsedMB: num(emmc, "video_used"),
        health: num(emmc, "health"),
      },
    }),
    ...(isRecord(hdd) &&
      hdd.disk_size_1024 !== 0 && {
        drive: {
          sizeMiB: num(hdd, "disk_size_1024"),
          videoSizeMiB: num(hdd, "video_size"),
          videoUsedMiB: num(hdd, "video_used"),
          temperatureC: num(hdd, "cur_temperate"),
          health: num(hdd, "health"),
          type: num(hdd, "hdd_type"),
          recordedDays: num(body, "storage_days"),
        },
      }),
    ...(isRecord(hdd) && { driveStatus: num(hdd, "parted_status") }),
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
