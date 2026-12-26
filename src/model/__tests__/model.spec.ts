/**
 * Device-model skeleton tests — exercise the data-driven resolver + capability composition.
 * Offline/deterministic (synthetic CloudRecords only), matching the repo's test conventions.
 */
import {
  classify,
  codecForType,
  codecFromModel,
  resolveDevice,
  Device,
  mergeProperties,
  detectCapabilities,
  UNKNOWN_PARAM_PREFIX,
  SECURITY_PARAMS,
  CLEAN_PARAMS,
  paramDef,
  inspectParams,
} from "../index.js";
import type { CloudRecord } from "../index.js";
import { DeviceType } from "../device-types.js";
// `isHomeBase` and its DeviceType set stay internal to device-family.ts, so a spec reaches it by direct
// path — the same way VACUUM_DP is imported below.
import { isHomeBase } from "../device-family.js";
// VACUUM_DP is the capability's own wire vocabulary (internal — not on the barrel), so a spec imports
// it by direct path, the same way the P2P command specs import `CAMERA_CMD`.
import { VACUUM_DP } from "../capabilities/vacuum-clean.js";
import { parseThingsList } from "../capabilities/thing-description.js";

// The product's settings-bundle data, synthetic: the spec is about the code, not the shipped data.
vi.mock("../../model/capabilities/bundle-wires.generated.json", async () => {
  const f = await import("../../model/capabilities/__tests__/bundle-fixture.js");
  return f.bundleData("T8124R T8114 T8214", {
    led_on_off: f.toggle(1045),
    power_manager_mode: f.workingMode(),
    microphone_on_off: f.toggle(1240),
    speaker_on_off: f.toggle(1241),
    audio_recording_on_off: f.toggle(1288),
    device_chime_hb_alert_switch: f.toggle(1702),
  });
});

/** A description of product `code` listing only the given identifiers. */
const described = (code: string, ...identifiers: string[]) =>
  parseThingsList({
    things_list: [{ profile: { product_code: code }, properties: identifiers.map((identifier) => ({ identifier })) }],
  })[code]!;

