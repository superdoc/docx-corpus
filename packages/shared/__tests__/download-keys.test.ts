import { describe, expect, test } from "bun:test";
import {
  bearerToken,
  generateKey,
  hashKey,
  importSigningKey,
  keyPrefix,
  SIGNED_URL_TTL_SECONDS,
  signDocumentQuery,
  verifyDocumentQuery,
} from "../download-keys";

const ID = "5078747afec134839ca5009f296730a89e0c877e9d00085186a7c6c307ce784c";
const NOW = 1_800_000_000;

describe("keys", () => {
  test("a generated key has its prefix inside it", () => {
    const { key, prefix } = generateKey();
    expect(key).toMatch(/^dxc_[0-9a-f]{12}_[0-9a-f]{48}$/);
    expect(keyPrefix(key)).toBe(prefix);
  });

  test("keys don't repeat", () => {
    const keys = new Set(Array.from({ length: 100 }, () => generateKey().key));
    expect(keys.size).toBe(100);
  });

  test("keyPrefix rejects anything that isn't a key", () => {
    const { key } = generateKey();
    for (const value of ["", "dxc_", key.toUpperCase(), `${key}0`, key.slice(0, -1), ` ${key}`]) {
      expect(keyPrefix(value)).toBeNull();
    }
  });

  test("hashKey is the hex SHA-256 of the key", async () => {
    expect(await hashKey("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("bearerToken reads only the Bearer scheme", () => {
    expect(bearerToken("Bearer abc")).toBe("abc");
    expect(bearerToken("bearer  abc ")).toBe("abc");
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken("Bearer a b")).toBeNull();
    expect(bearerToken(null)).toBeNull();
  });
});

describe("signed document URLs", () => {
  async function signed(exp = NOW + SIGNED_URL_TTL_SECONDS, kid = "0123456789ab") {
    const key = await importSigningKey("secret");
    return { key, params: new URLSearchParams(await signDocumentQuery(key, ID, exp, kid)) };
  }

  test("a fresh signature verifies and names the key", async () => {
    const { key, params } = await signed();
    expect([...params.keys()]).toEqual(["exp", "kid", "sig"]);
    expect(await verifyDocumentQuery(key, ID, params, NOW)).toEqual({
      ok: true,
      kid: "0123456789ab",
    });
  });

  test("an expired signature is expired", async () => {
    const { key, params } = await signed(NOW);
    expect(await verifyDocumentQuery(key, ID, params, NOW)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  test("a changed expiry, key, document or secret is invalid", async () => {
    const { key, params } = await signed();
    const tampered = (name: string, value: string) => {
      const copy = new URLSearchParams(params);
      copy.set(name, value);
      return copy;
    };
    const otherSecret = await importSigningKey("other");
    const otherId = ID.replace(/^5/, "6");
    const exp = String(NOW + SIGNED_URL_TTL_SECONDS + 1);
    const cases: [CryptoKey, string, URLSearchParams][] = [
      [key, ID, tampered("exp", exp)],
      [key, ID, tampered("kid", "0123456789ac")],
      [key, ID, tampered("sig", `${params.get("sig")?.slice(0, -1)}A`)],
      [key, ID, tampered("sig", "")],
      [key, ID, tampered("kid", "../x")],
      [key, otherId, params],
      [otherSecret, ID, params],
    ];
    for (const [secret, id, query] of cases) {
      expect(await verifyDocumentQuery(secret, id, query, NOW)).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
  });

  test("an expiry further out than a manifest's lifetime is invalid", async () => {
    const { key, params } = await signed(NOW + SIGNED_URL_TTL_SECONDS + 3600);
    expect(await verifyDocumentQuery(key, ID, params, NOW)).toEqual({
      ok: false,
      reason: "invalid",
    });
  });
});
