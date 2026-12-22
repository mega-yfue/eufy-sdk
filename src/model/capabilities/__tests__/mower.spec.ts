import { describe, expect, it } from "vitest";
import type { CommandContext } from "../types.js";
import { MOWER, MOWER_DP, MOWER_MEMBERS, type MowerActions } from "../mower.js";
import { detectCapabilities, decodeState } from "../index.js";
import { namespaceForCodec, paramDef } from "../../param-namespace.js";
import { bundleEntry } from "../bundle.js";
import { bind } from "./bind.js";

function mowerCtx(paramIds: ReadonlySet<number>): CommandContext {
  return { channel: 0, codec: "mower", model: "T2880", paramIds, category: "eufy_home_tuya" };
}

/** A fixture reader answering each property name from a table, as the device's stored state would. */
function reader(values: Record<string, unknown>) {
  return (name: string) => (name in values ? { value: values[name] } : undefined);
}

describe("mower capability module", () => {
  it("is the mower codec's clean-line capability", () => {
    expect(MOWER.capability).toBe("mower");
    expect(MOWER.line).toBe("clean");
    expect(detectCapabilities({ model: "T2880", category: "eufy_home_tuya" }, "mower")).toContain("mower");
  });

  it("is attached to the E18 and C15, without the members only the E15's schema states", () => {
    const e15Only = ["mapSaveProgress", "workAngleEnabled", "workAngle", "network", "gpsAntiTheft"];
    const names = (model: string) => {
      const ctx = { ...mowerCtx(new Set<number>(Object.values(MOWER_DP))), model };
      return Object.keys(bind<MowerActions>("mower", ctx, { read: () => ({ value: 1 }) }).acts);
    };
    const all = Object.keys(MOWER_MEMBERS);
    expect(names("T2880")).toEqual(expect.arrayContaining(all));
    for (const model of ["T2801", "T280B"]) {
      expect(detectCapabilities({ model, category: "eufy_home_tuya" }, "mower"), model).toContain("mower");
      expect(names(model), model).toEqual(expect.arrayContaining(all.filter((n) => !e15Only.includes(n))));
      for (const n of e15Only) expect(names(model), `${model} ${n}`).not.toContain(n);
    }
  });

  it("reads the C15's identifiers from the data points its settings bundle names", () => {
    const ctx = { ...mowerCtx(new Set()), model: "T280B" };
    for (const [identifier, dp] of [
      ["ecl_mow_get_volume", MOWER_DP.VOLUME],
      ["ecl_mow_get_mow_height", MOWER_DP.MOW_HEIGHT],
      ["ecl_mow_get_sparse_lawn_optimization_enable", MOWER_DP.SPARSE_LAWN_OPTIMIZATION],
      ["ecl_mow_get_edge_cutting_distance", MOWER_DP.EDGE_DISTANCE],
    ] as const)
      expect(bundleEntry(identifier, ctx)?.read?.order, identifier).toBe(String(dp));
  });

  it("is not attached to a vacuum", () => {
    expect(detectCapabilities({ model: "T2351", category: "eufy_home" }, "vacuum")).not.toContain("mower");
  });

  it("publishes no setter: every property is read-only", () => {
    expect(MOWER.properties.length).toBeGreaterThan(0);
    for (const p of MOWER.properties) expect(p.writable, p.name).toBeFalsy();
  });
});

describe("mower — reads", () => {
  it("installs a getter only for a data point the mower reported", () => {
    const { acts } = bind<MowerActions>("mower", mowerCtx(new Set([MOWER_DP.BATTERY])), {
      read: reader({ battery: 87, cutHeight: 45 }),
    });
    expect(acts.battery).toBe(87);
    expect(acts.cutHeight).toBeUndefined();
  });

  it("reads the scalar data points by their schema meaning", () => {
    const ids = new Set<number>(Object.values(MOWER_DP));
    const { acts } = bind<MowerActions>("mower", mowerCtx(ids), {
      read: reader({
        battery: 64,
        cutHeight: 50,
        childLock: true,
        rainAutoReturn: false,
        bladeUsedTime: 1200,
        workAngle: -30,
        edgeDistance: -50,
      }),
    });
    expect(acts.battery).toBe(64);
    expect(acts.cutHeight).toBe(50);
    expect(acts.childLock).toBe(true);
    expect(acts.rainAutoReturn).toBe(false);
    expect(acts.bladeUsedTime).toBe(1200);
    expect(acts.workAngle).toBe(-30);
    expect(acts.edgeDistance).toBe(-50);
  });

  it("decodes the network link, and answers undefined outside the schema's range", () => {
    const ids = new Set<number>([MOWER_DP.NETWORK]);
    expect(bind<MowerActions>("mower", mowerCtx(ids), { read: reader({ network: "Cellular" }) }).acts.network).toBe(
      "Cellular",
    );
    expect(
      bind<MowerActions>("mower", mowerCtx(ids), { read: reader({ network: "4G" }) }).acts.network,
    ).toBeUndefined();
  });
});

describe("mower — inbound state", () => {
  it("keeps its own data points from a report and drops the rest", () => {
    const report = { 8: "100", 110: "45", 102: "Cg==", 5: "standby" };
    expect(
      MOWER.decodeState?.({ source: "mqtt", deviceSn: "T2880P0000000000", topic: "t", raw: {}, dpParams: report }),
    ).toEqual({
      params: { 8: "100", 110: "45" },
    });
  });

  it("is reached through the barrel's state decode for a mower", () => {
    const signal = {
      source: "mqtt" as const,
      deviceSn: "T2880P0000000000",
      topic: "t",
      raw: {},
      dpParams: { 126: "20000" },
    };
    expect(decodeState(signal, new Set(["mower" as const]))).toEqual([{ params: { 126: "20000" } }]);
  });

  it("ignores a report with none of its data points", () => {
    expect(
      MOWER.decodeState?.({
        source: "mqtt",
        deviceSn: "T2880P0000000000",
        topic: "t",
        raw: {},
        dpParams: { 102: "Cg==" },
      }),
    ).toBeNull();
  });
});

describe("mower — param namespace", () => {
  it("reads its own namespace, so a mower id is never named with a vacuum's meaning", () => {
    expect(namespaceForCodec("mower")).toBe("mower");
    expect(paramDef("mower", 110)?.name).toBe("cutHeight");
    expect(paramDef("clean", 110)?.name).not.toBe("cutHeight");
  });
});
