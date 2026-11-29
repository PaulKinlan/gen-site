/**
 * Password hashing and session token helpers built purely on Web Crypto so they
 * run on Cloudflare Workers (no `Deno.*`, no Node crypto).
 *
 * Password hash format: `pbkdf2$sha256$<iterations>$<salt b64>$<hash b64>`.
 * Workers caps PBKDF2 at 100,000 iterations, which is what we use.
 */

export const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

const encoder = new TextEncoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Constant-time comparison. Uses the Workers `crypto.subtle.timingSafeEqual`
 * extension when present and falls back to an XOR accumulator otherwise.
 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Timing-safe string comparison (hashes both sides first so lengths never leak). */
export async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return timingSafeEqual(new Uint8Array(ha), new Uint8Array(hb));
}

async function pbkdf2(
  password: string,
  salt: Uint8Array,
  iterations: number,
  length = HASH_BYTES,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(
  password: string,
  iterations = PBKDF2_ITERATIONS,
): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2$sha256$${iterations}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

/** Legacy Deno-era format: unsalted SHA-512 hex. Only used to verify + upgrade. */
async function legacySha512Hex(password: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-512", encoder.encode(password));
  return bytesToHex(new Uint8Array(digest));
}

export function isLegacyHash(stored: string): boolean {
  return /^[0-9a-f]{128}$/.test(stored);
}

/** True when the stored hash should be replaced with a fresh PBKDF2 hash. */
export function needsRehash(stored: string): boolean {
  if (isLegacyHash(stored)) return true;
  const parts = stored.split("$");
  return parts.length !== 5 || Number(parts[2]) < PBKDF2_ITERATIONS;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (!stored) return false;
  if (isLegacyHash(stored)) {
    const candidate = await legacySha512Hex(password);
    return timingSafeEqual(encoder.encode(candidate), encoder.encode(stored));
  }
  const parts = stored.split("$");
  if (parts.length !== 5 || parts[0] !== "pbkdf2" || parts[1] !== "sha256") return false;
  const iterations = Number(parts[2]);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) {
    return false;
  }
  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = base64ToBytes(parts[3]);
    expected = base64ToBytes(parts[4]);
  } catch {
    return false;
  }
  const actual = await pbkdf2(password, salt, iterations, expected.byteLength);
  return timingSafeEqual(actual, expected);
}

/** 256-bit random, URL-safe session token for the cookie. */
export function generateSessionToken(): string {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Session ids are persisted as SHA-256(token) so a DB leak cannot be replayed. */
export async function sessionIdFromToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return bytesToHex(new Uint8Array(digest));
}

/** Dummy hash used to keep sign-in timing similar for unknown usernames. */
export const DUMMY_PASSWORD_HASH =
  "pbkdf2$sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
