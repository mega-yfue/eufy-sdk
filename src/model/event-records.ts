/**
 * Event records: the parsed result of an `app/events/list` call, the list the vendor app's event page shows.
 *
 * The cloud keeps one record per detection a camera recorded, wherever the recording itself is stored. A
 * device that recognises faces on its own states whom it recognised in the record's `extra`, a JSON object
 * sent base64-encoded, under `familiars`.
 *
 * @module model/event-records
 */

/** One enrolled face an event record names. */
export interface EventRecordFace {
  /** The device's own id for the face; absent when the record states none. */
  readonly faceId?: number;
  /** The name the face is enrolled under. */
  readonly name: string;
}

/** One recorded event of a device. */
export interface EventRecord {
  /** The cloud's id for the event, stable across reads. */
  readonly eventId: string;
  /** When the recording started, in unix milliseconds. */
  readonly startTime: number;
  /** The enrolled faces the device recognised in it. Empty when it recognised nobody. */
  readonly faces: readonly EventRecordFace[];
}

/** A value as a plain object, or an empty one. */
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** A record's `extra`: a JSON object, plain or base64-encoded. Empty when it is neither. */
function parseExtra(extra: unknown): Record<string, unknown> {
  if (typeof extra !== "string" || !extra) return {};
  for (const text of [extra, Buffer.from(extra, "base64").toString("utf-8")]) {
    try {
      return record(JSON.parse(text));
    } catch {
      continue;
    }
  }
  return {};
}

/** The named entries of an `extra`'s `familiars` list, `{face_id, nick_name, img_path}` each. */
function facesOf(familiars: unknown): EventRecordFace[] {
  if (!Array.isArray(familiars)) return [];
  return familiars.map(record).flatMap(({ face_id, nick_name }) => {
    const name = typeof nick_name === "string" ? nick_name.trim() : "";
    return name ? [{ ...(typeof face_id === "number" && { faceId: face_id }), name }] : [];
  });
}

/**
 * Parse an `app/events/list` response's `data`, whose records sit under `event_infos`.
 *
 * `extra` is the one of `video_data`, or of `alarm_data` on a record that has no video. A record without an
 * `event_id` or a `start_time` is skipped. Answers an empty list on any other shape.
 */
export function parseEventRecords(raw: unknown): EventRecord[] {
  const list = record(raw).event_infos;
  if (!Array.isArray(list)) return [];
  return list.map(record).flatMap((info) => {
    const startTime = Number(info.start_time);
    if (typeof info.event_id !== "string" || !info.event_id || !startTime) return [];
    const extra = parseExtra(record(info.video_data ?? info.alarm_data).extra);
    return [{ eventId: info.event_id, startTime, faces: facesOf(extra.familiars) }];
  });
}