describe("classify (device_type → codec)", () => {
  it("maps known DeviceType numbers to their codec family", () => {
    expect(codecForType(18)).toBe("station"); // HB3
    expect(codecForType(54)).toBe("lock"); // Smart Lock R10
    expect(codecForType(10)).toBe("sensor"); // motion sensor
    expect(codecForType(11)).toBe("keypad");
    expect(codecForType(9)).toBe("camera"); // CAMERA2 → residual camera bucket
    expect(codecForType(27)).toBe("station"); // STATION_9000 (T9000)
    expect(codecForType(DeviceType.BABYCARE_SOCK)).toBe("care");
    expect(codecForType(DeviceType.BABYCARE_MONITOR_NO_SCREEN)).toBe("care");
    expect(classify({ model: "T8340" })).toBe("care");
    expect(classify({ model: "T8351" })).toBe("care");
  });

  it.each([
    ["T85F0", DeviceType.LOCK_85F0],
    ["T85F1", DeviceType.LOCK_85F1],
    ["T85D2", DeviceType.LOCK_85D2],
    ["T85P1", DeviceType.LOCK_85P1],
  ])("types the %s as a lock with no camera surface", (model, deviceType) => {
    const lock = resolveDevice({ model, deviceType });
    expect(lock.codec).toBe("lock");
    expect(lock.capabilities).toContain("lock");
    for (const cap of ["camera", "video", "snapshot", "motion", "person_detection"])
      expect(lock.capabilities).not.toContain(cap);
  });

  /**
   * The T9000 station's model code sits outside the T8 band, so only its own rule can catch it. The hub
   * set is the narrower one — a station missing from it loses `reboot()` and the hub audio/siren surface
   * to the NVR exclusion, so the two sets are asserted together.
   */
  it("classifies the T9000 station from its model code, and counts it a HomeBase", () => {
    expect(classify({ model: "T9000" })).toBe("station");
    expect(classify({ model: "T9000P0000000000" })).toBe("station");
    expect(isHomeBase({ deviceType: DeviceType.STATION_9000 })).toBe(true);
  });

  it("classifies the T90 band by code: T90H1 a station, T90S0 a sensor, the rest unclaimed", () => {
    expect(classify({ model: "T90H1" })).toBe("station");
    expect(classify({ model: "T90S0" })).toBe("sensor");
    expect(classify({ model: "T90S0", deviceType: 120 })).toBe("sensor");
    for (const deviceType of [121, 122, 124, 125]) expect(classify({ deviceType }), String(deviceType)).toBe("sensor");
    expect(classify({ deviceType: 321 })).toBe("station");
    expect(codecFromModel("T90M0")).toBeUndefined();
  });

  it("falls back to model code, then defaults to camera", () => {
    expect(classify({ model: "T8030" })).toBe("station");
    // The Wi-Fi Doorbell Chime 2, which the cloud lists under a device type outside the security space.
    const chime = resolveDevice({ model: "T8026", deviceType: 600, params: { 1230: "80" } });
    expect(chime.codec).toBe("station");
    for (const cap of ["camera", "video", "snapshot", "motion", "person_detection"])
      expect(chime.capabilities).not.toContain(cap);
    expect(classify({ model: "T85ZZ" })).toBe("lock");
    expect(classify({})).toBe("camera"); // safe read-only default
  });

  it.each([undefined, DeviceType.CAMERA_POE_S4])(
    "provides the PoE S4 camera surface for device type %s",
    (deviceType) => {
      const record = { model: "T8E00", deviceType, params: {} };
      const codec = classify(record);
      expect(codec).toBe("camera");
      expect(detectCapabilities(record, codec)).toContain("camera");
    },
  );

  it("maps the eufy_life T8L0x light line to light — by prefix, incl. suffixed variants", () => {
    expect(classify({ model: "T8L02" })).toBe("light");
    expect(classify({ model: "T8L02X" })).toBe("light"); // suffixed variant
    expect(classify({ model: "T8L023E1" })).toBe("light");
    // Model wins over a colliding security-range device_type (deviceType is namespaced per line).
    expect(classify({ model: "T8L99", deviceType: 9 })).toBe("light");
    expect(resolveDevice({ model: "T8L77" }).capabilities).toContain("smart_light");
  });

  it("maps the S1 (T8L6x) multi-lens CAMERA to camera, NOT the T8L smart-light line", () => {
    // The S1 shares the T8L prefix but is a camera: the T8L6 arm must precede the `/^T8L/` smart-light arm.
    expect(classify({ model: "T8L60" })).toBe("camera");
    expect(classify({ model: "T8L60P" })).toBe("camera"); // suffixed variant
    expect(resolveDevice({ model: "T8L60" }).capabilities).toContain("camera");
    expect(resolveDevice({ model: "T8L60" }).capabilities).not.toContain("smart_light");
  });

  it("maps the T87Ax Smart Display line to display — model wins over a colliding security device_type", () => {
    // device_type 1 (confirmed live on a T87A0) falls inside the security residual range — the model
    // code must be checked first, or this would silently resolve to "camera" and pick up capabilities
    // (camera, person_detection) the device has no P2P path to ever answer for. Decided from the model,
    // not the cloud `category` ("eufy_mega") — see classify.ts's `T87A` arm for why.
    expect(classify({ model: "T87A0", deviceType: 1 })).toBe("display");
    // Shaped like the real captured record (2026-09-04, redacted): `name` matters here because it's
    // the one field `hintHaystack` feeds into inference — and a security capability whose `modelHints`
    // regex matched this text was exactly the risk while `display` was grouped into the security line.
    // It no longer can be: `display` is its own line with its own param namespace, so the only
    // capabilities are its own and the universal `info`.
    const r = resolveDevice({
      category: "eufy_mega",
      model: "T87A0",
      deviceType: 1,
      name: "Eufy Smart Display",
      params: {
        8001: "100",
        8002: "1",
        8003: "2.9.05",
        8004: "T8000P0000000000",
        8005: "Smart Display E10",
        8006: "T87A0",
      },
    } as never);
    expect(r.codec).toBe("display");
    expect(r.name).toBe("T87A0");
    // `display` itself, from the codec, plus the universal `info`. No camera-line (or other
    // security-line) capability leaks in — see line-partition.spec.ts for the adversarial case.
    expect(r.capabilities).toEqual(["display", "info"]);
  });

  it("maps SmartTrack item trackers to the tracker codec, NOT camera", () => {
    // device_type path: SMART_TRACK_LINK (157) / SMART_TRACK_CARD (159) and the two newer tags sit
    // inside the 0..210 security residual, so before the fix they fell through to the camera bucket.
    expect(codecForType(DeviceType.SMART_TRACK_LINK)).toBe("tracker");
    expect(codecForType(DeviceType.SMART_TRACK_CARD)).toBe("tracker");
    expect(codecForType(DeviceType.TRACKER_87B4)).toBe("tracker");
    expect(codecForType(DeviceType.TRACKER_87B5)).toBe("tracker");
    // model path: the reporter's records (T87B0-V SmartTrack Link, T87B2 SmartTrack Card). The "-V"
    // suffix exercises the prefix match, and these must NOT fall into the generic `/^T8/` camera arm.
    expect(classify({ model: "T87B0-V" })).toBe("tracker");
    expect(classify({ model: "T87B2" })).toBe("tracker");
    // model wins over a colliding/absent security device_type, same guarantee as the display line.
    expect(classify({ model: "T87B0-V", deviceType: 9 })).toBe("tracker");
    // A tracker gets ONLY the universal `info` — no video/snapshot/motion/camera entities.
    expect(resolveDevice({ model: "T87B0-V", deviceType: DeviceType.SMART_TRACK_LINK }).capabilities).toEqual(["info"]);
    // Regression guard: a real camera (CAMERA2, device_type 9) still classifies as camera.
    expect(classify({ model: "T8114", deviceType: 9 })).toBe("camera");
  });
});

