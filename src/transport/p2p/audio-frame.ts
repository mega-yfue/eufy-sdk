import { createDecipheriv } from "node:crypto";
import type { LiveAudioFrame } from "../../core/contracts.js";
import { VIDEO_GCM_AAD } from "./video.js";
import type { P2PDataFrameHeader } from "./codec.js";

export const CMD_AUDIO_FRAME = 1301;
/** Length of the audio frame header before the payload. */
export const AUDIO_HEADER_LEN = 0x10;
/** Byte offset of the codec id between the frame-size and frame-number fields. */
export const AUDIO_TYPE_OFFSET = 0x05;
/** Device clock in Unix ms (u64 LE), the video header's clock, as the app reads it. */
export const AUDIO_TIMESTAMP_OFFSET = 0x08;

/**
 * Codec ids the station puts at {@link AUDIO_TYPE_OFFSET}, as the v6 app maps them
 * (`AudioReader.AAC_LC = 0`, `G711A = 2`, `AAC_ELD = 7`).
 *
 * The app's `PCM_SILENCE = -1` is absent on purpose: it is not a wire value. The app injects it
 * itself when a stream produces no audio at all, to feed its decoder silence.
 */
export const AUDIO_CODECS: Readonly<Record<number, LiveAudioFrame["codec"]>> = {
  0: "aac-lc",
  2: "g711a",
  7: "aac-eld",
};

/**
 * AudioSpecificConfig (ISO/IEC 14496-3) of a station's `aac-eld` audio, which the station does not send: an
 * `aac-eld` frame carries one raw access unit with no transport framing.
 *
 * Fields: audio object type 39 (ER AAC-ELD), 16 kHz, mono, 480-sample frames, no LD-SBR. These are the bytes the
 * v6 app's native AAC decoders (`AudioFDKDecode`, and the RTC player's `WebRtcAAC_DecoderCreateELD`) configure
 * libfdk with for raw ELD access units.
 */
export const AAC_ELD_AUDIO_SPECIFIC_CONFIG = Buffer.from("f8f03000", "hex");

/** Start of a sealed audio frame's 12-byte GCM nonce; its 16-byte GCM tag runs from the header to here. */
const AUDIO_NONCE_START = 32;
/** Start of a sealed audio frame's ciphertext. */
const AUDIO_BODY_START = 44;

/**
 * Whether an audio frame is sealed: after its header, a 16-byte GCM tag and a 12-byte nonce precede the
 * `u32@0` bytes its header declares, where a frame in the clear carries those bytes straight after the header.
 * A stream whose keyframes wrap their media key in an ECIES envelope seals its audio this way.
 */
export function isSealedAudio(frame: Buffer): boolean {
  return frame.length >= AUDIO_BODY_START && frame.length >= AUDIO_BODY_START + frame.readUInt32LE(0);
}

/**
 * The payload of a sealed audio frame ({@link isSealedAudio}), opened with AES-256-GCM under `mediaKey`, the
 * media key of the keyframe before it, with the video frames' AAD. Answers `undefined` for a frame that is not
 * sealed or does not authenticate under that key.
 */
export function openSealedAudio(frame: Buffer, mediaKey: Buffer): Buffer | undefined {
  return isSealedAudio(frame) ? openGcm(frame, mediaKey, AUDIO_BODY_START + frame.readUInt32LE(0)) : undefined;
}

function openGcm(frame: Buffer, mediaKey: Buffer, end: number): Buffer | undefined {
  try {
    const decipher = createDecipheriv("aes-256-gcm", mediaKey, frame.subarray(AUDIO_NONCE_START, AUDIO_BODY_START));
    decipher.setAAD(VIDEO_GCM_AAD);
    decipher.setAuthTag(frame.subarray(AUDIO_HEADER_LEN, AUDIO_NONCE_START));
    return Buffer.concat([decipher.update(frame.subarray(AUDIO_BODY_START, end)), decipher.final()]);
  } catch {
    return undefined;
  }
}

/** Byte 15 of the P2P frame header on the audio of the app's floodlight layout. */
const FLOODLIGHT_AUDIO_LAYOUT = 3;

/**
 * The codec id ({@link AUDIO_CODECS}) and bytes of a live audio frame, read from its P2P frame header the way the
 * v6 app's receiver does, in its order:
 *
 * - header byte 15 = 3, the floodlight layout: byte 10 names the codec, 1 G.711 A-law and 2 AAC-LC; any other
 *   value carries no audio.
 * - byte 10 = 8 or 9: sealed under `mediaKey`, the media key of the latest keyframe. A 16-byte GCM tag and a
 *   12-byte nonce follow the 16-byte header and the ciphertext runs to the end of the frame.
 * - byte 10 = 4 or 5 with byte 13 >= 2: end-to-end sealed, which the app opens only in history playback, so
 *   live carries no audio for it.
 * - otherwise in the clear: byte 10 = 0 carries no audio, 1 is AAC-LC whatever the codec byte says, and any
 *   other value takes the codec byte.
 *
 * Bytes in the clear are the `u32@0` bytes after the header. Answers `undefined` for a frame with no audio,
 * one shorter than its header, or a sealed one that does not open.
 */
export function readAudioFrame(
  header: Pick<P2PDataFrameHeader, "version" | "signCode" | "layout">,
  frame: Buffer,
  mediaKey: Buffer | undefined,
): { codecId: number; data: Buffer } | undefined {
  if (frame.length < AUDIO_HEADER_LEN) return undefined;
  const { version, signCode, layout } = header;
  const clear = () => frame.subarray(AUDIO_HEADER_LEN, AUDIO_HEADER_LEN + frame.readUInt32LE(0));
  if (layout === FLOODLIGHT_AUDIO_LAYOUT) {
    const codecId = version === 1 ? 2 : version === 2 ? 0 : undefined;
    return codecId === undefined ? undefined : { codecId, data: clear() };
  }
  if ((version & 0xfe) === 8) {
    const data = mediaKey && frame.length >= AUDIO_BODY_START ? openGcm(frame, mediaKey, frame.length) : undefined;
    return data && { codecId: frame[AUDIO_TYPE_OFFSET]!, data };
  }
  if ((version & 0xfe) === 4 && signCode >= 2) return undefined;
  if (version === 0) return undefined;
  return { codecId: version === 1 ? 0 : frame[AUDIO_TYPE_OFFSET]!, data: clear() };
}
