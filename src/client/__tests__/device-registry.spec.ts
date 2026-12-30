import { DeviceRegistry } from "../device-registry.js";
import { EufyMega } from "../eufy-mega.js";
import { SessionExpiredError, type MegaHttpClient } from "../../transport/http/mega-client.js";

/**
 * A minimal fake `MegaHttpClient` — only the methods DeviceRegistry calls. `post` is routed by path so
 * one fake serves house-list + devs-list.
 */
type PostFn = (service: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<any>;
function fakeMega(opts: {
  post: PostFn;
  getDeviceRelationList?: () => Promise<any>;
  getThingsList?: (codes: readonly string[]) => Promise<any>;
}): MegaHttpClient {
  return {
    post: (service: string, path: string, body?: unknown, headers?: Record<string, string>) =>
      opts.post(service, path, body, headers),
    getDeviceRelationList: () => (opts.getDeviceRelationList ?? (async () => Promise.reject(new Error("not faked"))))(),
    getThingsList: (codes: readonly string[]) =>
      (opts.getThingsList ?? (async () => Promise.reject(new Error("not faked"))))(codes),
  } as unknown as MegaHttpClient;
}

/** A raw devs-list device record (the get_devs_list shape). */
function rawDevice(sn: string, extra: Record<string, unknown> = {}) {
  return {
    device_sn: sn,
    device_name: `name-${sn}`,
    device_model: "T8410",
    station_sn: sn,
    p2p_did: "DID-XYZ", // → realtime "p2p"
    category: "eufy_security",
    device_type: 30,
    params: [{ param_type: 1101, param_value: "88" }],
    ...extra,
  };
}

/** Hold one response until the competing request has completed. */
function pauseResponse() {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  return {
    started: entered.promise,
    release: resume.resolve,
    wait: () => {
      entered.resolve();
      return resume.promise;
    },
  };
}

describe("DeviceRegistry", () => {
  describe("getDevices — house-scoped merge/dedupe", () => {
    it("queries {} + every house_id, unions and dedupes by serial (last write wins)", async () => {
      const errors: unknown[] = [];
      const bodiesSeen: unknown[] = [];
      const headersSeen: unknown[] = [];
      const mega = fakeMega({
        post: async (_s, path, body, headers) => {
          if (path.endsWith("get_house_list")) return { house_infos: [{ house_id: "H1" }, { house_id: "H2" }] };
          bodiesSeen.push(body);
          headersSeen.push(headers);
          // {} → A,B ; H1 → B (dupe, newer params) ; H2 → C
          if (JSON.stringify(body) === "{}") return { devices: [rawDevice("A"), rawDevice("B")] };
          if ((body as any).house_id === "H1")
            return { devices: [rawDevice("B", { params: [{ param_type: 1101, param_value: "42" }] })] };
          return { devices: [rawDevice("C")] };
        },
      });
      const reg = new DeviceRegistry({ mega, onError: (e) => errors.push(e) });

      const devs = await reg.getDevices();

      expect(bodiesSeen).toEqual([{}, { house_id: "H1" }, { house_id: "H2" }]);
      expect(headersSeen).toEqual(Array(3).fill({ "x-accept-encoding": "gzip" }));
      expect(devs.map((d) => d.sn).sort()).toEqual(["A", "B", "C"]);
      const b = devs.find((d) => d.sn === "B");
      expect(b?.params?.[1101]).toBe("42"); // H1's later record won
      expect(errors).toEqual([]);
      expect(reg.list()).toBe(devs);
    });

    it("skips records without a device_sn and folds params into a keyed map", async () => {
      const mega = fakeMega({
        post: async (_s, path) => {
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          return { devices: [{ no_sn: true }, rawDevice("A")] };
        },
      });
      const reg = new DeviceRegistry({ mega, onError: () => {} });
      const devs = await reg.getDevices();
      expect(devs.map((d) => d.sn)).toEqual(["A"]);
      expect(devs[0].params).toEqual({ 1101: "88" });
    });
  });

  it("carries the record's member_type as memberType, 0 on a member stating none, absent without a member", async () => {
    const mega = fakeMega({
      post: async (_s, path, body) =>
        path.endsWith("get_house_list") || JSON.stringify(body) !== "{}"
          ? {}
          : {
              devices: [
                rawDevice("OWN", { member: { member_type: 2, admin_user_id: "u-0", member_user_id: "u-0" } }),
                rawDevice("GUEST", { member: { member_type: 0, admin_user_id: "u-1", member_user_id: "u-0" } }),
                rawDevice("UNSTATED", { member: { admin_user_id: "u-1", member_user_id: "u-0" } }),
                rawDevice("BARE"),
              ],
            },
    });
    const devs = await new DeviceRegistry({ mega, onError: () => {} }).getDevices();
    expect(Object.fromEntries(devs.map((d) => [d.sn, d.memberType]))).toEqual({
      OWN: 2,
      GUEST: 0,
      UNSTATED: 0,
      BARE: undefined,
    });
    expect(devs.find((d) => d.sn === "BARE")).not.toHaveProperty("memberType");
  });

  it("takes houseId from the record alone, absent where it is empty, as the app's shared devices", async () => {
    const mega = fakeMega({
      post: async (_s, path, body) =>
        path.endsWith("get_house_list")
          ? { house_infos: [{ house_id: "H1" }] }
          : (body as any).house_id === "H1"
            ? { devices: [rawDevice("IN", { house_id: "H1" }), rawDevice("SHARED", { house_id: "" })] }
            : {},
    });
    const devs = await new DeviceRegistry({ mega, onError: () => {} }).getDevices();
    expect(Object.fromEntries(devs.map((d) => [d.sn, d.houseId]))).toEqual({ IN: "H1", SHARED: undefined });
  });

  describe("getDevices — error resilience", () => {
    it("still queries {} when get_house_list throws, and surfaces the error via onError", async () => {
      const errors: unknown[] = [];
      const mega = fakeMega({
        post: async (_s, path) => {
          if (path.endsWith("get_house_list")) throw new Error("house boom");
          return { devices: [rawDevice("A")] };
        },
      });
      const reg = new DeviceRegistry({ mega, onError: (e) => errors.push(e) });
      const devs = await reg.getDevices();
      expect(devs.map((d) => d.sn)).toEqual(["A"]); // the {} body still ran
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe("house boom");
    });

    it("skips a throwing per-body devs-list call (not fatal) and reports it", async () => {
      const errors: unknown[] = [];
      const mega = fakeMega({
        post: async (_s, path, body) => {
          if (path.endsWith("get_house_list")) return { house_infos: [{ house_id: "H1" }] };
          if ((body as any).house_id === "H1") throw new Error("body boom");
          return { devices: [rawDevice("A")] };
        },
      });
      const reg = new DeviceRegistry({ mega, onError: (e) => errors.push(e) });
      const devs = await reg.getDevices();
      expect(devs.map((d) => d.sn)).toEqual(["A"]);
      expect((errors[0] as Error).message).toBe("body boom");
    });

    /**
     * A rejected session is not a subset of the account.
     *
     * Tolerating a failed query is right for an outage — a partial answer beats none, and the devices it did
     * not return are kept rather than dropped. It is wrong for a token the cloud has finished with: every
     * query fails the same way, so "what it has" is nothing on a fresh client, and a caller is handed an empty
     * account that reads exactly like an account with no devices. A host that believes it tears down every
     * object it had. The transport has already tried to recover this by logging in again; reaching here
     * means it could not, so the caller is the one who has to know.
     */
    it("rejects rather than presenting a dead session as an account with no devices", async () => {
      const errors: unknown[] = [];
      const mega = fakeMega({
        post: async () => {
          throw new SessionExpiredError("/app/house/get_devs_list failed (401): token does not exist");
        },
      });
      const reg = new DeviceRegistry({ mega, onError: (e) => errors.push(e) });

      await expect(reg.getDevices()).rejects.toBeInstanceOf(SessionExpiredError);
      expect(errors).toEqual([]); // the caller is told by the rejection, not beside a successful-looking result
    });

    /** A first pass that lost one house resolves a subset, and the facade says so; a full pass says complete. */
    it("reports a list that lost a house query as incomplete", async () => {
      let failH1 = true;
      const eufy = new EufyMega({ email: "t@example.com", password: "x" });
      vi.spyOn(eufy.api, "getDeviceRelationList").mockRejectedValue(new Error("not faked"));
      vi.spyOn(eufy.api, "getThingsList").mockRejectedValue(new Error("not faked"));
      vi.spyOn(eufy.api, "post").mockImplementation((async (_s: string, path: string, body?: any) => {
        if (path.endsWith("get_house_list")) return { house_infos: [{ house_id: "H1" }] };
        if (body?.house_id === "H1") {
          if (failH1) throw new Error("body boom");
          return { devices: [rawDevice("B", { p2p_did: undefined })] };
        }
        return { devices: [rawDevice("A", { p2p_did: undefined })] };
      }) as any);
      eufy.on("error", () => {});

      expect((await eufy.getDevices()).map((d) => d.sn)).toEqual(["A"]);
      expect(eufy.deviceListComplete).toBe(false);

      failH1 = false;
      expect((await eufy.getDevices()).map((d) => d.sn)).toEqual(["A", "B"]);
      expect(eufy.deviceListComplete).toBe(true);
    });

    /** The devices already known stay known: a rejection is not a reason to forget the account. */
    it("keeps the devices it had when a later refresh is rejected", async () => {
      let alive = true;
      const mega = fakeMega({
        post: async (_s, path) => {
          if (!alive) throw new SessionExpiredError("token does not exist");
          if (path.endsWith("get_house_list")) return {};
          return { devices: [rawDevice("A")] };
        },
      });
      const reg = new DeviceRegistry({ mega, onError: () => {} });
      await reg.getDevices();

      alive = false;
      await expect(reg.getDevices()).rejects.toBeInstanceOf(SessionExpiredError);
      expect(reg.list().map((d) => d.sn)).toEqual(["A"]);
    });
  });

  describe("overlapping list refreshes", () => {
    function overlapping(held = 1) {
      const pause = pauseResponse();
      let calls = 0;
      const fetched: string[][] = [];
      const mega = fakeMega({
        post: async (_service, path) => {
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          if (++calls === held) {
            await pause.wait();
            return { devices: [rawDevice("A", { device_channel: 1 })] };
          }
          return { devices: [rawDevice("A", { device_channel: 2 }), rawDevice("B")] };
        },
      });
      const reg = new DeviceRegistry({
        mega,
        onError: () => {},
        onListFetched: (devices) => fetched.push(devices.map((d) => d.sn)),
      });
      return { reg, pause, fetched };
    }

    it("keeps a newer list when the earlier request resolves last", async () => {
      const { reg, pause, fetched } = overlapping();
      const earlier = reg.getDevices();
      await pause.started;
      const newer = await reg.getDevices();
      expect(newer[0]?.channel).toBe(2);
      pause.release();
      const result = await earlier;
      expect(reg.list()).toBe(newer);
      expect(result).toBe(newer);
      expect(fetched).toEqual([["A", "B"]]);
    });

    it("publishes the first list when a newer refresh failed to fetch any devices", async () => {
      const pause = pauseResponse();
      let calls = 0;
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: async (_service, path) => {
            if (path.endsWith("get_house_list")) return { house_infos: [] };
            if (calls++) throw new Error("list unavailable");
            await pause.wait();
            return { devices: [rawDevice("A")] };
          },
        }),
        onError: () => {},
      });
      const first = reg.getDevices();
      await pause.started;
      expect(await reg.getDevices()).toEqual([]);
      pause.release();
      expect((await first).map((dev) => dev.sn)).toEqual(["A"]);
      expect(reg.list().map((dev) => dev.sn)).toEqual(["A"]);
    });

    it("retains a report received while a newer list is in flight", async () => {
      const { reg, pause } = overlapping(2);
      await reg.getDevices();
      const pending = reg.getDevices();
      await pause.started;
      reg.markSeen("A", 1700000000000);
      pause.release();
      expect((await pending)[0]?.lastSeenMs).toBe(1700000000000);
    });

    it("does not read params for cached rows kept by a newer partial list", async () => {
      const pause = pauseResponse();
      let n = 0;
      const fetched: string[][] = [];
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: async (_service, path, body) => {
            if (path.endsWith("get_house_list")) return { house_infos: [{ house_id: "one" }] };
            if ((body as { house_id?: string }).house_id) {
              if (n === 2) {
                await pause.wait();
              } else if (n === 3) throw new Error("partial list");
              return { devices: [rawDevice("B")] };
            }
            n++;
            return { devices: [rawDevice("A")] };
          },
        }),
        onError: () => {},
        onListFetched: (items) => fetched.push(items.map((d) => d.sn)),
      });
      await reg.pollChanges();
      const older = reg.getDevices();
      await pause.started;
      await reg.pollChanges();
      pause.release();
      await older;
      expect(reg.list().map((d) => d.sn)).toEqual(["A", "B"]);
      expect(fetched).toEqual([["A"]]);
    });

    it("lets a host read params once from a newer poll and keeps the poll baseline", async () => {
      const { reg, pause, fetched } = overlapping();
      const earlier = reg.getDevices();
      await pause.started;
      await reg.pollChanges();
      expect(fetched).toEqual([]);
      pause.release();
      expect((await earlier).map((d) => d.sn)).toEqual(["A", "B"]);
      expect(fetched).toEqual([["A", "B"]]);
      expect((await reg.pollChanges()).added).toEqual([]);
    });

    it("pairs the poll snapshot with the list published before its continuation", async () => {
      let n = 0;
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: async (_service, path) => {
            if (path.endsWith("get_house_list")) return { house_infos: [] };
            return { devices: ++n === 1 ? [rawDevice("A")] : [rawDevice("A"), rawDevice("B")] };
          },
        }),
        onError: () => {},
      });
      await Promise.all([reg.pollChanges(), reg.getDevices()]);
      expect((await reg.pollChanges()).added).toEqual([]);
    });

    it("diffs a late poll against the newer list, with no false addition on the next pass", async () => {
      const { reg, pause, fetched } = overlapping();
      const earlier = reg.pollChanges();
      await pause.started;
      await reg.getDevices();
      pause.release();
      await earlier;
      expect((await reg.pollChanges()).added).toEqual([]);
      expect(fetched).toEqual([["A", "B"]]);
    });
  });

  describe("record — thing descriptions", () => {
    const thingsReply = (code: string) => ({
      things_list: [
        {
          profile: { product_code: code },
          properties: [{ identifier: "nightvision_type", data_type: { type: "bool" } }],
        },
      ],
    });
    const listOf =
      (...devices: unknown[]) =>
      async (_s: string, path: string) =>
        path.endsWith("get_house_list") ? { house_infos: [] } : { devices };

    it("keeps a product description when an earlier lookup returns empty", async () => {
      const pause = pauseResponse();
      let n = 0;
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: listOf(rawDevice("A")),
          getThingsList: async () => {
            if (n++ === 0) {
              await pause.wait();
              return { things_list: [] };
            }
            return thingsReply("T8410");
          },
        }),
        onError: () => {},
      });
      const early = reg.getDevices();
      await pause.started;
      await reg.getDevices();
      pause.release();
      await early;
      expect((await reg.record("A")).things?.properties.nightvision_type?.type).toBe("bool");
    });

    it("fetches each product code once and attaches its description to the record", async () => {
      const asked: (readonly string[])[] = [];
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: listOf(rawDevice("A"), rawDevice("B")),
          getThingsList: async (codes) => (asked.push(codes), thingsReply("T8410")),
        }),
        onError: () => {},
      });
      await reg.getDevices();
      await reg.getDevices();
      expect(asked).toEqual([["T8410"]]);
      expect((await reg.record("A")).things?.properties.nightvision_type?.type).toBe("bool");
      const dumped = JSON.parse(JSON.stringify(await reg.inspectDevice("A")));
      expect(dumped.things?.properties.nightvision_type?.type, "inspectDevice carries it, serialisable").toBe("bool");
    });

    it("keys the description by the record's device_new_pn, else its device_model, as the app does", async () => {
      const asked: (readonly string[])[] = [];
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: listOf(rawDevice("A", { device_model: "T85D0C", device_new_pn: "T85D0" }), rawDevice("B")),
          getThingsList: async (codes) => (
            asked.push(codes),
            {
              things_list: ["T85D0", "T8410"].map((code) => ({
                profile: { product_code: code },
                properties: [
                  { identifier: "is_support_mqtt", data_type: { type: "bool", specs: { defaultValue: "true" } } },
                ],
              })),
            }
          ),
        }),
        onError: () => {},
      });
      await reg.getDevices();
      expect(asked).toEqual([["T85D0", "T8410"]]);
      expect((await reg.record("A")).things?.productCode).toBe("T85D0");
      expect(reg.thingDefault("A", "is_support_mqtt")).toBe("true");
      expect((await reg.record("B")).things?.productCode).toBe("T8410");
    });

    it("resolves the description for the device: its firmware picks the variant", async () => {
      const reply = {
        things_list: [
          {
            profile: { product_code: "T8410" },
            properties: [
              { identifier: "nightvision_type", data_type: { type: "tenum" } },
              {
                identifier: "nightvision_type__v1",
                data_type: { type: "bool" },
                read_conditions: {
                  condition_list: [{ conditions: [{ type: "device_version", qualifier: "<=", value: "2.1.7.7" }] }],
                },
              },
            ],
          },
        ],
      };
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: listOf(
            rawDevice("A", { main_sw_version: "2.1.7.7" }),
            rawDevice("B", { main_sw_version: "2.3.0.0" }),
            rawDevice("C", { deviceParams: { main_sw_version: "2.3.0.0" } }),
          ),
          getThingsList: async () => reply,
        }),
        onError: () => {},
      });
      await reg.getDevices();
      expect((await reg.record("A")).things?.properties.nightvision_type?.identifier).toBe("nightvision_type__v1");
      expect((await reg.record("B")).things?.properties.nightvision_type?.identifier).toBe("nightvision_type");
      expect(
        (await reg.record("C")).things?.properties.nightvision_type?.identifier,
        "firmware under deviceParams",
      ).toBe("nightvision_type");
    });

    it("leaves the record without one when the call fails, and asks again on the next refresh", async () => {
      let calls = 0;
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: listOf(rawDevice("A")),
          getThingsList: async () => {
            if (++calls === 1) throw new Error("things boom");
            return thingsReply("T8410");
          },
        }),
        onError: () => {},
      });
      expect((await reg.record("A")).things).toBeUndefined();
      await reg.getDevices();
      expect(calls).toBe(2);
      expect((await reg.record("A")).things?.productCode).toBe("T8410");
    });
  });

  describe("record — params", () => {
    it("reads params from the device list and never asks get_device_param_list", async () => {
      const paths: string[] = [];
      const paramList = vi.fn(async () => ({ params: [{ param_type: 1101, param_value: "5", update_time: 2 }] }));
      const mega = fakeMega({
        post: async (_s, path) => {
          paths.push(path);
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          return {
            devices: [
              rawDevice("A", { params: [{ param_type: 1101, param_value: "88", update_time: 1_700_000_000 }] }),
            ],
          };
        },
      });
      (mega as unknown as Record<string, unknown>).getDeviceParamList = paramList;
      const reg = new DeviceRegistry({ mega, onError: () => {} });

      const rec = await reg.record("A");

      expect(rec.params[1101]).toBe("88");
      expect(rec.paramUpdatedAt[1101]).toBe(1_700_000_000);
      expect(rec.deviceType).toBe(30);
      expect(paramList).not.toHaveBeenCalled();
      expect(paths.some((p) => p.includes("get_device_param_list"))).toBe(false);
    });

    it("reads the cached list, as the app does: only a cold cache fetches it", async () => {
      vi.useFakeTimers();
      const paths: string[] = [];
      const reg = new DeviceRegistry({
        mega: fakeMega({
          post: async (_s, path) => {
            paths.push(path);
            return path.endsWith("get_house_list") ? { house_infos: [] } : { devices: [rawDevice("A")] };
          },
        }),
        onError: () => {},
      });
      await reg.record("A");
      vi.advanceTimersByTime(60_000);
      await reg.record("A");
      vi.useRealTimers();
      expect(paths.filter((p) => p.endsWith("get_devs_list"))).toHaveLength(1);
    });

    it("throws a helpful error for an unknown serial", async () => {
      const mega = fakeMega({
        post: async (_s, path) =>
          path.endsWith("get_house_list") ? { house_infos: [] } : { devices: [rawDevice("A")] },
      });
      const reg = new DeviceRegistry({ mega, onError: () => {} });
      await expect(reg.record("NOPE")).rejects.toThrow(/device NOPE not found/);
    });
  });

  describe("param freshness (update_time → lastSeenMs)", () => {
    const withParams = (params: unknown[]) =>
      fakeMega({
        post: async (_s, path) => {
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          return { devices: [rawDevice("A", { params })] };
        },
      });

    it("keeps update_time per param (unix seconds) and derives lastSeenMs from the newest", async () => {
      const reg = new DeviceRegistry({
        mega: withParams([
          { param_type: 1101, param_value: "88", update_time: 1_700_000_000 },
          { param_type: 1141, param_value: "-55", update_time: 1_700_000_600 }, // newest
          { param_type: 1550, param_value: "1", update_time: 1_700_000_300 },
        ]),
        onError: () => {},
      });
      const [dev] = await reg.getDevices();

      expect(dev.paramUpdatedAt).toEqual({ 1101: 1_700_000_000, 1141: 1_700_000_600, 1550: 1_700_000_300 });
      // seconds → ms, converted exactly once, comparable to Date.now()
      expect(dev.lastSeenMs).toBe(1_700_000_600_000);
    });

    it("reads an update_time in milliseconds as seconds", async () => {
      const reg = new DeviceRegistry({
        mega: withParams([
          { param_type: 1101, param_value: "88", update_time: 1_700_000_600_123 },
          { param_type: 1141, param_value: "-55", update_time: 1_700_000_000 },
        ]),
        onError: () => {},
      });
      const [dev] = await reg.getDevices();

      expect(dev.paramUpdatedAt).toEqual({ 1101: 1_700_000_600, 1141: 1_700_000_000 });
      expect(dev.lastSeenMs).toBe(1_700_000_600_000);
    });

    it("omits a param that carried no usable update_time rather than stamping it 0", async () => {
      const reg = new DeviceRegistry({
        mega: withParams([
          { param_type: 1101, param_value: "88" }, // absent
          { param_type: 1102, param_value: "1", update_time: 0 }, // present but meaningless
          { param_type: 1103, param_value: "1", update_time: "not-a-number" },
          { param_type: 1141, param_value: "-55", update_time: 1_700_000_600 },
        ]),
        onError: () => {},
      });
      const [dev] = await reg.getDevices();

      // All four values survive; only the real stamp is recorded.
      expect(Object.keys(dev.params ?? {})).toEqual(["1101", "1102", "1103", "1141"]);
      expect(dev.paramUpdatedAt).toEqual({ 1141: 1_700_000_600 });
      // A stamped 0 must not drag lastSeenMs down to the epoch.
      expect(dev.lastSeenMs).toBe(1_700_000_600_000);
    });

    it("leaves lastSeenMs undefined when the record stamped nothing", async () => {
      const reg = new DeviceRegistry({
        mega: withParams([{ param_type: 1101, param_value: "88" }]),
        onError: () => {},
      });
      const [dev] = await reg.getDevices();

      expect(dev.paramUpdatedAt).toEqual({});
      expect(dev.lastSeenMs).toBeUndefined();
    });

    it("keeps a realtime sighting newer than the cloud stamp across a refetch", async () => {
      const reg = new DeviceRegistry({
        mega: withParams([{ param_type: 1101, param_value: "88", update_time: 1_700_000_000 }]),
        onError: () => {},
      });
      await reg.getDevices();
      reg.markSeen("A", 1_700_000_900_000);
      expect(reg.list()[0].lastSeenMs).toBe(1_700_000_900_000);

      const [dev] = await reg.getDevices();

      expect(dev.lastSeenMs).toBe(1_700_000_900_000);
    });

    it("never moves lastSeenMs backwards on an older sighting", async () => {
      const reg = new DeviceRegistry({
        mega: withParams([{ param_type: 1101, param_value: "88", update_time: 1_700_000_600 }]),
        onError: () => {},
      });
      await reg.getDevices();
      reg.markSeen("A", 1_700_000_000_000);

      expect(reg.list()[0].lastSeenMs).toBe(1_700_000_600_000);
      const [dev] = await reg.getDevices();
      expect(dev.lastSeenMs).toBe(1_700_000_600_000);
    });

    it("reports a device heard on its realtime wire to the next poll", async () => {
      const reg = new DeviceRegistry({
        mega: withParams([{ param_type: 1101, param_value: "88", update_time: 1_700_000_000 }]),
        onError: () => {},
      });
      await reg.pollChanges();
      reg.markSeen("A", 1_700_000_900_000);

      const diff = await reg.pollChanges();

      expect(diff.reported.map((d) => d.sn)).toEqual(["A"]);
      expect(diff.reported[0].lastSeenMs).toBe(1_700_000_900_000);
    });
  });

  describe('pollParamChanges — the source:"poll" producer', () => {
    /** A fake whose devs-list response can be swapped between polls. */
    const seq = (responses: Array<Array<Record<string, unknown>>>) => {
      let i = 0;
      return fakeMega({
        post: async (_s, path) => {
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          return { devices: responses[Math.min(i++, responses.length - 1)] };
        },
      });
    };
    const dev = (params: unknown[]) => rawDevice("A", { params });

    it("reports nothing on the first pass — a device appearing is discovery, not a change", async () => {
      const reg = new DeviceRegistry({
        mega: seq([[dev([{ param_type: 1101, param_value: "88" }])]]),
        onError: () => {},
      });
      expect((await reg.pollChanges()).params).toEqual([]);
    });

    it("reports a changed param with from/to and the post-change param map", async () => {
      const reg = new DeviceRegistry({
        mega: seq([
          [dev([{ param_type: 1101, param_value: "88" }])],
          [
            dev([
              { param_type: 1101, param_value: "81" }, // changed
              { param_type: 1141, param_value: "-55" }, // newly appeared
            ]),
          ],
        ]),
        onError: () => {},
      });
      await reg.pollChanges(); // prime the snapshot

      const changes = (await reg.pollChanges()).params;

      expect(changes).toHaveLength(1); // the new param is NOT a change (nothing to change from)
      expect(changes[0]).toMatchObject({ deviceSn: "A", paramType: 1101, from: "88", to: "81" });
      expect(changes[0].params[1141]).toBe("-55"); // siblings available for interpretation
    });

    it("reports nothing when a poll returns identical params", async () => {
      const reg = new DeviceRegistry({
        mega: seq([[dev([{ param_type: 1101, param_value: "88" }])]]),
        onError: () => {},
      });
      await reg.pollChanges();
      expect((await reg.pollChanges()).params).toEqual([]);
    });
  });

  describe("capabilitiesForFrame", () => {
    const twoDeviceMega = () =>
      fakeMega({
        post: async (_s, path) => {
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          return {
            devices: [
              rawDevice("STA", { station_sn: "STA", device_channel: 0 }), // standalone / station, ch0
              rawDevice("CAM", { station_sn: "STA", device_channel: 2 }), // attached camera on ch2
            ],
          };
        },
      });

    it("resolves a standalone device on channel 0 and an attached camera by channel", async () => {
      const reg = new DeviceRegistry({ mega: twoDeviceMega(), onError: () => {} });
      await reg.getDevices();
      expect(reg.capabilitiesForFrame("STA", 0)).toBeInstanceOf(Set);
      expect(reg.capabilitiesForFrame("STA", 2)).toBeInstanceOf(Set); // the attached camera
    });

    it("negative-caches an unresolvable (station, channel) as undefined", async () => {
      const reg = new DeviceRegistry({ mega: twoDeviceMega(), onError: () => {} });
      await reg.getDevices();
      expect(reg.capabilitiesForFrame("STA", 9)).toBeUndefined(); // no device on ch9
      expect(reg.capabilitiesForFrame("OTHER", 0)).toBeUndefined();
    });

    it("clears the caps cache on a fresh getDevices (stale (station,channel) dropped)", async () => {
      let channel = 2;
      const mega = fakeMega({
        post: async (_s, path) => {
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          return { devices: [rawDevice("CAM", { station_sn: "STA", device_channel: channel })] };
        },
      });
      const reg = new DeviceRegistry({ mega, onError: () => {} });
      await reg.getDevices();
      expect(reg.capabilitiesForFrame("STA", 2)).toBeInstanceOf(Set);
      expect(reg.capabilitiesForFrame("STA", 5)).toBeUndefined(); // negative-cached

      channel = 5; // device moved to ch5
      await reg.getDevices(); // must clear both the positive and negative cache
      expect(reg.capabilitiesForFrame("STA", 5)).toBeInstanceOf(Set); // re-resolved, not stale-undefined
      expect(reg.capabilitiesForFrame("STA", 2)).toBeUndefined();
    });
  });

  describe("require — the loud record lookup the command sink routes on", () => {
    const oneDeviceMega = () =>
      fakeMega({
        post: async (_s, path) => {
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          return { devices: [rawDevice("SN1")] };
        },
      });

    it("returns the cached device for a known serial", async () => {
      const reg = new DeviceRegistry({ mega: oneDeviceMega(), onError: () => {} });
      await reg.getDevices();
      expect(reg.require("SN1").sn).toBe("SN1");
    });

    it("throws on an unloaded serial rather than defaulting (a routing decision must never fall through)", async () => {
      const reg = new DeviceRegistry({ mega: oneDeviceMega(), onError: () => {} });
      await reg.getDevices();
      expect(() => reg.require("NOPE")).toThrow(/device NOPE not loaded/);
    });
  });
});