describe("resolveDevice — codec + detection", () => {
  it("gives the mains T8423 floodlight its light from the description and no battery", () => {
    const r = resolveDevice({ model: "T8423", deviceType: 37, things: described("T8423", "spotlight_switch") });
    expect(r.codec).toBe("camera");
    expect(r.name).toBe("T8423");
    expect(r.capabilities).toEqual(expect.arrayContaining(["light", "video", "motion"]));
    expect(r.capabilities).not.toContain("battery");
  });

  it("grants battery to a cell camera whose description lists battery_value, before it reports 1101", () => {
    expect(resolveDevice({ model: "T8162", things: described("T8162", "battery_value") }).capabilities).toContain(
      "battery",
    );
    // No 1101 and no battery_value in the description → no battery.
    expect(resolveDevice({ model: "T8162" }).capabilities).not.toContain("battery");
  });

  it("an unknown model still classifies by device_type with baseline caps", () => {
    const r = resolveDevice({ deviceType: 9, model: "T8XYZ" }); // some camera, no row
    expect(r.codec).toBe("camera");
    expect(r.source).toBe("category");
    expect(r.capabilities).toEqual(expect.arrayContaining(["video", "snapshot", "motion"]));
  });

  it("a totally unknown device infers capabilities from reported params (read-only)", () => {
    // No deviceType, no model — only a reported contact param. Should still light up `contact`.
    const r = resolveDevice({ params: { 1550: "1" } });
    expect(r.source).toBe("inferred");
    expect(r.capabilities).toContain("contact");
    expect(r.properties.some((p) => p.name === "contact")).toBe(true);
  });

  it("grants contact to an entry sensor whose description lists sensor_door_status, before it reports 1550", () => {
    const things = described("T8900", "sensor_door_status");
    expect(resolveDevice({ model: "T8900", deviceType: 2, things }).capabilities).toContain("contact");
  });

  it("infers pan_tilt from a SoloCam preset param", () => {
    // SoloCam (T8170/T8171) report the preset params 6090/6091/6092/6210. A stored pan/tilt
    // preset only exists on a device that pans/tilts, so their presence proves the capability
    // with nothing else. Verified on live T8170/T8171 hardware.
    const r = detectCapabilities({ params: { 6090: "0" } }, "camera");
    expect(r).toContain("ptz");
    // A fixed cam that never reports a preset param must NOT gain pan_tilt.
    expect(detectCapabilities({ params: { 6040: "1" } }, "camera")).not.toContain("ptz");
  });

  it("does not advertise a spotlight from the params reported by T8171", () => {
    // Three T8171 units on firmware 1.2.1.6 reported precisely these light-detection params.
    const params = { 1400: "0", 1401: "80", 1403: "1" };
    const things = described("T8171", "nightvision_type");
    const e30 = resolveDevice({ model: "T8171", deviceType: DeviceType.SOLO_CAMERA_E30, params, things });
    expect(e30.capabilities).not.toContain("light");
    const properties = e30.properties.map((p) => p.name);
    for (const name of ["light", "brightness", "spotlightEnabled", "colorTemp"]) {
      expect(properties).not.toContain(name);
    }
    expect(resolveDevice({ model: "T8170", deviceType: 48, params }).capabilities).toContain("light");
    for (const [param, value] of Object.entries(params)) {
      expect(
        resolveDevice({ model: "T8171", deviceType: DeviceType.SOLO_CAMERA_E30, params: { [param]: value }, things })
          .capabilities,
      ).not.toContain("light");
    }
  });

  it("does not advertise a spotlight from the params reported by an Indoor Cam S350 (T8416)", () => {
    const params = { 1400: "0", 1401: "70", 1403: "1", 1410: "100" };
    const things = described("T8416", "nightvision_type");
    const s350 = resolveDevice({ model: "T8416", deviceType: DeviceType.INDOOR_PT_CAMERA_S350, params, things });
    expect(s350.capabilities).not.toContain("light");
    const properties = s350.properties.map((p) => p.name);
    for (const name of ["light", "brightness", "spotlightEnabled", "colorTemp"]) {
      expect(properties).not.toContain(name);
    }
  });

  it("recognizes pan-tilt from its description alone, never from its device type", () => {
    const things = parseThingsList({
      things_list: [{ profile: { product_code: "T0000" }, actions: [{ identifier: "ptz_action_control" }] }],
    }).T0000!;
    const caps = (rec: object) =>
      resolveDevice({ model: "T0000", category: "eufy_security", params: {}, ...rec }).capabilities;
    expect(caps({ deviceType: DeviceType.CAMERA_POE_S4 })).not.toContain("ptz");
    expect(caps({ deviceType: DeviceType.INDOOR_PT_CAMERA })).not.toContain("ptz");
    expect(caps({ things })).toContain("ptz");
  });

  it("a normal solar cam (T8124R) is NOT pan-tilt — the mistaken model hint is gone", () => {
    // T8124R (deviceType 62 = SOLO_CAMERA_SPOTLIGHT_SOLAR) is a FIXED solar cam: it reports no PT param
    // and isn't a PT deviceType. An unfounded `\bT8124R\b` model hint used to grant it ptz anyway;
    // confirmed on a real owned unit that it does not pan/tilt, so the hint was removed.
    expect(resolveDevice({ model: "T8124R", deviceType: 62 }).capabilities).not.toContain("ptz");
  });

  it("guard-mode 'arming' on a camera is standalone-only — a HomeBase owns it, not an attached cam", () => {
    // Standalone: a description listing arming_selected_mode grants it (SoloCam / Indoor cams own their
    // own guard mode), and an evidence match (a cam reporting the guard-mode param 1224) grants it too.
    const armed = described("T8170", "arming_selected_mode");
    expect(resolveDevice({ model: "T8170", things: armed }).capabilities).toContain("arming");
    expect(resolveDevice({ model: "T8172", things: armed }).capabilities).toContain("arming");
    expect(resolveDevice({ model: "T8410", deviceType: 31, things: armed }).capabilities).toContain("arming");
    expect(resolveDevice({ deviceType: 9, params: { 1224: "0" } }).capabilities).toContain("arming");
    expect(
      resolveDevice({
        model: "T8530",
        deviceType: DeviceType.LOCK_8530,
        things: described("T8530", "arming_selected_mode"),
      }).capabilities,
      "the app never arms a lock",
    ).not.toContain("arming");
    // Behind a HomeBase (`parentSn` set): the hub owns guard mode and the app shows it there, not per
    // camera — so the camera must NOT advertise a control it can't answer for. Covers the description
    // AND a mirrored guard-mode param that detection would otherwise re-add.
    expect(resolveDevice({ model: "T8170", things: armed, parentSn: "T8030P0" }).capabilities).not.toContain("arming");
    expect(
      resolveDevice({ model: "T8410", deviceType: 31, things: armed, parentSn: "T8030P0" }).capabilities,
    ).not.toContain("arming");
    expect(resolveDevice({ deviceType: 9, params: { 1224: "0" }, parentSn: "T8030P0" }).capabilities).not.toContain(
      "arming",
    );
    // The HomeBase itself is a station — it always owns arming, parent-ness is irrelevant.
    expect(resolveDevice({ model: "T8030" }).capabilities).toContain("arming");
    expect(resolveDevice({ model: "T8030", parentSn: "T8030P0" }).capabilities).toContain("arming");
  });

  it("'light' is a capability, not a class — a floodlight cam is just camera + light", () => {
    const plain = resolveDevice({ deviceType: 9 });
    const flood = resolveDevice({ model: "T8423", deviceType: 37, things: described("T8423", "spotlight_switch") });
    expect(plain.codec).toBe(flood.codec); // same class
    expect(plain.capabilities).not.toContain("light");
    expect(flood.capabilities).toContain("light");
  });
});

