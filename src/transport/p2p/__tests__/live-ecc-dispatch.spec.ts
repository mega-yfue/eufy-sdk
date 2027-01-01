import { createECDH, randomBytes } from "node:crypto";
import { LiveStream } from "../live-stream.js";
import type { P2PSession } from "../p2p-session.js";
import { STATION_CHUNK_BYTES } from "../video.js";
import { sealBody, wrapEnvelope } from "./ecies-fixtures.js";
import { FakeP2PSession, p2pVideoFrame, START_CODE, LIVE_FRAMES } from "./live-source-fixtures.js";

function camera() {
  const ec = createECDH("prime256v1");
  ec.generateKeys();
  const scalar = ec.getPrivateKey();
  return { privateKey: Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]), publicKey: ec.getPublicKey() };
}

/** Real ECIES envelope + authenticated GCM body, with no account or captured media. */
function encryptedFrame(publicKey: Buffer, mediaKey: Buffer, plain: Buffer, full = false) {
  const header = Buffer.alloc(22);
  header.writeUInt32LE(full ? STATION_CHUNK_BYTES : plain.length, 0);
  header[4] = 1;
  header.writeUInt16LE(1920, 10);
  header.writeUInt16LE(1080, 12);
  const { tag, nonce, ct } = sealBody(mediaKey, plain);
  return {
    commandId: 1300,
    channel: 0,
    signCode: 1,
    data: Buffer.concat([header, wrapEnvelope(mediaKey, publicKey), tag, nonce, ct]),
  };
}

function stream(eccPrivateKey?: Buffer) {
  const session = new FakeP2PSession();
  const legacy = vi.spyOn(session, "decodeVideoFrame");
  const live = new LiveStream(session as unknown as P2PSession, { eccPrivateKey, frames: LIVE_FRAMES });
  const video = vi.fn();
  live.on("video", video);
  live.start();
  return { session, legacy, live, video };
}

