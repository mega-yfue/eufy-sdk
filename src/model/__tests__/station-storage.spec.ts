import { describe, it, expect } from "vitest";
import { parseStationStorage } from "../station-storage.js";

/**
 * Fixtures are shaped as a HomeBase 3 sends its storage report: the payload of the `cmd 1307` reply, with
 * the drive under `body.hdd_info`. The figures are synthetic.
 */
const HDD = {
  disk_path: "/dev/sda",
  disk_size: 2097152,
  disk_size_1024: 1907729,
  video_size: 1800000,
  video_used: 1400000,
};

function payload(body: Record<string, unknown>): unknown {
  return { cmd: 11001, version: 0, mIntRet: 0, body };
}

describe("parseStationStorage", () => {
  it("reads the drive's size and its recording area in MiB", () => {
    expect(parseStationStorage(payload({ hdd_info: HDD }))).toEqual({
      drive: { sizeMiB: 1907729, videoSizeMiB: 1800000, videoUsedMiB: 1400000 },
    });
  });

  it("answers no drive when the report carries no hdd_info", () => {
    expect(parseStationStorage(payload({}))).toEqual({});
  });

  it("answers no drive when hdd_info reports a size of 0, as a HomeBase 3 with no drive fitted does", () => {
    const empty = { disk_size: 0, disk_size_1024: 0, video_size: 0, video_used: 0, hdd_type: 0, parted_status: 0 };
    expect(parseStationStorage(payload({ hdd_info: empty }))).toEqual({});
  });

  it("throws on a payload with no storage body or a drive figure that is not a number", () => {
    expect(() => parseStationStorage({})).toThrow(/storage/);
    expect(() => parseStationStorage(payload({ hdd_info: { ...HDD, video_used: "x" } }))).toThrow(/video_used/);
  });
});
