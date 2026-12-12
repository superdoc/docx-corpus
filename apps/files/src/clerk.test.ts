import { beforeAll, describe, expect, test } from "bun:test";
import { createClerkAuth } from "./clerk";

const PUBLISHABLE_KEY = `pk_live_${btoa("clerk.docxcorp.us$")}`;
const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

let keys: CryptoKeyPair;
let publicPem: string;

beforeAll(async () => {
  keys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString(
    "base64",
  );
  publicPem = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)?.join("\n")}\n-----END PUBLIC KEY-----`;
});

async function sessionToken(claims: Record<string, unknown> = {}, signer = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "RS256", typ: "JWT", kid: "ins_test", cat: SESSION_TOKEN_CATEGORY });
  const payload = encode({
    sub: "user_123",
    sid: "sess_123",
    azp: "https://docxcorp.us",
    iss: "https://clerk.docxcorp.us",
    iat: now,
    nbf: now - 5,
    exp: now + 60,
    ...claims,
  });
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signer,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${Buffer.from(signature).toString("base64url")}`;
}

function authenticate(headers: Record<string, string>) {
  const clerk = createClerkAuth({
    secretKey: "sk_live_test",
    publishableKey: PUBLISHABLE_KEY,
    jwtKey: publicPem,
  });
  return clerk.authenticate(new Request("https://docxcorp.us/keys/api/account", { headers }));
}

describe("createClerkAuth().authenticate", () => {
  test("returns the user of a valid session token", async () => {
    const token = await sessionToken();
    expect(await authenticate({ Authorization: `Bearer ${token}` })).toBe("user_123");
  });

  test("accepts tokens minted on www.docxcorp.us", async () => {
    const token = await sessionToken({ azp: "https://www.docxcorp.us" });
    expect(await authenticate({ Authorization: `Bearer ${token}` })).toBe("user_123");
  });

  test("rejects a token minted for another site", async () => {
    const token = await sessionToken({ azp: "https://example.com" });
    expect(await authenticate({ Authorization: `Bearer ${token}` })).toBeNull();
  });

  test("rejects an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await sessionToken({ iat: now - 600, nbf: now - 600, exp: now - 300 });
    expect(await authenticate({ Authorization: `Bearer ${token}` })).toBeNull();
  });

  test("rejects a token signed with another key", async () => {
    const other = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const token = await sessionToken({}, other.privateKey);
    expect(await authenticate({ Authorization: `Bearer ${token}` })).toBeNull();
  });

  test("ignores session cookies and needs the Bearer token", async () => {
    const token = await sessionToken();
    expect(await authenticate({ Cookie: `__session=${token}; __client_uat=1` })).toBeNull();
  });
});