describe("authenticated ECC decoder dispatch", () => {
  it("emits the authenticated frame before a truthy legacy decryption can mask it", () => {
    const cam = camera(),
      s = stream(cam.privateKey);
    s.legacy.mockReturnValue(Buffer.alloc(128, 0x7f));
    const plain = Buffer.concat([START_CODE, Buffer.from([0x65, 1, 2, 3])]);
    const frame = encryptedFrame(cam.publicKey, randomBytes(32), plain);
    expect(frame.data.length - plain.length).toBe(179);
    try {
      s.session.push(frame);
      expect(s.video).toHaveBeenCalledOnce();
      expect(s.video.mock.calls[0][0].data).toEqual(plain);
      expect(s.legacy).not.toHaveBeenCalled();
    } finally {
      s.live.stop();
    }
  });

  it("authenticates continuations before assembling a split access unit", () => {
    const cam = camera(),
      s = stream(cam.privateKey),
      mediaKey = randomBytes(32);
    s.legacy.mockReturnValue(Buffer.alloc(128, 0x7f));
    const first = Buffer.concat([START_CODE, Buffer.alloc(STATION_CHUNK_BYTES - 4, 0x65)]);
    const tail = Buffer.from([1, 2, 3]);
    try {
      s.session.push(encryptedFrame(cam.publicKey, mediaKey, first, true));
      expect(s.video).not.toHaveBeenCalled();
      s.session.push(encryptedFrame(cam.publicKey, mediaKey, tail));
      expect(s.video).toHaveBeenCalledOnce();
      expect(s.video.mock.calls[0][0].data).toEqual(Buffer.concat([first, tail]));
      expect(s.legacy).not.toHaveBeenCalled();
    } finally {
      s.live.stop();
    }
  });

  it("preserves legacy session decoding when ECC authentication fails", () => {
    const s = stream(camera().privateKey);
    const fallback = Buffer.concat([START_CODE, Buffer.from([0x65, 7])]);
    s.legacy.mockReturnValue(fallback);
    try {
      s.session.push(encryptedFrame(camera().publicKey, randomBytes(32), Buffer.from("wrong key")));
      expect(s.video.mock.calls[0][0].data).toEqual(fallback);
      expect(s.legacy).toHaveBeenCalledOnce();
    } finally {
      s.live.stop();
    }
  });

  // The router sends the start as a request, after `start()` returns (`P2PLiveStreamPlayer.play` through the queue).
  it.each([
    ["sent at once", undefined],
    ["sent as a later request", (_f: unknown, send: () => void) => Promise.resolve().then(send)],
  ])("decodes with the P-256 key the session's start offered when none is supplied, %s", async (_, request) => {
    const cam = camera();
    const session = new FakeP2PSession() as FakeP2PSession & { mediaEccPrivateKey?: Buffer };
    const send = session.sendFrame.bind(session);
    session.sendFrame = (frame, channel) => {
      send(frame, channel);
      session.mediaEccPrivateKey = cam.privateKey;
    };
    const live = new LiveStream(session as unknown as P2PSession, { channel: 0, frames: LIVE_FRAMES, request });
    const video = vi.fn();
    live.on("video", video);
    live.start();
    await Promise.resolve();
    const plain = Buffer.concat([START_CODE, Buffer.from([0x65, 9])]);
    try {
      session.push(encryptedFrame(cam.publicKey, randomBytes(32), plain));
      expect(video.mock.calls[0][0].data).toEqual(plain);
    } finally {
      live.stop();
    }
  });

  describe("audio on a stream whose keyframes are sealed for a P-256 key", () => {
    const adts = Buffer.from("fff15080021ffc21004900", "hex");

    function sealedAudio(mediaKey: Buffer, payload: Buffer, declared = payload.length) {
      const header = Buffer.alloc(16);
      header.writeUInt32LE(declared, 0);
      const { tag, nonce, ct } = sealBody(mediaKey, payload);
      return { commandId: 1301, channel: 0, version: 8, signCode: 1, data: Buffer.concat([header, tag, nonce, ct]) };
    }

    function plainAudio(
      payload: Buffer,
      head: { version?: number; signCode?: number; layout?: number } = {},
      codecId = 0,
    ) {
      const header = Buffer.alloc(16);
      header.writeUInt32LE(payload.length, 0);
      header[5] = codecId;
      return {
        commandId: 1301,
        channel: 0,
        version: 1,
        signCode: 0,
        layout: 0,
        ...head,
        data: Buffer.concat([header, payload]),
      };
    }

    function listen(eccPrivateKey?: Buffer) {
      const s = stream(eccPrivateKey);
      const audio = vi.fn();
      s.live.on("audio", audio);
      return { ...s, audio };
    }

    it("opens sealed audio under the media key of the keyframe before it", () => {
      const cam = camera(),
        mediaKey = randomBytes(32),
        s = listen(cam.privateKey);
      try {
        s.session.push(encryptedFrame(cam.publicKey, mediaKey, Buffer.concat([START_CODE, Buffer.from([0x65, 1])])));
        s.session.push(sealedAudio(mediaKey, adts));
        expect(s.audio).toHaveBeenCalledOnce();
        expect(s.audio.mock.calls[0][0]).toEqual({ codec: "aac-lc", data: adts, sourceTimestamp: 0 });
      } finally {
        s.live.stop();
      }
    });

    it("drops sealed audio before any keyframe, or under another key, and passes audio in the clear", () => {
      const cam = camera(),
        mediaKey = randomBytes(32),
        s = listen(cam.privateKey);
      try {
        s.session.push(sealedAudio(mediaKey, adts));
        s.session.push(encryptedFrame(cam.publicKey, mediaKey, Buffer.concat([START_CODE, Buffer.from([0x65, 1])])));
        s.session.push(sealedAudio(randomBytes(32), adts));
        s.session.push(plainAudio(adts));
        expect(s.audio).toHaveBeenCalledOnce();
        expect(s.audio.mock.calls[0][0]).toEqual({ codec: "aac-lc", data: adts, sourceTimestamp: 0 });
      } finally {
        s.live.stop();
      }
    });

    it("drops sealed audio on a stream with no ECC key, which has no media key to open it", () => {
      const s = listen();
      try {
        s.session.push(sealedAudio(randomBytes(32), adts));
        expect(s.audio).not.toHaveBeenCalled();
      } finally {
        s.live.stop();
      }
    });

    it("opens audio the header marks sealed whatever its declared length says", () => {
      const cam = camera(),
        mediaKey = randomBytes(32),
        s = listen(cam.privateKey);
      try {
        s.session.push(encryptedFrame(cam.publicKey, mediaKey, Buffer.concat([START_CODE, Buffer.from([0x65, 1])])));
        s.session.push(sealedAudio(mediaKey, adts, adts.length + 64));
        expect(s.audio.mock.calls[0][0]).toEqual({ codec: "aac-lc", data: adts, sourceTimestamp: 0 });
      } finally {
        s.live.stop();
      }
    });

    it.each([
      ["floodlight byte 10 = 1 as G.711 A-law", { layout: 3, version: 1 }, 0, "g711a"],
      ["floodlight byte 10 = 2 as AAC-LC", { layout: 3, version: 2 }, 2, "aac-lc"],
      ["clear byte 10 = 1 as AAC-LC whatever the codec byte", { version: 1 }, 7, "aac-lc"],
      ["clear byte 10 = 2 by the codec byte", { version: 2 }, 2, "g711a"],
    ])("reads %s", (_name, head, codecId, codec) => {
      const s = listen();
      const payload = Buffer.from([1, 2, 3, 4]);
      try {
        s.session.push(plainAudio(payload, head, codecId));
        expect(s.audio.mock.calls[0][0]).toMatchObject({ codec, data: payload });
      } finally {
        s.live.stop();
      }
    });

    it.each([
      ["a floodlight frame whose byte 10 names no codec", { layout: 3, version: 0 }],
      ["an end-to-end sealed frame", { version: 4, signCode: 2 }],
      ["a clear frame with byte 10 = 0", { version: 0 }],
    ])("carries no audio for %s", (_name, head) => {
      const s = listen();
      try {
        s.session.push(plainAudio(adts, head));
        expect(s.audio).not.toHaveBeenCalled();
      } finally {
        s.live.stop();
      }
    });

    it("takes only the declared bytes of a clear frame", () => {
      const s = listen();
      const frame = plainAudio(adts);
      try {
        s.session.push({ ...frame, data: Buffer.concat([frame.data, Buffer.from([0xee, 0xee])]) });
        expect(s.audio.mock.calls[0][0].data).toEqual(adts);
      } finally {
        s.live.stop();
      }
    });
  });

  it.each([true, false])("preserves plaintext fallback with ECC configured=%s", (configured) => {
    const s = stream(configured ? camera().privateKey : undefined);
    s.legacy.mockReturnValue(undefined);
    const frame = p2pVideoFrame({ keyframe: true, nal: Buffer.from([0x65, 8]) });
    try {
      s.session.push(frame);
      expect(s.video.mock.calls[0][0].data).toEqual(frame.data!.subarray(22));
      expect(s.legacy).toHaveBeenCalledOnce();
    } finally {
      s.live.stop();
    }
  });
});
