import { describe, expect, it } from "vitest";
import { parseEventRecords } from "../event-records.js";

/** Synthetic records in the shape the app's event list reads. */
const FAMILIARS = { familiars: [{ face_id: 7, nick_name: "Alex", img_path: "/x" }, { nick_name: " " }] };
const video = (extra: unknown) => ({
  event_infos: [{ event_id: "e1", event_type: "video", start_time: 1700000000000, video_data: { extra } }],
});

describe("parseEventRecords", () => {
  it.each([
    ["base64", Buffer.from(JSON.stringify(FAMILIARS)).toString("base64")],
    ["plain", JSON.stringify(FAMILIARS)],
  ])("reads the recognised faces out of a %s extra", (_, extra) => {
    expect(parseEventRecords(video(extra))).toEqual([
      { eventId: "e1", startTime: 1700000000000, faces: [{ faceId: 7, name: "Alex" }] },
    ]);
  });

  it("keeps a record that names nobody and reads alarm_data where there is no video", () => {
    expect(parseEventRecords(video("not json"))[0]!.faces).toEqual([]);
    const alarm = {
      event_infos: [{ event_id: "e2", start_time: 1, alarm_data: { extra: JSON.stringify(FAMILIARS) } }],
    };
    expect(parseEventRecords(alarm)[0]!.faces[0]!.name).toBe("Alex");
  });

  it("skips a record it cannot identify and any other shape", () => {
    expect(parseEventRecords({ event_infos: [null, { event_id: "e3" }, { start_time: 5 }] })).toEqual([]);
    expect(parseEventRecords(undefined)).toEqual([]);
  });
});
