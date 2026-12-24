import { describe, it, expect } from "vitest";
import { EufyMega } from "../eufy-mega.js";

/** Cameras behind one station stream at once unless the host sets `sessionPerCamera: false`. */
const perCamera = (extra: Record<string, unknown>) => {
  const eufy = new EufyMega({ email: "t@example.com", password: "x", autoRealtime: false, ...extra }) as any;
  return [eufy.p2p.deps.sessionPerCamera, eufy.rtc.deps.sessionPerCamera];
};

describe("sessionPerCamera", () => {
  it("is on by default on both P2P and RTC", () => {
    expect(perCamera({})).toEqual([true, true]);
  });

  it("is off when the host sets it false", () => {
    expect(perCamera({ sessionPerCamera: false })).toEqual([false, false]);
  });
});