describe("vacuum / clean line (separate Tuya-DP namespace)", () => {
  it("classifies RoboVac T2 codes + category as the vacuum codec", () => {
    expect(classify({ model: "T2351" })).toBe("vacuum");
    expect(classify({ category: "eufy_clean" })).toBe("vacuum");
  });

  it("classifies legacy T1xxx RoboVac codes as vacuum", () => {
    // T1xxx is the pre-T2 RoboVac prefix (e.g. T1250 RoboVac 35C). The classifier must catch
    // the whole range so no T1 code silently lands as a camera.
    expect(classify({ model: "T1250" })).toBe("vacuum");
    expect(classify({ model: "T1999" })).toBe("vacuum"); // any T1xxx → vacuum
  });

  it("vacuum wins even if device_type lands in the security range (ordering guard)", () => {
    // deviceType 9 is a camera in the security enum; a clean/T2 record must NOT be misread as camera.
    expect(classify({ deviceType: 9, category: "eufy_clean", model: "T2080" })).toBe("vacuum");
    expect(classify({ deviceType: 9, model: "T2351" })).toBe("vacuum");
  });

  it("vacuum battery is DP 163, NOT security param 1101", () => {
    const r = resolveDevice({ model: "T2351" });
    expect(r.codec).toBe("vacuum");
    expect(r.capabilities).toEqual(expect.arrayContaining(["vacuum_clean", "suction", "locate"]));
    const battery = r.properties.find((p) => p.name === "battery");
    expect(battery?.paramType).toBe(163); // vacuum namespace
  });

  it("a vacuum device decodes its own DP params", () => {
    const dev = Device.fromRecord("T2351VAC", { model: "T2351", params: { 151: "1", 163: "88" } });
    expect(dev.getProperty("power")?.value).toBe(true);
    expect(dev.getProperty("battery")?.value).toBe(88);
  });

  it("robot mowers get the mower codec, not vacuum (own family) — incl. the …B hardware variants", () => {
    // The app's TuyaP2PMower set (ProductTypeUtils isMowC15/E15/E18), including the `…B` variants that
    // the earlier anchored regex dropped to the vacuum rule.
    for (const m of ["T280B", "T2801", "T2880"]) expect(classify({ model: m })).toBe("mower");
    // a mower must not pick up vacuum capabilities even if its category reads clean-ish.
    const r = resolveDevice({ model: "T2801", category: "eufy_clean" });
    expect(r.codec).toBe("mower");
    expect(r.capabilities).not.toContain("vacuum_clean");
    // T2881 is in the V6 clean catalog but has NO mower predicate — it stays a vacuum, not a mower.
    expect(classify({ model: "T2881" })).toBe("vacuum");
    // a neighbouring T2 code is still a vacuum.
    expect(classify({ model: "T2262" })).toBe("vacuum");
  });
});

