import { describe, expect, it, vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";
import { LoginStatus } from "../../transport/http/mega-client.js";
import type { EufyDevice } from "../../core/types.js";

/** A station with P2P connection data, as a root device of the security line. Synthetic serial. */
const STATION = { sn: "T8030P0000000000", category: "eufy_security", p2pDid: "XXXXXXX-000000-XXXXX" } as EufyDevice;

function client() {
  const eufy = new EufyMega({ email: "t@example.com", password: "x", autoRealtime: false });
  const internals = eufy as unknown as {
    p2p: { getParams: (sn: string) => Promise<void> };
    getParamsOnRefresh: (devices: EufyDevice[]) => void;
    afterLogin: (result: unknown) => unknown;
  };
  const getParams = vi.fn(async () => {});
  internals.p2p.getParams = getParams;
  return { internals, getParams };
}

describe("the params read on a host device-list fetch", () => {
  it("is sent on the first fetch only, and again after the next login", () => {
    const { internals, getParams } = client();
    internals.getParamsOnRefresh([STATION]);
    internals.getParamsOnRefresh([STATION]);
    expect(getParams).toHaveBeenCalledTimes(1);

    internals.afterLogin({ status: LoginStatus.Ok, session: { userId: "u" } });
    internals.getParamsOnRefresh([STATION]);
    expect(getParams).toHaveBeenCalledTimes(2);
  });
});
