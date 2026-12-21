import { expect, it } from "vitest";
import { cameraPowerTier, type ThingDescription } from "../index.js";

it("publishes the camera power tier at the package entry point", () => {
  const things = { properties: {} } as ThingDescription;
  expect(cameraPowerTier({ codec: "camera", things, capabilities: new Set(["camera", "battery"]) })).toBe("wired");
});
