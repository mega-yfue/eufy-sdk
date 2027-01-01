import { createDecipheriv, createECDH } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { encryptLoginPassword, P256, SERVER_STATIC_PUBLIC_KEY_HEX } from "../crypto.js";

/** A synthetic client scalar, pinned so the spec can recompute the one-shot ECDH the login runs. */
const CLIENT_SCALAR = Buffer.from("11".repeat(32), "hex");

vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  return {
    ...real,
    createECDH: (curve: string) => {
      const ecdh = real.createECDH(curve);
      ecdh.generateKeys = (() => {
        ecdh.setPrivateKey(CLIENT_SCALAR);
        return ecdh.getPublicKey();
      }) as typeof ecdh.generateKeys;
      return ecdh;
    },
  };
});

describe("encryptLoginPassword", () => {
  it("seals the password AES-256-CBC under the ECDH secret with the server's static key, IV its first 16 bytes", () => {
    const password = "pâté-Ünïcødé-🔐";
    const client = createECDH(P256);
    client.setPrivateKey(CLIENT_SCALAR);
    const secret = client.computeSecret(Buffer.from(SERVER_STATIC_PUBLIC_KEY_HEX, "hex"));

    const { clientPublicKeyHex, encryptedPassword } = encryptLoginPassword(password);

    expect(clientPublicKeyHex).toBe(client.getPublicKey("hex", "uncompressed"));
    const decipher = createDecipheriv("aes-256-cbc", secret, secret.subarray(0, 16));
    const plain = Buffer.concat([decipher.update(encryptedPassword, "base64"), decipher.final()]);
    expect(plain.toString("utf-8")).toBe(password);
  });
});
