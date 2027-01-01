import { expect, it, vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";

const SN = "T7200P0000000000";

/** A client whose cloud list answers with one T7200 reporting `toss()`, failing the list while `down()`. */
function client(toss: () => string, down = () => false) {
  const eufy = new EufyMega({ email: "a@example.com", password: "p", autoRealtime: false });
  eufy.on("error", () => {});
  vi.spyOn((eufy as any).mega, "post").mockImplementation(async (_service, path) => {
    if (path !== "/app/house/get_devs_list") return {};
    if (down()) throw new Error("cloud down");
    const params = [{ param_type: 8103, param_value: toss() }];
    return { devices: [{ device_sn: SN, device_model: "T7200", device_type: 72, params }] };
  });
  return eufy;
}

it("lands a change made before the first poll on a held Device, and announces it once", async () => {
  let toss = "1767000000";
  const eufy = client(() => toss);
  const changed = vi.fn();
  const added = vi.fn();
  eufy.on("propertyChanged", changed);
  eufy.on("deviceAdded", added);
  const dev = await eufy.getDevice(SN);

  toss = "1767000060";
  await (eufy as any).pollOnce();
  await (eufy as any).pollOnce();

  expect(dev.getProperty("lastTossAt")?.value).toBe(1767000060);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(added).not.toHaveBeenCalled();
});

it("lands it too when a host refreshed the list in between", async () => {
  let toss = "1767000000";
  const eufy = client(() => toss);
  const dev = await eufy.getDevice(SN);

  toss = "1767000060";
  await eufy.getDevices();
  await (eufy as any).pollOnce();

  expect(dev.getProperty("lastTossAt")?.value).toBe(1767000060);
});

it("lands it on a device the first list could not fetch", async () => {
  let toss = "1767000000";
  let down = true;
  const eufy = client(
    () => toss,
    () => down,
  );
  await eufy.getDevices();
  down = false;
  await eufy.getDevices();
  const dev = await eufy.getDevice(SN);

  toss = "1767000060";
  await (eufy as any).pollOnce();

  expect(dev.getProperty("lastTossAt")?.value).toBe(1767000060);
});
