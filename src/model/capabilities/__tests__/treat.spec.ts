import { detectCapabilities } from "../index.js";
import type { CommandContext } from "../types.js";
import { TREAT, type TreatActions } from "../treat.js";
import { bind } from "./bind.js";

function treatCtx(model = "T7200", paramIds: ReadonlySet<number> = new Set([8103]), deviceType = 72): CommandContext {
  return { channel: 2, codec: "camera", deviceType, model, paramIds };
}

describe("treat capability module", () => {
  it("declares the capability and its schema", () => {
    expect(TREAT.capability).toBe("treat");
    expect(TREAT.properties.map((p) => [p.name, p.paramType])).toEqual([["lastTossAt", 8103]]);
  });

  it("is detected from the last-toss param, or from the dog-camera device type", () => {
    expect(detectCapabilities({ params: { 8103: "1763000000" } }, "camera")).toContain("treat");
    expect(detectCapabilities({ deviceType: 72, params: {} }, "camera")).toContain("treat");
  });

  it("is not detected on an ordinary camera", () => {
    expect(detectCapabilities({ deviceType: 31, params: { 1101: "80" } }, "camera")).not.toContain("treat");
  });
});

describe("treat — last toss", () => {
  it("reads the last-toss time as a number of seconds", () => {
    const { acts } = bind<TreatActions>("treat", treatCtx(), {
      read: (name) => (name === "lastTossAt" ? { value: 1763000000 } : undefined),
    });
    expect(acts.lastTossAt).toBe(1763000000);
  });

  it("has no getter on a device that has not reported the param", () => {
    const { acts } = bind<TreatActions>("treat", treatCtx("T7200", new Set()));
    expect("lastTossAt" in (acts as object)).toBe(false);
  });
});