describe("encoded params decode to structured values", () => {
  it("base64+json param (privacyparam) decodes to an object", () => {
    expect(SECURITY_PARAMS[1295].encoding).toBe("base64+json");
    const dev = Device.fromRecord("cam", {
      deviceType: 9,
      model: "T8124R",
      params: { 1295: "eyJwb2ludHMiOltdfQ==" }, // {"points":[]}
    });
    const v = dev.getProperty(SECURITY_PARAMS[1295].name)?.value;
    expect(v).toEqual({ points: [] });
  });

  it("plain-json param decodes; a base64-looking plain string does NOT (no false decode)", () => {
    // 1710 is json-encoded
    expect(SECURITY_PARAMS[1710].encoding).toBe("json");
    // 1217 deviceName is plain text "Doorbell" — must NOT be flagged as encoded
    expect(SECURITY_PARAMS[1217].encoding).toBeUndefined();
  });
});

describe("doorbell — confirmed against real T8214", () => {
  it("uses the real 1702-1719 ids (mega), not the stale 2015/2022/1306 guesses", () => {
    const r = resolveDevice({
      model: "T8214",
      deviceType: 5,
      things: described("T8214", "notification_ring_onoff", "device_chime_hb_alert_switch"),
    });
    expect(r.capabilities).toContain("doorbell");
    const chime = r.properties.find((p) => p.name === "chimeSwitch");
    expect(chime?.paramType).toBe(1702);
    // the stale ids must NOT be in the doorbell schema anymore
    expect(r.properties.some((p) => [2015, 2022, 1306].includes(p.paramType))).toBe(false);
  });

  it("types the wired T8200 as a doorbell, not a plain camera, and claims no battery", () => {
    const r = resolveDevice({ model: "T8200", deviceType: 5, things: described("T8200", "notification_ring_onoff") });
    expect(r.capabilities).toContain("doorbell");
    // Mains-powered: nothing may hand it a battery it does not have.
    expect(r.capabilities).not.toContain("battery");
  });

  it("types the T90S0 smoke alarm as a smoke sensor, not a camera", () => {
    const r = resolveDevice({ model: "T90S0", name: "Hallway", things: described("T90S0", "sensor_smoke_status") });
    expect(r.codec).toBe("sensor");
    expect(r.capabilities).toContain("smoke");
    expect(r.capabilities).not.toContain("camera");
    expect(r.capabilities).not.toContain("video");
  });

  it("types the battery T8213 as a doorbell", () => {
    const r = resolveDevice({
      model: "T8213",
      deviceType: 91,
      things: described("T8213", "notification_ring_onoff", "battery_value"),
    });
    expect(r.capabilities).toContain("doorbell");
    expect(r.capabilities).toContain("battery");
  });

  it.each([
    ["T8224", 95],
    ["T8223", 96],
  ])("types the Video Doorbell C30/C31 (%s) as a doorbell", (model, deviceType) => {
    expect(
      resolveDevice({ model, deviceType, things: described(model, "notification_ring_onoff") }).capabilities,
    ).toContain("doorbell");
  });

  it("marks each manifest property with whether the device has reported it", () => {
    const r = resolveDevice({ model: "T8113", deviceType: 1, params: { 1101: "80" } });
    const spec = (name: string) => r.properties.find((p) => p.name === name);
    expect(spec("battery")?.reported).toBe(true);
    expect(spec("soloSensitivity")?.reported).toBe(false);
    expect(spec("solarIntensity")?.reported).toBe(false);
  });

  it("flips a property to reported once a fresher record carries its param", () => {
    const dev = Device.fromRecord("T8113R", { model: "T8113", deviceType: 1, params: { 1101: "80" } });
    expect(dev.properties.find((p) => p.name === "solarIntensity")?.reported).toBe(false);
    dev.reresolve({ model: "T8113", deviceType: 1, params: { 1101: "80", 1309: "3" } });
    expect(dev.properties.find((p) => p.name === "solarIntensity")?.reported).toBe(true);
  });

  it("flags a realtime member reported only once its value arrives, keeping its getter before that", () => {
    const record = { model: "T8L02", category: "eufy_life", params: {} };
    const dev = Device.fromRecord("T8L02R", record);
    expect(dev.properties.find((p) => p.name === "lightPower")?.reported).toBe(false);
    dev.bindActions(
      { codec: "light", model: "T8L02", category: "eufy_life", channel: 0, paramIds: new Set<number>() },
      { dispatch: async () => {} },
    );
    expect("power" in (dev.smartLight?.() ?? {})).toBe(true);
  });

  it.each([5, 7, 16, 91, 93, 94])("never types a record as a doorbell from its deviceType %i alone", (t) => {
    expect(resolveDevice({ model: "T8299", deviceType: t }).capabilities).not.toContain("doorbell");
  });

  it("types the T8210C variant as a doorbell, like the T8210", () => {
    const r = resolveDevice({ model: "T8210C", deviceType: 7, things: described("T8210C", "notification_ring_onoff") });
    expect(r.capabilities).toContain("doorbell");
  });

  it("decodes real doorbell param values (chime on, ringtone vol 80, notification JSON)", () => {
    const dev = Device.fromRecord("T8214DB", {
      model: "T8214",
      deviceType: 5,
      params: { 1702: "1", 1708: "80", 1710: '{"notification_ring_onoff":1}' },
      things: described("T8214", "notification_ring_onoff", "device_chime_hb_alert_switch"),
    });
    expect(dev.getProperty("chimeSwitch")?.value).toBe(true);
    expect(dev.getProperty("ringtoneVolume")?.value).toBe(80);
    // notificationMode is json-encoded → decoded to a structured object
    expect(dev.getProperty("notificationMode")?.value).toMatchObject({ notification_ring_onoff: 1 });
  });
});

