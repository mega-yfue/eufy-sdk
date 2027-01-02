# Pan-tilt-zoom (PTZ)

Cameras that pan, tilt, and zoom expose a `ptz()` accessor. Like every capability accessor it is
`undefined` on a device that lacks it (or on an unbound model), so call it with `?.` — or check
`dev.has("ptz")` first.

```ts
const ptz = dev.ptz?.();
if (!ptz) throw new Error("not a PTZ camera");
```

## Move & zoom

Movement is **command-driven** — the camera has no "go to angle X" write; it steps in a direction.

```ts
import { PtzDirection } from "@mega-yfue/eufy-sdk";

await ptz.rotate?.(PtzDirection.left, 1.0); // step in a direction (optional zoom factor)
await ptz.left(); // shorthands: left / right / up / down
await ptz.up?.();
await ptz.rotate360?.(); // full 360° pan (room scan), on models with a captured 360 button

await ptz.zoom?.(2); // digital zoom to a factor (no movement)
await ptz.zoom?.(1); // back to the full wide view
```

`PtzDirection` is exported from the package — pass the named member so the choices autocomplete and
can't drift.

`left` and `right` are on every camera with `ptz`. The rest is optional: a dog camera without a product description
pans only, so `rotate`, `up`, `down`, `setRotationSpeed` and `preset` are `undefined` on it. `dev.has("ptz")` is true
there when it reports the motion-tracking param (6016) and is not attached to a HomeBase. At the end of its range the camera
refuses the step, and `left` or `right` rejects with a `CommandResultError` (code `-500` on a T7200).

Zoom is a **dual-lens** feature (a second telephoto camera). `zoom` is therefore present **only on
cameras that have it** — it's `undefined` on a single-lens pan-tilt cam, so call it with `?.` (or check
`if (ptz.zoom)`). This is resolved when the device loads — no wire call. Where the product's description
offers zoom in single view only (T8170, T8170E, T8180, T8416, T8425), `zoom` is present when the device
reports single view (param 6243) or reports no view mode. There's no way to read the
_current_ zoom level at rest; observe changes via the `ptzNotify` event instead.

## Presets

A **preset** is a stored camera position (a slot the camera can snap back to). All preset operations
live under the `preset()` sub-API:

```ts
const preset = ptz.preset?.();
if (!preset) throw new Error("no presets on this camera");

await preset.goto(3); // move to stored preset 3
await preset.save(3); // save the CURRENT position into slot 3 (create or overwrite)
await preset.goto(3); // …then park on it before setting default (see note below)
await preset.setDefault(3); // make preset 3 the home position
await preset.delete(3); // remove preset 3
```

| Method           | What it does                                                                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `goto(id)`       | Move to stored preset `id`.                                                                                                                         |
| `save(id)`       | Save the camera's current position into slot `id` (create/overwrite).                                                                               |
| `setDefault(id)` | Make preset `id` the home position — sets the default to the preset the camera is parked on, so `goto(id)` and let the pan finish first (see note). |
| `delete(id)`     | Remove preset `id`.                                                                                                                                 |
| `list?()`        | List every preset slot, stored or empty (live-only, see below).                                                                                     |
| `image?(id)`     | Fetch preset `id`'s thumbnail (live-only, see below).                                                                                               |

### Only `save` populates a slot — the rest are fire-and-forget

Preset writes get no acknowledgement back, so referencing an **empty** slot is a **silent no-op**:
`goto` / `setDefault` / `delete` on an id that was never `save`d simply do nothing — no
error surfaces. If the id might not exist, check its slot in `list?()` first (see below).

`setDefault(id)` additionally sets the default to the preset the camera is **currently parked on** — so
`goto(id)`, let the pan finish, then `setDefault(id)`. Sent with the camera elsewhere it has no effect.

### The default angle brings the camera back

A camera that pans back by itself after being moved is returning to its "default angle": the camera does it
once the idle time has passed since the last move, and the app sends no trigger. The app turns it on or off on
1700/6093 standalone or 1350/6211 otherwise, sets the idle time on 1700/6094 or 1350/6212 as an index for 10, 20,
40, 60 (default), 120 or 300 s, and saves the current position as the angle on 1700/6092 or 1350/6210; the SDK
sends none of these. `setDefault(id)` writes the default preset slot (1350/6242), a separate setting. Whether
that slot and the default angle are the same position, and whether marking a slot turns the switch on, is unknown.

### Reading presets (live-only)

`list()` and `image()` are request/reply reads, so they are present **only when the device is bound
to a live client** — call them with `?.`:

```ts
const slots = (await ptz.preset?.().list?.()) ?? []; // [{ id, raw }, …], one per slot
const stored = slots.filter((s) => s.raw.enable !== 0); // an empty slot reports enable 0
console.log(stored.map((s) => s.id)); // e.g. [0, 1, 3]

const thumb = await ptz.preset?.().image?.(3); // { index, data } — data is a base64 JPEG
if (thumb) console.log(`${thumb.data.length} bytes`);
```

`list()` returns `{ id, raw }` for **every slot the camera has, empty ones included** (`raw` preserves any
model-specific fields). How many slots there are varies by model: a T8171 reports 8, a T8354 reports 10. `image()`
returns `{ index, data }` with the thumbnail as a base64 JPEG; a very large thumbnail may not come
back over the live channel yet — treat an empty result as "not available".

## Example

<<< @/../examples/04-ptz.ts

Next: [Events](/events) · [Live media](/live-media).
