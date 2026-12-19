import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Device } from "../../model/device.js";
import { EufyMega } from "../eufy-mega.js";

function writable(model = "T8506", deviceType = 184, enabled = true, pollMs = 600000) {
  const sn = model + "K0000000000";
  const sdk = new EufyMega({
    email: "guest@example.com",
    password: "synthetic",
    pollMs,
    ...(enabled ? { refreshAfterLockCommand: true } : {}),
  });
  const internal = sdk as any;
  const row = (value: string) => ({
    sn,
    model,
    deviceType,
    raw: { device_type: deviceType },
    params: { 6000: value },
    paramUpdatedAt: {},
  });
  const device = Device.fromRecord(sn, row("3"));
  internal.liveDevices.set(sn, new WeakRef(device));
  internal.registry.devices = [row("3")];
  const read = vi.spyOn(internal.registry, "getDevices").mockResolvedValue([row("4")]);
  vi.spyOn(internal, "syncMqttRoster").mockResolvedValue(undefined);
  vi.spyOn(internal, "readTuyaDevices").mockResolvedValue(undefined);
  vi.spyOn(internal, "widenCapabilities").mockResolvedValue(undefined);
  const events: unknown[] = [];
  sdk.on("event", (e) => {
    if (e.eventName === "propertyChanged") events.push([e.property, e.value]);
  });
  internal.schedulePoll();
  const route = vi.spyOn(internal, "routeCommand").mockResolvedValue(false);
  device.bindActions(
    {
      model,
      deviceType,
      serial: sn,
      codec: device.codec,
      channel: 0,
      capabilities: new Set(device.capabilities),
      paramIds: new Set([6000]),
      adminUserId: "0".repeat(40),
      shortUserId: "0001",
      accountName: "fixture",
      homeBaseAttached: false,
    },
    internal.commandSinkFor(sn),
  );
  return { sdk, read, events, device, row, internal, sn, route };
}
describe("Lock refresh after a command", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it.each([
    ["T8506", 184],
    ["T85L0", 201],
    ["T8530", 55],
    ["T85D0", 202],
    ["T8531", 189],
    ["T85P0", 209],
  ] as const)("checks the cloud after dispatch on %s even without a transport acknowledgement", async (model, type) => {
    const { device, read, events, route, row } = writable(model, type);
    await device.lock!()!.lock!();
    expect(route).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7999);
    expect(events).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(device.lock!()!.locked).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledExactlyOnceWith(false);
    expect(device.lock!()!.locked).toBe(true);
    route.mockResolvedValueOnce(true);
    read.mockResolvedValue([row("3")]);
    await device.lock!()!.unlock!();
    expect(device.lock!()!.locked).toBe(true);
    await vi.advanceTimersByTimeAsync(8000);
    expect(events).toEqual([
      ["locked", true],
      ["locked", false],
    ]);
    expect(route).toHaveBeenCalledTimes(2);
  });
  it("never retries the write or guesses the target when cloud state stays unchanged", async () => {
    const { device, read, row, route, events } = writable();
    read.mockResolvedValue([row("3")]);
    await device.lock!()!.lock!();
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(route).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(device.lock!()!.locked).toBe(false);
  });
  it("propagates command failure without scheduling a read", async () => {
    const { device, read, route } = writable();
    route.mockRejectedValueOnce(new Error("offline"));
    await expect(device.lock!()!.lock!()).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).not.toHaveBeenCalled();
  });
  it("cancels post-write reads on disconnect", async () => {
    const { sdk, device, read } = writable();
    await device.lock!()!.lock!();
    await sdk.disconnect();
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).not.toHaveBeenCalled();
  });
  it.each([
    [false, 600000],
    [true, 0],
  ] as const)("respects opt-in %s and polling %s on writes", async (enabled, interval) => {
    const { device, read } = writable("T8506", 184, enabled, interval);
    await device.lock!()!.lock!();
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).not.toHaveBeenCalled();
  });
  it("keeps an imminent ordinary poll and checks again after the write can settle", async () => {
    const { device, read, row, events } = writable("T8506", 184, true, 60000);
    await vi.advanceTimersByTimeAsync(58000);
    read.mockResolvedValueOnce([row("3")]);
    await device.lock!()!.lock!();
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(events).toEqual([["locked", true]]);
  });
  it("does not arm fresh work when a command finishes after disconnect", async () => {
    const { sdk, device, read, route, internal } = writable();
    let finish!: () => void;
    route.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = () => resolve(false);
        }),
    );
    const pending = device.lock!()!.lock!();
    await sdk.disconnect();
    finish();
    await pending;
    expect(internal.writeRefreshAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).not.toHaveBeenCalled();
  });
  it("leaves host-managed realtime and unrelated writes alone", async () => {
    const { internal, device, sn, read } = writable();
    await internal.commandSinkFor(sn).dispatch({ kind: "set-param", param: 1224, value: 1, channel: 0 });
    await vi.advanceTimersByTimeAsync(10000);
    internal.opts.autoRealtime = false;
    await device.lock!()!.lock!();
    await vi.advanceTimersByTimeAsync(10000);
    expect(read).not.toHaveBeenCalled();
  });
  it("reconciles a T8506 at the first ordinary poll without any inbound report", async () => {
    const { read, device, events, row } = writable("T8506", 184, true, 60000);
    expect(device.lock?.()?.locked).toBe(false);
    await vi.advanceTimersByTimeAsync(59999);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledExactlyOnceWith(false);
    expect(device.lock?.()?.locked).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(events).toEqual([["locked", true]]);
    read.mockResolvedValue([row("3")]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(device.lock?.()?.locked).toBe(false);
    expect(events).toEqual([
      ["locked", true],
      ["locked", false],
    ]);
  });
  it("keeps the original first-poll baseline when the option is off", async () => {
    const { read, events } = writable("T8506", 184, false, 60000);
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledExactlyOnceWith(false);
    expect(events).toEqual([]);
  });
  it("does not overlap a pending poll when a write finishes during it", async () => {
    const { read, row, device } = writable("T8506", 184, true, 60000);
    const pending = Promise.withResolvers<ReturnType<typeof row>[]>();
    read.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(60000);
    await device.lock!()!.lock!();
    await vi.advanceTimersByTimeAsync(9000);
    expect(read).toHaveBeenCalledTimes(1);
    pending.resolve([row("3")]);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(device.lock!()!.locked).toBe(true);
  });
});