describe("video lock — confirmed against real T8530", () => {
  it("gives the video lock T8530 a camera beside its lock codec", () => {
    const r = resolveDevice({ model: "T8530", deviceType: DeviceType.LOCK_8530, parentSn: "T8030P0000000000" });
    expect(r.codec).toBe("lock");
    expect(r.capabilities).toContain("lock");
    expect(r.capabilities).toContain("camera");
    // The camera follows the device type, not the model code.
    expect(resolveDevice({ deviceType: DeviceType.LOCK_8530 }).capabilities).toContain("camera");
  });

  it("types the T8530 as a doorbell, whose button press arrives as PRESS_DOORBELL", () => {
    const things = described("T8530", "quickresponse_show_config");
    const r = resolveDevice({ model: "T8530", deviceType: DeviceType.LOCK_8530, parentSn: "T8030P0000000000", things });
    expect(r.capabilities).toContain("doorbell");
  });

  it("does not type the T8531 as a doorbell from its quick-response list", () => {
    const things = described("T8531", "quickresponse_show_config");
    expect(resolveDevice({ model: "T8531", deviceType: 0, things }).capabilities).not.toContain("doorbell");
  });
});

describe("Device — state + graceful unknown params", () => {
  const rec: CloudRecord = { deviceType: 9, model: "T8114", params: {} };

  it("coerces known params into named, typed properties", () => {
    const dev = Device.fromRecord("T8000P0000000000", { ...rec, params: { 1101: "57", 1011: "1" } });
    expect(dev.has("battery")).toBe(true);
    expect(dev.getProperty("battery")?.value).toBe(57); // number coercion
    expect(dev.getProperty("motionDetection")?.value).toBe(true); // bool coercion
  });

  it("retains unrecognised params as unknown_<paramType> passthrough (never dropped)", () => {
    const dev = Device.fromRecord("T8000P0000000000", { ...rec, params: { 999999: "raw-value" } });
    const key = `${UNKNOWN_PARAM_PREFIX}999999`;
    expect(dev.getProperty(key)?.value).toBe("raw-value");
  });

  it("applyParams reports only changed properties", () => {
    const dev = Device.fromRecord("sn", { ...rec, params: { 1101: "50" } });
    expect(dev.applyParams({ 1101: "50" })).toEqual([]); // unchanged
    expect(dev.applyParams({ 1101: "60" })).toEqual(["battery"]); // changed
  });

  it("a decoded object whose keys come back reordered is NOT flagged as changed (no flap)", () => {
    // 1295 is base64+json → decodes to an object. Same content, different key order across two
    // pushes must read as unchanged (a JSON.stringify compare would flap; structuralEqual doesn't).
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
    const dev = Device.fromRecord("cam", {
      deviceType: 9,
      model: "T8124R",
      params: { 1295: b64({ a: 1, b: 2 }) },
    });
    expect(dev.applyParams({ 1295: b64({ b: 2, a: 1 }) })).toEqual([]); // reordered keys → unchanged
    expect(dev.applyParams({ 1295: b64({ a: 1, b: 3 }) })).toEqual([SECURITY_PARAMS[1295].name]); // real change
  });
});

