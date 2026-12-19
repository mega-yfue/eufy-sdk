import { cameraPowerTier } from "../battery.js";
import { bind } from "./bind.js";
import { EufyMega } from "../../../client/eufy-mega.js";
import type { CameraActions } from "../camera.js";
import type { CommandContext } from "../types.js";
import type { Capability } from "../../types.js";
import type { MediaProvider } from "../../../core/contracts.js";
import type { EufyDevice } from "../../../core/types.js";

/**
 * A Video Doorbell E340 (T8214) is sold to run on battery or wired to a doorbell transformer, so its model
 * cannot say which. Each unit reports its supply on 6445: a wired unit `{"power_source":5}` (the app's "large
 * charge", with `charging` on), a battery-only one `{"power_source":1}`. Both report 6254 "-505" and 1293 "0".
 * A wired unit was given the battery budget, so its live stream was cut after the battery window and its
 * snapshots were never live.
 */
const BATTERY_CAPS = new Set<Capability>(["camera", "battery", "doorbell"]);
const CAMERA_CAPS = new Set<Capability>(["camera", "battery"]);
const WIRED = { 6254: "-505", 1293: "0", 6445: '{"power_source":5}', 1101: "90" };
const ON_BATTERY = { 6254: "-505", 1293: "0", 6445: '{"power_source":1}', 1101: "75" };
const reader = (params: Record<number, string>) => (param: number) => params[param];

describe("power tier from the supply a unit reports (6445)", () => {
  it("is wired when the doorbell reports 5, as the app's getIsBattery reads it", () => {
    expect(cameraPowerTier("T8214", BATTERY_CAPS, reader(WIRED))).toBe("wired");
    expect(cameraPowerTier("T8214", BATTERY_CAPS, reader({ 6445: '{"source":5}' })), "under source").toBe("wired");
  });

  it("keeps a doorbell on battery on any other supply, or reporting nothing readable", () => {
    expect(cameraPowerTier("T8214", BATTERY_CAPS, reader(ON_BATTERY))).toBe("battery");
    for (const supply of [2, 3, 4]) {
      const raw = `{"power_source":${supply}}`;
      expect(cameraPowerTier("T8214", BATTERY_CAPS, reader({ 6445: raw })), raw).toBe("battery");
    }
    expect(cameraPowerTier("T8214", BATTERY_CAPS, reader({ 6445: "" }))).toBe("battery");
    expect(cameraPowerTier("T8214", BATTERY_CAPS, reader({ 6445: "not json" }))).toBe("battery");
    expect(cameraPowerTier("T8214", BATTERY_CAPS, reader({}))).toBe("battery");
    expect(cameraPowerTier("T8214", BATTERY_CAPS)).toBe("battery");
  });

  it("puts any other camera on battery only when it reports 1", () => {
    expect(cameraPowerTier("T8162", CAMERA_CAPS, reader({ 6445: '{"power_source":1}' }))).toBe("battery");
    expect(cameraPowerTier("T8162", CAMERA_CAPS, reader({ 6445: "" })), "an empty param is 1").toBe("battery");
    for (const supply of [2, 3, 4, 5]) {
      const raw = `{"power_source":${supply}}`;
      expect(cameraPowerTier("T8162", CAMERA_CAPS, reader({ 6445: raw })), raw).toBe("wired");
    }
    expect(cameraPowerTier("T8162", CAMERA_CAPS, reader({}))).toBe("battery");
  });

  it("gives a wired unit's media egress the wired tier, and a battery unit's the battery tier", async () => {
    for (const [params, tier] of [
      [WIRED, "wired"],
      [ON_BATTERY, "battery"],
    ] as const) {
      const seen: string[] = [];
      const media: MediaProvider = {
        snapshotLive: async (opts) => {
          seen.push(opts?.powered ?? "missing");
          return { jpeg: Buffer.alloc(0), width: 1, height: 1 };
        },
        live: async (opts) => (seen.push(opts?.powered ?? "missing"), {}) as never,
        record: async () => Buffer.alloc(0),
      };
      const ctx: CommandContext = {
        channel: 0,
        codec: "camera",
        model: "T8214",
        paramIds: new Set(Object.keys(params).map(Number)),
        paramValue: reader(params),
        capabilities: BATTERY_CAPS,
      };
      const { acts } = bind<CameraActions>("camera", ctx, { media });
      await acts.snapshotLive!();
      await acts.live!();
      expect(seen).toEqual([tier, tier]);
    }
  });

  it("keeps a standalone wired unit's P2P session on the wired tier", () => {
    const eufy = new EufyMega({ email: "synthetic@example.com", password: "synthetic", autoRealtime: false });
    const sn = "T8214P0000000001";
    const device = {
      sn,
      stationSn: sn,
      model: "T8214",
      category: "eufy_security",
      deviceClass: "camera",
      params: WIRED,
      raw: {},
    } as unknown as EufyDevice;
    vi.spyOn((eufy as any).registry, "list").mockReturnValue([device]);
    expect((eufy as any).stationPower(sn)).toBe("wired");
  });
});