describe("pollChanges — account roster", () => {
  /**
   * Devs-list responses swapped per POLL, not per call: one refresh issues several devs-list queries
   * (the bare body plus one per house), so the round advances on the house-list call that opens each
   * refresh. `failHouse` makes every devs-list query of that round throw, i.e. a partial refresh.
   */
  const seq = (rounds: Array<{ devices: string[]; failHouse?: boolean }>) => {
    let round = -1;
    return fakeMega({
      post: async (_s, path) => {
        if (path.endsWith("get_house_list")) {
          round++;
          return { house_infos: [{ house_id: "H1" }] };
        }
        const r = rounds[Math.min(Math.max(round, 0), rounds.length - 1)];
        if (r.failHouse) throw new Error("house query down");
        return { devices: r.devices.map((sn) => rawDevice(sn)) };
      },
    });
  };

  it("reads params over P2P on a host fetch, never on the poll", async () => {
    const fetched: string[] = [];
    const reg = new DeviceRegistry({
      mega: seq([{ devices: ["A"] }]),
      onError: () => {},
      onListFetched: () => fetched.push("list"),
    });
    await reg.pollChanges();
    await reg.pollChanges();
    expect(fetched).toEqual([]);

    await reg.getDevices();
    expect(fetched).toEqual(["list"]);
  });

  it("reports a device that joined the account", async () => {
    const reg = new DeviceRegistry({ mega: seq([{ devices: ["A"] }, { devices: ["A", "B"] }]), onError: () => {} });
    await reg.pollChanges();

    const diff = await reg.pollChanges();

    expect(diff.added.map((d) => d.sn)).toEqual(["B"]);
    expect(diff.removed).toEqual([]);
  });

  it("reports a device that left the account", async () => {
    const reg = new DeviceRegistry({ mega: seq([{ devices: ["A", "B"] }, { devices: ["A"] }]), onError: () => {} });
    await reg.pollChanges();

    const diff = await reg.pollChanges();

    expect(diff.removed.map((d) => d.sn)).toEqual(["B"]);
    expect(diff.added).toEqual([]);
  });

  /**
   * The account a host already has is not a stream of pairings. Nothing was known before the first
   * pass, so that pass establishes the baseline and reports no additions at all — a host enumerating
   * what exists calls `getDevices()`.
   */
  it("does not report the first enumeration as a burst of additions", async () => {
    const reg = new DeviceRegistry({ mega: seq([{ devices: ["A", "B", "C"] }]), onError: () => {} });

    expect((await reg.pollChanges()).added).toEqual([]);
    expect((await reg.pollChanges()).added).toEqual([]);
  });

  /**
   * The mirror image of the removal guard. A device missing from a partial baseline is not new, so
   * announcing it on recovery would present a chunk of an existing account as freshly paired — the same
   * damage as a phantom removal, in the other direction.
   */
  it("does not report additions against a baseline that only partly resolved", async () => {
    const reg = new DeviceRegistry({
      mega: seq([{ devices: [], failHouse: true }, { devices: ["A", "B"] }, { devices: ["A", "B", "C"] }]),
      onError: () => {},
    });
    await reg.pollChanges(); // baseline is incomplete

    expect((await reg.pollChanges()).added).toEqual([]); // A and B are not joins
    expect((await reg.pollChanges()).added.map((d) => d.sn)).toEqual(["C"]); // a real join still lands
  });

  /**
   * The poll diff must not be taken against the shared device cache: anything that needs a device
   * refreshes that cache — a host's own `getDevices()`, a command sink resolving a serial before an
   * on-demand P2P open — and would silently absorb the delta, leaving the next poll to see an
   * unchanged account and emit nothing.
   */
  it("still reports a change when something else refreshed the cache in between", async () => {
    const reg = new DeviceRegistry({ mega: seq([{ devices: ["A"] }, { devices: ["A", "B"] }]), onError: () => {} });
    await reg.pollChanges();

    await reg.getDevices(); // an unrelated caller pulls the new roster first

    expect((await reg.pollChanges()).added.map((d) => d.sn)).toEqual(["B"]);
  });

  /**
   * A host acting on a removal typically deletes an accessory, so an absence caused by an outage must
   * never look like an unpairing — a partial refresh reports no removals at all.
   *
   * Nor may it empty the cache: every serial lookup the command sink and event
   * fan-out perform reads this list, and wiping it during an outage would break routing and then
   * present the whole account as newly discovered on recovery.
   */
  it("keeps devices a partial refresh didn't return, and reports no churn on recovery", async () => {
    const reg = new DeviceRegistry({
      mega: seq([{ devices: ["A", "B"] }, { devices: [], failHouse: true }, { devices: ["A", "B"] }]),
      onError: () => {},
    });
    await reg.pollChanges();

    const outage = await reg.pollChanges();
    expect(
      reg
        .list()
        .map((d) => d.sn)
        .sort(),
    ).toEqual(["A", "B"]); // cache survived
    expect(outage.removed).toEqual([]);

    const recovered = await reg.pollChanges();
    expect(recovered.added).toEqual([]); // not rediscovered
    expect(recovered.removed).toEqual([]);
  });

  it("suppresses removals when the refresh only partly resolved", async () => {
    const errors: unknown[] = [];
    const reg = new DeviceRegistry({
      mega: seq([{ devices: ["A", "B"] }, { devices: [], failHouse: true }]),
      onError: (e) => errors.push(e),
    });
    await reg.pollChanges();

    const diff = await reg.pollChanges();

    expect(diff.removed).toEqual([]);
    expect(errors).toHaveLength(2); // both devs-list queries of that round failed
  });
});