describe("param dictionary — full real-device coverage", () => {
  it("has the verified anchors with correct names", () => {
    expect(SECURITY_PARAMS[1101].name).toBe("battery");
    expect(SECURITY_PARAMS[1550].name).toBe("contact");
    expect(SECURITY_PARAMS[1141].name).toBe("rssi");
  });

  it("covers the real security param space (150+ ids, membership is the observation)", () => {
    const ids = Object.keys(SECURITY_PARAMS);
    expect(ids.length).toBeGreaterThan(150);
  });

  it("namespaces are separate — clean DP 163 = battery", () => {
    expect(VACUUM_DP.BATTERY).toBe(163);
    expect(CLEAN_PARAMS[VACUUM_DP.BATTERY].name).toBe("battery");
    expect(paramDef("security", VACUUM_DP.BATTERY)).toBeUndefined(); // 163 is not a security id
    expect(paramDef("clean", 1101)).toBeUndefined(); // 1101 is not a clean id
  });

  it("a curated camera property takes precedence over its generic dictionary name", () => {
    const def = SECURITY_PARAMS[1045];
    expect(def).toBeDefined();
    const dev = Device.fromRecord("cam", {
      deviceType: 9,
      model: "T8124R",
      parentSn: "T8010P0000000000",
      params: { 1045: "1" },
      things: parseThingsList({
        things_list: [
          {
            profile: { product_code: "T8124R" },
            properties: ["led_on_off"].map((identifier) => ({ identifier })),
          },
        ],
      }).T8124R,
    });
    expect(dev.getProperty("statusLed")?.value).toBe(true);
    expect(dev.getProperty(def.name)).toBeUndefined();
    expect(dev.getProperty(`unknown_1045`)).toBeUndefined();
  });
});

describe("inspectParams — enrichment export", () => {
  const rep = inspectParams(
    {
      model: "T8214",
      deviceType: 5,
      things: described("T8214", "notification_ring_onoff", "device_chime_hb_alert_switch"),
      params: { 1702: "1", 1101: "77", 987654: "raw" },
    },
    "T8214SN",
  );

  it("cross-references known params and flags unknown ones", () => {
    const chime = rep.params.find((p) => p.paramType === 1702);
    expect(chime?.known).toBe(true);
    expect(chime?.name).toBe("chimeSwitch");
    const unknown = rep.params.find((p) => p.paramType === 987654);
    expect(unknown?.known).toBe(false);
    expect(rep.counts.unknown).toBe(1);
  });

  it("emits dictionary snippets for the unknown params", () => {
    expect(rep.dictionarySnippet).toContain("987654");
    expect(rep.dictionarySnippet).toContain("reported by T8214");
  });
});

