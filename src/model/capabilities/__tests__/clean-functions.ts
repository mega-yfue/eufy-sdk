import type { ThingDescription } from "../thing-description.js";

/** A description whose `ecl_support_function` is `functions`, as the JSON string the service states it in. */
export const describing = (functions: object): ThingDescription =>
  ({
    properties: { ecl_support_function: { defaultValue: JSON.stringify(functions) } },
    actions: {},
    events: {},
  }) as unknown as ThingDescription;

/** A description setting every function a clean-line verb is gated on. */
export const ALL_FUNCTIONS = describing({
  deviceHomePage: { baseStationFunction: { mopWash: true, mopDry: true, dustCollection: true } },
  deviceSetting: { eufyLab: { eufyLabSmartFollow: true } },
});
