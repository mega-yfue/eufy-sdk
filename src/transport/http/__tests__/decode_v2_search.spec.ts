import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * The reconstruction's COST, which the output specs cannot see.
 *
 * Those specs check that the right picture comes out, and would still pass if it were reached by
 * decoding the frame and re-encoding the result. A decode allocates for the whole frame — measured,
 * 43 MB of resident memory for one 1176×880 thumbnail, which glibc does not hand back — and an embedded
 * host that allows an app tens of megabytes over its idle footprint kills it on the detection push
 * that carries one.
 *
 * Both halves of that bill are properties of this module, so both are pinned here:
 *   - the geometry search and the contrast measurement decode NO frame — they read the entropy scan
 *     (`jpeg-scan.ts`) one MCU at a time;
 *   - the answer is the camera's own scan under a rewritten header, so nothing is ever re-encoded.
 *
 * Counting `jpeg-js` calls rather than timing or sampling RSS: the property is "this module decodes no
 * frame and encodes none", which is exact, where a stopwatch or an allocator on a shared CI host is not.
 */
vi.mock("jpeg-js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("jpeg-js")>();
  return { ...actual, decode: vi.fn(actual.decode), encode: vi.fn(actual.encode) };
});

const { decode, encode } = await import("jpeg-js");
const { decodeImageV2 } = await import("../decodeImageV2.js");

/** Every fixture is FULLY SYNTHETIC (no captured device data / real serials). */
const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const readFixture = (name: string) => Buffer.from(readFileSync(join(FIXTURE_DIR, name), "utf-8"), "base64");

describe("v2 reconstruction cost", () => {
  beforeEach(() => {
    vi.mocked(decode).mockClear();
    vi.mocked(encode).mockClear();
  });

  it.each([
    "v2_thumbnail_176x144.b64",
    "v2_thumbnail_264x200.b64",
    "v2_thumbnail_320x240_420.b64",
    "v2_thumbnail_176x144_q30.b64",
  ])("decodes no frame and encodes none (%s)", (fixture) => {
    expect(decodeImageV2(readFixture(fixture))).not.toBeNull();

    expect(vi.mocked(decode)).not.toHaveBeenCalled();
    expect(vi.mocked(encode)).not.toHaveBeenCalled();
  });

  it("recovers a 1176×880 frame's quality without decoding it", () => {
    const width = 1176;
    const height = 880;
    const data = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4;
        data[at] = Math.round((x * 255) / (width - 1));
        data[at + 1] = Math.round((y * 255) / (height - 1));
        data[at + 2] = Math.round(((x + y) * 255) / (width + height - 2));
      }
    }
    const jpeg = Buffer.from(encode({ width, height, data }, 30).data);
    const scan = jpeg.subarray(jpeg.indexOf(Buffer.from([0xff, 0xda, 0x00, 0x0c])));
    const blob = Buffer.concat([
      Buffer.from("v2_eufysecurity:"),
      Buffer.from([0xff, 0xdd, 0x00, 0x04, 0x00, 0x00]),
      scan,
    ]);
    vi.mocked(decode).mockClear();

    const out = decodeImageV2(blob)!;
    const sof = out.indexOf(Buffer.from([0xff, 0xc0]));
    expect({ height: out.readUInt16BE(sof + 5), width: out.readUInt16BE(sof + 7) }).toEqual({ width, height });
    // Annex-K luma DC (16) scaled to the encoder's quality 30 is 27; the reference tables carry 5.
    expect(Math.abs(out[out.indexOf(Buffer.from([0xff, 0xdb])) + 5]! - 27)).toBeLessThanOrEqual(2);
    expect(vi.mocked(decode)).not.toHaveBeenCalled();
  });

  it("decodes nothing at all when no geometry explains the scan", () => {
    const blob = readFixture("v2_thumbnail_176x144.b64");
    expect(decodeImageV2(blob.subarray(0, blob.length - 400))).toBeNull();
    expect(vi.mocked(decode)).not.toHaveBeenCalled();
  });
});
