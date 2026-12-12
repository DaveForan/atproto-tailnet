/**
 * @module auth/device-trust
 * Device-bound sign-in (ADR-0035): a non-extractable P-256 browser key signs single-use challenges.
 * Security: no shared secret exists, so a database copy cannot impersonate a device.
 */

import { createHash, createHmac, createPublicKey, hkdfSync, randomBytes, randomInt, timingSafeEqual, verify } from "node:crypto";
import { config } from "../config.js";

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** How long a proof counts for sensitive actions (step-up). */
export const STEP_UP_TTL_MS = 5 * 60 * 1000;
export const TRUST_REQUEST_TTL_MS = 10 * 60 * 1000;
export const RECOVERY_CODE_COUNT = 8;
export const MAX_TRUSTED_DEVICES_LIMIT = 10;
/** Wrong recovery codes or signatures allowed in one pending sign-in. */
export const MAX_PROOF_ATTEMPTS = 5;

export interface DevicePublicKey {
  kty: string;
  crv: string;
  x: string;
  y: string;
}

const B64URL = /^[A-Za-z0-9_-]+$/;

/** A P-256 public key with exactly the public members, or null. Never keeps a private `d`. */
export function parseDevicePublicKey(input: unknown): DevicePublicKey | null {
  const k = input as Record<string, unknown> | null;
  if (!k || k.kty !== "EC" || k.crv !== "P-256") return null;
  if (typeof k.x !== "string" || typeof k.y !== "string") return null;
  if (!B64URL.test(k.x) || !B64URL.test(k.y) || k.x.length !== 43 || k.y.length !== 43) return null;
  const jwk = { kty: "EC", crv: "P-256", x: k.x, y: k.y };
  try {
    createPublicKey({ key: jwk, format: "jwk" }); // rejects points that are not on the curve
    return jwk;
  } catch {
    return null;
  }
}

export function newChallenge(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * True when `signature` (base64url, raw r||s as WebCrypto produces it) is a
 * valid ECDSA P-256 / SHA-256 signature of `challenge` by `jwk`.
 */
export function verifyDeviceSignature(jwk: DevicePublicKey, challenge: string, signature: unknown): boolean {
  if (typeof signature !== "string" || !B64URL.test(signature) || signature.length > 128) return false;
  try {
    const sig = Buffer.from(signature, "base64url");
    if (sig.length !== 64) return false;
    return verify(
      "sha256",
      Buffer.from(challenge, "utf8"),
      { key: createPublicKey({ key: { ...jwk }, format: "jwk" }), dsaEncoding: "ieee-p1363" },
      sig,
    );
  } catch {
    return false;
  }
}

/** A challenge stored in the session, usable once and only while fresh. */
export interface StoredChallenge {
  value: string;
  issuedAt: number;
}

export function challengeUsable(c: StoredChallenge | undefined, now = Date.now()): c is StoredChallenge {
  return !!c && now - c.issuedAt < CHALLENGE_TTL_MS;
}

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1

function randomCode(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

/** Recovery codes as shown to the user: `XXXXX-XXXXX-XXXXX-XXXXX` (about 99 bits each). */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => [0, 1, 2, 3].map(() => randomCode(5)).join("-"));
}

/** Canonical form for hashing: upper case, no separators or spaces. */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const peppers = new Map<string, Buffer>();

function recoveryPepper(secret: string): Buffer {
  let key = peppers.get(secret);
  if (!key) {
    key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "recovery-code-v1", 32));
    peppers.set(secret, key);
  }
  return key;
}

/**
 * Stored form of a recovery code: HMAC-SHA256 with a key derived from SESSION_SECRET.
 * Security: the key is not in the database, so a database copy does not permit an offline search.
 */
export function hashRecoveryCode(code: string, secret: string = config.sessionSecret): string {
  return createHmac("sha256", recoveryPepper(secret)).update(normalizeRecoveryCode(code)).digest("hex");
}

/**
 * Every stored form that `code` can match.
 * Two forms exist: codes made before the keyed hash are stored as plain SHA-256.
 */
export function recoveryCodeHashes(code: string, secret: string = config.sessionSecret): string[] {
  return [hashRecoveryCode(code, secret), createHash("sha256").update(normalizeRecoveryCode(code)).digest("hex")];
}

/** Six characters shown on a new device and typed on a trusted one. */
export function generatePairingCode(): string {
  return randomCode(6);
}

export function codesEqual(a: string, b: string): boolean {
  const x = Buffer.from(normalizeRecoveryCode(a));
  const y = Buffer.from(normalizeRecoveryCode(b));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Display name for a device, trimmed and bounded. */
export function cleanDeviceName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const name = input.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
  return name.length > 0 ? name : null;
}


/** Lifetime of the device cookie (browsers cap cookies at about 400 days). */
export const DEVICE_COOKIE_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;

/** `__Host-` over HTTPS: only this exact host can set or receive it. */
export function deviceCookieName(secure: boolean): string {
  return secure ? "__Host-tailnet-device" : "tailnet-device";
}

export function newDeviceCookieToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashDeviceCookie(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Value of one cookie from a `Cookie` header, or null. */
export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

/** True when `token` is the device cookie whose hash is stored. */
export function deviceCookieMatches(storedHash: string | null, token: string | null): boolean {
  if (!storedHash || !token || token.length > 128) return false;
  const a = Buffer.from(storedHash);
  const b = Buffer.from(hashDeviceCookie(token));
  return a.length === b.length && timingSafeEqual(a, b);
}


export type DeviceProfile = Record<string, string>;

/**
 * Coarse browser traits: system, browser family, touch. Versions change on every update, so they are left out.
 * The profile never decides access. It only warns when a trusted key appears on a different-looking machine.
 */
export function deviceProfile(userAgent: string | undefined, extra: unknown): DeviceProfile {
  const ua = userAgent ?? "";
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X|Macintosh/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /CrOS/.test(ua)
            ? "ChromeOS"
            : /Linux/.test(ua)
              ? "Linux"
              : "unknown";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "unknown";
  const profile: DeviceProfile = { os, browser };
  const e = (extra ?? {}) as Record<string, unknown>;
  const clip = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v).slice(0, 64) : null);
  for (const key of ["touch", "cores", "timezone", "language", "screen"]) {
    const v = clip(e[key]);
    if (v !== null) profile[key] = v;
  }
  return profile;
}

/** Traits whose change means "probably another machine". */
const IDENTITY_TRAITS: Array<[string, string]> = [
  ["os", "system"],
  ["browser", "browser"],
  ["touch", "touch screen"],
  ["cores", "processor count"],
];

/**
 * Readable changes in machine-stable traits since enrolment.
 * Empty when nothing changed or no enrolment profile exists.
 */
export function profileChanges(enrolled: DeviceProfile | null | undefined, now: DeviceProfile): string[] {
  if (!enrolled) return [];
  const out: string[] = [];
  for (const [key, label] of IDENTITY_TRAITS) {
    const before = enrolled[key];
    const after = now[key];
    if (before !== undefined && after !== undefined && before !== after) out.push(`${label}: ${before} → ${after}`);
  }
  return out;
}
