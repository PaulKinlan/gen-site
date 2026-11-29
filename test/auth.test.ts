import { describe, expect, it } from "vitest";
import {
  DUMMY_PASSWORD_HASH,
  PBKDF2_ITERATIONS,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  generateSessionToken,
  hashPassword,
  isLegacyHash,
  needsRehash,
  sessionIdFromToken,
  timingSafeEqual,
  timingSafeStringEqual,
  verifyPassword,
} from "../src/auth";

const enc = new TextEncoder();

async function legacyHash(password: string) {
  const digest = await crypto.subtle.digest("SHA-512", enc.encode(password));
  return bytesToHex(new Uint8Array(digest));
}

describe("password hashing (PBKDF2 / Web Crypto)", () => {
  it("produces a self-describing salted hash", async () => {
    const hash = await hashPassword("correct horse battery staple");
    const [scheme, algo, iterations, salt, digest] = hash.split("$");
    expect(scheme).toBe("pbkdf2");
    expect(algo).toBe("sha256");
    expect(Number(iterations)).toBe(PBKDF2_ITERATIONS);
    expect(base64ToBytes(salt)).toHaveLength(16);
    expect(base64ToBytes(digest)).toHaveLength(32);
  });

  it("uses a random salt per hash", async () => {
    const a = await hashPassword("same-password");
    const b = await hashPassword("same-password");
    expect(a).not.toBe(b);
  });

  it("verifies the right password and rejects the wrong one", async () => {
    const hash = await hashPassword("s3cret-Password");
    expect(await verifyPassword("s3cret-Password", hash)).toBe(true);
    expect(await verifyPassword("s3cret-password", hash)).toBe(false);
    expect(await verifyPassword("", hash)).toBe(false);
  });

  it("supports lower iteration counts for existing hashes and flags them for rehash", async () => {
    const hash = await hashPassword("pw-123456", 1000);
    expect(await verifyPassword("pw-123456", hash)).toBe(true);
    expect(needsRehash(hash)).toBe(true);
    expect(needsRehash(await hashPassword("pw-123456"))).toBe(false);
  });

  it("rejects malformed or tampered hashes", async () => {
    const hash = await hashPassword("pw-123456");
    expect(await verifyPassword("pw-123456", "")).toBe(false);
    expect(await verifyPassword("pw-123456", "bcrypt$foo")).toBe(false);
    expect(await verifyPassword("pw-123456", hash.replace("$100000$", "$999999999$"))).toBe(false);
    expect(await verifyPassword("pw-123456", "pbkdf2$sha256$100000$!!!$@@@")).toBe(false);
    expect(await verifyPassword("anything", DUMMY_PASSWORD_HASH)).toBe(false);
  });

  it("verifies legacy Deno-era SHA-512 hashes so they can be upgraded", async () => {
    const legacy = await legacyHash("password");
    expect(isLegacyHash(legacy)).toBe(true);
    expect(needsRehash(legacy)).toBe(true);
    expect(await verifyPassword("password", legacy)).toBe(true);
    expect(await verifyPassword("Password", legacy)).toBe(false);
  });
});

describe("timing-safe comparisons", () => {
  it("compares byte arrays", () => {
    expect(timingSafeEqual(enc.encode("abc"), enc.encode("abc"))).toBe(true);
    expect(timingSafeEqual(enc.encode("abc"), enc.encode("abd"))).toBe(false);
    expect(timingSafeEqual(enc.encode("abc"), enc.encode("abcd"))).toBe(false);
  });

  it("compares strings of different lengths without throwing", async () => {
    expect(await timingSafeStringEqual("token", "token")).toBe(true);
    expect(await timingSafeStringEqual("token", "token-longer")).toBe(false);
    expect(await timingSafeStringEqual("", "x")).toBe(false);
  });
});

describe("session tokens", () => {
  it("are 256-bit URL-safe random strings", () => {
    const a = generateSessionToken();
    const b = generateSessionToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("are stored as a SHA-256 digest, never verbatim", async () => {
    const token = generateSessionToken();
    const id = await sessionIdFromToken(token);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toContain(token);
    expect(await sessionIdFromToken(token)).toBe(id);
  });

  it("round-trips base64 helpers", () => {
    const bytes = crypto.getRandomValues(new Uint8Array(60_000));
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });
});
