import { EufyMega } from "../eufy-mega.js";

/**
 * A record whose `device_model` carries a variant (`T8113-Z`) names its product in `device_new_pn` (`T8113`),
 * which is what the app keys the product's bundle by.
 */
function client(device: Record<string, unknown>) {
  const eufy = new EufyMega({ email: "t@example.com", password: "x", autoRealtime: false }) as any;
  const station = { sn: "T8010P0000000001", model: "T8010", raw: { main_sw_version: "3.2.0.0" }, params: {} };
  eufy.registry.list = () => [device, station];
  return eufy;
}

describe("live view frames are looked up by the product code", () => {
  it("finds a T8113-Z's frames under its device_new_pn behind a HomeBase 2", () => {
    const eufy = client({ sn: "T8113N0000000001", model: "T8113-Z", raw: { device_new_pn: "T8113" }, params: {} });
    const frames = eufy.p2p.deps.liveFramesFor("T8113N0000000001", "T8010P0000000001");
    expect(frames?.start).toBeDefined();
    expect(frames?.stop).toBeDefined();
  });

  it("still uses device_model where the record has no device_new_pn", () => {
    const eufy = client({ sn: "T8113N0000000002", model: "T8113", raw: {}, params: {} });
    expect(eufy.p2p.deps.liveFramesFor("T8113N0000000002", "T8010P0000000001")?.start).toBeDefined();
  });
});
