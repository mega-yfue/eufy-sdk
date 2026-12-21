export * from "./mega-client.js";
export { randomPhoneModel, randomUserAgent } from "./phone-model.js";
export * from "./decodeImageV1.js";
export * from "./decodeImageV2.js";
// A v8 image is opened only through `EufyMega.decodeV8Image` and the owner's vault password; no SDK path hands a
// caller the vault private key, so the key-taking decoder stays internal.
export { isV8Image } from "./decodeImageV8.js";
export type { V8VaultOutcome } from "./decodeImageV8Vault.js";
// The account/region-scoped light-effect catalogue — browse helpers a host calls with the client from
// `eufy.api`. The internal `resolveLightEffect` (used by the MQTT router) is deliberately not re-exported.
export { listLightEffects, listAiSceneRecommendations, type LightEffectSummary } from "./light-catalog.js";
// Anker Solix power-station cloud WIRE client (same-account login + device/site/MQTT reads). It puts
// bytes on the wire (fetch, signed/parsed envelopes), so it lives in the transport/http layer; building
// its records into SolixDevice models is the model layer's `discoverSolixDevices`.
export {
  SolixClient,
  type SolixClientOptions,
  type SolixLoginResult,
  type SolixSession,
  type SolixPersisted,
  type SolixSessionStore,
} from "./solix-client.js";