describe("mergeProperties — shared props dedupe across capabilities", () => {
  it("collapses repeated props first-wins", () => {
    const props = mergeProperties(["lock", "battery"]); // both contribute battery
    expect(props.filter((p) => p.name === "battery")).toHaveLength(1);
  });

  it("detectCapabilities gates camera extras on the camera codec", () => {
    expect(detectCapabilities({ params: { 1550: "1" } }, "sensor")).not.toContain("video");
    expect(detectCapabilities({ model: "cam" }, "camera")).toContain("video");
  });

  it("resolves camera alarm output from the description's set_alarm_type, not from EAS evidence", () => {
    const camera = {
      model: "T8114",
      deviceType: DeviceType.CAMERA2,
      parentSn: "T8010P0000000000",
      params: { 1015: "0" },
    };
    expect(resolveDevice(camera).capabilities).not.toContain("siren");
    const things = parseThingsList({
      things_list: [{ profile: { product_code: "T8114" }, properties: [{ identifier: "set_alarm_type" }] }],
    }).T8114;
    expect(resolveDevice({ ...camera, things }).capabilities).toContain("siren");
  });

  /** Camera audio and HomeBase siren schemas retain their independently evidenced members. */
  it("honours per-member `available` through resolveDevice — a hub omits camera-only audio props", () => {
    const camNames = resolveDevice({
      deviceType: 9,
      model: "T8114",
      params: { 1240: "1", 1241: "1" },
      things: parseThingsList({
        things_list: [
          {
            profile: { product_code: "T8114" },
            properties: ["microphone_on_off", "speaker_on_off", "speaker_volume", "audio_recording_on_off"].map(
              (identifier) => ({ identifier }),
            ),
          },
        ],
      }).T8114,
    }).properties.map((p) => p.name);
    expect(camNames).toEqual(expect.arrayContaining(["microphone", "speaker", "speakerVolume", "audioRecording"]));
    expect(camNames).not.toContain("hubAlarmTone");

    const hubNames = resolveDevice({
      model: "T8030",
      deviceType: DeviceType.HB3,
      params: { 1281: "1" },
    }).properties.map((p) => p.name);
    expect(hubNames).toContain("hubAlarmTone");
    for (const cameraOnly of ["microphone", "speaker", "speakerVolume", "audioRecording"]) {
      expect(hubNames).not.toContain(cameraOnly);
    }
  });

  /** A product whose description lists `power_manager_mode` with `modes` as `[value, desc, associatedValue]`. */
  const describedModes = (model: string, modes: [string, string, string][]) =>
    parseThingsList({
      things_list: [
        {
          profile: { product_code: model },
          properties: [
            {
              identifier: "power_manager_mode",
              access_mode: "RW",
              data_type: {
                type: "ienum",
                specs: { eunmList: modes.map(([value, desc, associatedValue]) => ({ value, desc, associatedValue })) },
              },
            },
          ],
        },
      ],
    })[model];
  const THREE_MODE: [string, string, string][] = [
    ["0", "OPTIMAL_BATTERY_LIFE", "0"],
    ["1", "OPTIMAL_SURVEILLANCE", "1"],
    ["3", "CUSTOMIZE_RECORDING", "2"],
  ];
  const workingModeSpec = (model: string, things = describedModes(model, THREE_MODE)) =>
    resolveDevice({ deviceType: 9, model, params: { 1246: "0", 1101: "50" }, things }).properties.find(
      (p) => p.name === "workingMode",
    );

  it("stamps the workingMode domain the product's description lists, labelled as it names them", () => {
    expect(workingModeSpec("T8114")?.enumValues).toEqual({
      0: "OPTIMAL_BATTERY_LIFE",
      1: "OPTIMAL_SURVEILLANCE",
      3: "CUSTOMIZE_RECORDING",
    });
    expect(workingModeSpec("T8114")?.kind).toBe("enum");
    const doorbell = describedModes("T8214", [...THREE_MODE, ["2", "BALANCE_SURVEILLANCE", "0"]]);
    expect(Object.keys(workingModeSpec("T8214", doorbell)?.enumValues ?? {})).toEqual(["0", "1", "2", "3"]);
  });

  it("publishes no workingMode where the description lists no power_manager_mode", () => {
    const things = parseThingsList({ things_list: [{ profile: { product_code: "T8419" }, properties: [] }] }).T8419;
    expect(workingModeSpec("T8419", things)).toBeUndefined();
  });

  it("describe() reports the same workingMode domain as the property schema", () => {
    const things = describedModes("T8114", THREE_MODE);
    const dev = Device.fromRecord("T8114P0000000000", { model: "T8114", params: { 1246: "0", 1101: "50" }, things });
    dev.bindActions(
      { channel: 0, codec: "camera", model: "T8114", deviceType: 9, paramIds: new Set([1246, 1101]), things },
      { dispatch: async () => {} },
    );
    const read = dev
      .describe()
      .details.flatMap((c) => c.reads)
      .find((r) => r.accessor === "workingMode");
    expect(read?.kind).toBe("enum");
    expect(read?.labels).toEqual({
      "0": "OPTIMAL_BATTERY_LIFE",
      "1": "OPTIMAL_SURVEILLANCE",
      "3": "CUSTOMIZE_RECORDING",
    });
  });

  it("reresolve adopts a changed manifest even when no capability was gained", () => {
    // A Tuya vacuum's rssi read is gated on DP 134 being reported — absent until the device reports
    // it. Switching from no-DP to DP-reported changes the manifest (rssi appears) without changing
    // the capability set (vacuum_clean was already detected via codec).
    const dev = Device.fromRecord("VAC", { model: "T2266", category: "eufy_home_tuya", params: {} });
    expect(dev.properties.map((p) => p.name)).not.toContain("rssi");

    const gained = dev.reresolve({ model: "T2266", category: "eufy_home_tuya", params: { 134: "-52" } });

    expect(gained).toEqual([]); // capability set unchanged…
    expect(dev.properties.map((p) => p.name)).toContain("rssi"); // …but the manifest was still adopted
  });
});
