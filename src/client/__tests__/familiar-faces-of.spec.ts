import { afterEach, describe, expect, it, vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";
import { parseThingsList, type ThingDescription } from "../../model/capabilities/thing-description.js";

afterEach(() => vi.restoreAllMocks());

const STATION = "T8N00P0000000001";
const CAMERA = "T8E00P0000000001";

/** A station description listing `is_support_familiar_face` with `value`, or not listing it. */
function described(value?: string): ThingDescription {
  return parseThingsList({
    things_list: [
      {
        profile: { product_code: "T8N00" },
        properties:
          value === undefined
            ? []
            : [{ identifier: "is_support_familiar_face", data_type: { type: "bool", specs: { defaultValue: value } } }],
      },
    ],
  }).T8N00!;
}

/** A client listing a station and a camera attached to it; the station's description is `things`. */
function client(things: ThingDescription | undefined) {
  const eufy = new EufyMega({ email: "t@example.com", password: "x", autoRealtime: false });
  const internal = eufy as any;
  vi.spyOn(internal.registry, "list").mockReturnValue([
    { sn: STATION, model: "T8N00", category: "eufy_security", params: {}, raw: {} },
    { sn: CAMERA, model: "T8E00", category: "eufy_security", stationSn: STATION, params: {}, raw: {} },
  ]);
  vi.spyOn(internal.registry, "thingsOf").mockImplementation((sn) => (sn === STATION ? things : undefined));
  return eufy;
}

describe("familiarFacesOf", () => {
  it("answers from the station's description, for the station and a camera attached to it", () => {
    for (const value of ["1", "true"]) {
      const eufy = client(described(value));
      expect(eufy.familiarFacesOf(CAMERA)).toBe(true);
      expect(eufy.familiarFacesOf(STATION)).toBe(true);
    }
  });

  it("answers false where the description reads false or does not list it", () => {
    expect(client(described("0")).familiarFacesOf(CAMERA)).toBe(false);
    expect(client(described()).familiarFacesOf(CAMERA)).toBe(false);
  });

  it("answers undefined for an unlisted serial or a station whose description is not fetched", () => {
    expect(client(described("1")).familiarFacesOf("T0000P0000000000")).toBeUndefined();
    expect(client(undefined).familiarFacesOf(CAMERA)).toBeUndefined();
  });
});
