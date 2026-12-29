import { expect, it, vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";

/** `getEventRecords` asks the cloud's Event module with the body the app sends. Synthetic. */
it("asks for one device's events in a window, stated in seconds", async () => {
  const eufy = new EufyMega({ email: "t@example.invalid", password: "x" });
  const internals = eufy as unknown as { registry: { require: unknown }; mega: { cloudRequest: unknown } };
  const sn = "T8214P0000000000";
  internals.registry.require = () => ({ sn, stationSn: sn, houseId: "HOUSE" });
  const cloudRequest = vi.fn().mockResolvedValue({ event_infos: [{ event_id: "e1", start_time: 1500 }] });
  internals.mega.cloudRequest = cloudRequest;

  expect(await eufy.getEventRecords(sn, 1500, 9001)).toEqual([{ eventId: "e1", startTime: 1500, faces: [] }]);
  expect(cloudRequest).toHaveBeenCalledWith({
    method: "POST",
    domain: "event",
    path: "app/events/list",
    body: expect.objectContaining({
      device_sns: [sn],
      station_sns: [sn],
      house_id: "HOUSE",
      start_time: 1,
      end_time: 10,
    }),
  });
});
