import { describe, expect, it } from "vitest";
import type { CommandContext } from "../types.js";
import { MOWER, MOWER_DP, type MowerActions } from "../mower.js";
import { detectCapabilities, decodeState } from "../index.js";
import { namespaceForCodec, paramDef } from "../../param-namespace.js";
import { bind } from "./bind.js";

function mowerCtx(paramIds: ReadonlySet<number>): CommandContext {
  return { channel: 0, codec: "mower", paramIds, category: "eufy_home_tuya" };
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

  it("is attached to the E18 and C15 as well", () => {
    for (const model of ["T2801", "T280B"])
      expect(detectCapabilities({ model, category: "eufy_home_tuya" }, "mower"), model).toContain("mower");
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

  it("installs nothing for DPs 130, 131 and 140, which no mower bundle reads", () => {
    const { acts } = bind<MowerActions>("mower", mowerCtx(new Set([130, 131, 140])), {
      read: reader({ workAngleEnabled: true, workAngle: -30, gpsAntiTheft: true }),
    });
    expect(Object.keys(acts)).toEqual([]);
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
        edgeDistance: -50,
      }),
    });
    expect(acts.battery).toBe(64);
    expect(acts.cutHeight).toBe(50);
    expect(acts.childLock).toBe(true);
    expect(acts.rainAutoReturn).toBe(false);
    expect(acts.bladeUsedTime).toBe(1200);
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

describe("mower — verbs", () => {
  /** The bytes of a sent control command past its random `seq` (field 1, a two-byte varint). */
  const body = (value: string) => {
    const bytes = Buffer.from(value, "base64");
    expect(bytes[0]).toBe(0x08);
    return bytes.subarray(3).toString("hex");
  };

  it("sends each control command as the settings bundle encodes it, on every mower", async () => {
    for (const model of ["T280B", "T2801", "T2880", "T2880B"]) {
      const { acts, sent } = bind<MowerActions>("mower", { ...mowerCtx(new Set()), model });
      await acts.startMowing!();
      await acts.pauseMowing!();
      await acts.resumeMowing!();
      await acts.returnToDock!();
      const wire = sent.map((c) => c as unknown as { kind: string; dp: number; value: string });
      expect(
        wire.map((c) => [c.kind, c.dp, body(c.value)]),
        model,
      ).toEqual([
        ["aiot-dp", 103, "10012a020801"],
        ["aiot-dp", 105, ""],
        ["aiot-dp", 106, ""],
        ["aiot-dp", 103, ""],
      ]);
    }
  });

  it("are absent on a product whose bundle has no such write", () => {
    const { acts } = bind<MowerActions>("mower", { ...mowerCtx(new Set()), model: "T0000" });
    expect(acts.startMowing).toBeUndefined();
    expect(acts.returnToDock).toBeUndefined();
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