/**
 * Device classification is DERIVED from the resolved codec, not from an id list.
 *
 * `codecForType` already owns the DeviceType space and treats camera as the residual bucket, so a
 * newly-released SKU classifies correctly with no edit here.
 */
describe("deviceClass — derived from the codec", () => {
  const classOf = async (deviceType: number, model: string, category = "eufy_security") => {
    const mega = fakeMega({
      post: async (_s, path) => {
        if (path.endsWith("get_house_list")) return { house_infos: [] };
        return {
          devices: [
            { device_sn: "A", device_model: model, device_type: deviceType, category, p2p_did: "DID-XYZ", params: [] },
          ],
        };
      },
    });
    const reg = new DeviceRegistry({ mega, onError: () => {} });
    return (await reg.getDevices())[0].deviceClass;
  };

  it("classifies the real HomeBase types as homebase", async () => {
    expect(await classOf(0, "T8010")).toBe("homebase"); // STATION
    expect(await classOf(18, "T8030")).toBe("homebase"); // HB3
  });

  /**
   * CAMERA2 (9) is a battery eufyCam, not a station. Getting this wrong misreports `deviceClass` to a
   * host, and the power tier keys off it — a standalone one would be treated as mains-powered and
   * connected at login.
   */
  it("classifies a battery eufyCam as a camera, not a station", async () => {
    expect(await classOf(9, "T8114")).toBe("camera");
  });

  it("classifies sensors, locks and the keypad", async () => {
    expect(await classOf(2, "T8900")).toBe("sensor");
    expect(await classOf(10, "T8910")).toBe("sensor");
    expect(await classOf(50, "T8500")).toBe("other"); // lock
    expect(await classOf(11, "T8960")).toBe("other"); // keypad
  });

  it("classifies an unlisted future camera id without needing an edit", async () => {
    // Not enumerated anywhere: it lands in the codec's residual camera bucket.
    expect(await classOf(10099, "T8999")).toBe("camera");
  });

  /**
   * The residual camera bucket is the right default for the security ecosystem and wrong for anything
   * else — a home appliance on secure MQTT that reaches it is unclassified, not a camera. Reporting
   * `"other"` keeps "we don't know" distinguishable from a confident wrong answer.
   */
  it("does not call an unrecognised MQTT appliance a camera", async () => {
    const applianceClass = async (deviceType: number) => {
      const mega = fakeMega({
        post: async (_s, path) => {
          if (path.endsWith("get_house_list")) return { house_infos: [] };
          return {
            devices: [
              { device_sn: "A", device_model: "T9999", device_type: deviceType, category: "eufy_home", params: [] },
            ],
          };
        },
      });
      return (await new DeviceRegistry({ mega, onError: () => {} }).getDevices())[0].deviceClass;
    };

    expect(await applianceClass(100)).toBe("other"); // inside the security id range, but not a security device
    expect(await applianceClass(99999)).toBe("other"); // outside it, hits the blanket fallback
  });

  describe("getDevices — the user's name for a unit", () => {
    const vacuum = (extra: Record<string, unknown>) =>
      rawDevice("V", {
        device_model: "T2351",
        category: "eufy_home",
        p2p_did: undefined,
        device_type: undefined,
        params: [],
        ...extra,
      });
    async function nameOf(record: Record<string, unknown>): Promise<string | undefined> {
      const mega = fakeMega({
        post: async (_s, path) => (path.endsWith("get_house_list") ? { house_infos: [] } : { devices: [record] }),
      });
      const [dev] = await new DeviceRegistry({ mega, onError: () => {} }).getDevices();
      return dev?.name;
    }

    it("reads a robot vacuum's alias_name before the product label in device_name", async () => {
      expect(await nameOf(vacuum({ device_name: "RoboVac", alias_name: "Kitchen" }))).toBe("Kitchen");
    });
  });
});

describe("DeviceRegistry — a robot's cloud data points", () => {
  /** A devs-list robot: AIoT clean line, carrying only one of its data points. */
  const robot = (sn: string, model = "T2351") =>
    rawDevice(sn, {
      device_model: model,
      category: "eufy_home",
      device_type: undefined,
      p2p_did: undefined,
      params: [{ param_type: 153, param_value: "from-devs-list" }],
    });
  const houses =
    (houseIds: string[], model?: string) =>
    async (_s: string, path: string): Promise<unknown> =>
      path.endsWith("get_house_list")
        ? { house_infos: houseIds.map((house_id) => ({ house_id })) }
        : { devices: [robot("R1", model)] };
  const relation = (dps: Record<string, unknown>) => ({ devices: [{ device: { device_sn: "R1", dps } }] });

  it("ignores cloud data from a superseded list", async () => {
    const pause = pauseResponse();
    let n = 0;
    const mega = fakeMega({
      post: houses([]),
      getDeviceRelationList: async () => {
        if (n++ === 0) {
          await pause.wait();
          return relation({ "163": 10 });
        }
        return relation({ "163": 20 });
      },
    });
    const reg = new DeviceRegistry({ mega, onError: () => {} });
    const older = reg.getDevices();
    await pause.started;
    await reg.getDevices();
    pause.release();
    await older;
    expect((await reg.record("R1")).params[163]).toBe("20");
  });

  it("joins the data points the device list lacks beneath its params, keeping the ones it has", async () => {
    const mega = fakeMega({
      post: houses([]),
      getDeviceRelationList: async () =>
        relation({ "153": "from-relation", "180": "c2NlbmVz", "151": true, "999": { nested: 1 } }),
    });
    const reg = new DeviceRegistry({ mega, onError: () => {} });

    await reg.getDevices();
    const rec = await reg.record("R1");

    expect(rec.params).toEqual({ 153: "from-devs-list", 180: "c2NlbmVz", 151: "1" });
    expect(rec.paramUpdatedAt?.[180]).toBeUndefined();
    expect(reg.hasRealtimeState("R1")).toBe(false);
  });

  it.each(["T210M", "T210T"])("joins a %s's cloud data points too", async (model) => {
    const mega = fakeMega({
      post: houses([], model),
      getDeviceRelationList: async () => relation({ "163": 100 }),
    });
    const reg = new DeviceRegistry({ mega, onError: () => {} });

    await reg.getDevices();

    expect((await reg.record("R1")).params[163]).toBe("100");
  });

  it("asks once for the account-wide list, however many houses the account has", async () => {
    let asked = 0;
    const mega = fakeMega({
      post: houses(["H1", "H2"]),
      getDeviceRelationList: async () => (asked++, { devices: [] }),
    });

    await new DeviceRegistry({ mega, onError: () => {} }).getDevices();

    expect(asked).toBe(1);
  });

  /**
   * The cloud value lags the robot: a later poll that sees the relation list move must not treat that as
   * the cloud superseding the robot's own report, which a poll diff on the id would do.
   */
  it("keeps a realtime report over a later poll, and reports nothing for that id", async () => {
    let scenes = "c2NlbmVzLTE=";
    const mega = fakeMega({
      post: houses([]),
      getDeviceRelationList: async () => relation({ "180": scenes }),
    });
    const reg = new DeviceRegistry({ mega, onError: () => {} });
    await reg.pollChanges();

    reg.applyRealtimeParams("R1", { 180: "bGl2ZQ==" });
    scenes = "c2NlbmVzLTI=";
    const diff = await reg.pollChanges();

    expect(diff.params.filter((p) => p.paramType === 180)).toEqual([]);
    expect((await reg.record("R1")).dpParams?.[180]).toBe("bGl2ZQ==");
  });

  it("lets a dead session through rather than serving the device list as current", async () => {
    const mega = fakeMega({
      post: houses([]),
      getDeviceRelationList: async () => Promise.reject(new SessionExpiredError("expired")),
    });

    await expect(new DeviceRegistry({ mega, onError: () => {} }).getDevices()).rejects.toBeInstanceOf(
      SessionExpiredError,
    );
  });
});
