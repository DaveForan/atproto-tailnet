/**
 * @module identity/keys
 * Collective signing keys (ADR-0016, ADR-0017): at-rest encryption and detached-JWS sign/verify. Pure functions.
 */

import * as crypto from "node:crypto";
import * as jose from "jose";

type VerifyKey = jose.CryptoKey | jose.KeyObject;

const GCM_TAG_BYTES = 16;

/** Protected header of every detached signature this service produces. */
const JWS_HEADER_B64 = jose.base64url.encode(
  new TextEncoder().encode(JSON.stringify({ alg: "EdDSA" })),
);

function signingInput(payload: string): string {
  return `${JWS_HEADER_B64}.${jose.base64url.encode(new TextEncoder().encode(payload))}`;
}

/**
 * Sign `payload` with an Ed25519 key. Returns the base64url signature part of
 * a compact JWS (`{"alg":"EdDSA"}` header) — a "detached JWS" in the sense
 * used by ADR-0014, interoperable with `jose.CompactSign`.
 */
export function signDetached(privateKey: crypto.KeyObject, payload: string): string {
  return crypto
    .sign(null, Buffer.from(signingInput(payload)), privateKey)
    .toString("base64url");
}

/** Verify a signature produced by {@link signDetached}. Never throws. */
export async function verifyDetached(
  publicKey: VerifyKey,
  payload: string,
  signature: string,
): Promise<boolean> {
  if (typeof signature !== "string" || signature.length === 0) return false;
  try {
    await jose.compactVerify(`${signingInput(payload)}.${signature}`, publicKey, {
      algorithms: ["EdDSA"],
    });
    return true;
  } catch {
    return false;
  }
}

/** Marks a ciphertext that is bound to its row by additional authenticated data. */
const BOUND_PREFIX = "v2";

/** True when `stored` is the unencrypted (plain base64) form. */
export function isPlaintextKey(stored: string): boolean {
  return !stored.includes(":");
}

/** True when a configured key can give `stored` a stronger form: encrypted and bound. */
export function storedKeyNeedsUpgrade(stored: string, hexKey?: string): boolean {
  return !!hexKey && !stored.startsWith(`${BOUND_PREFIX}:`);
}

/**
 * Encode a PEM private key for the `collective_dids.encrypted_private_key` column.
 * With a 32-byte hex key: AES-256-GCM as `iv:tag:ciphertext` (hex), or `v2:iv:tag:ciphertext` when `aad` is given.
 * Security: `aad` names the owner row, so a ciphertext copied to another row does not decrypt.
 * Without a key (dev only): plain base64.
 */
export function encryptPrivateKey(pem: string, hexKey?: string, aad?: string): string {
  if (!hexKey) return Buffer.from(pem).toString("base64");
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(hexKey, "hex"), iv);
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(pem, "utf8"), cipher.final()]);
  const parts = [iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")];
  return (aad ? [BOUND_PREFIX, ...parts] : parts).join(":");
}

/**
 * Inverse of {@link encryptPrivateKey}; the stored form says which mode was used.
 * Security: with a key configured, the plain form is refused unless `allowPlaintext` is set.
 * Otherwise a database writer could replace a key without knowing the encryption key.
 */
export function decryptPrivateKey(
  stored: string,
  hexKey?: string,
  opts: { aad?: string; allowPlaintext?: boolean } = {},
): string {
  if (isPlaintextKey(stored)) {
    if (hexKey && !opts.allowPlaintext) {
      throw new Error("Collective private key is not encrypted but FEDERATION_KEY_ENCRYPTION_KEY is set");
    }
    return Buffer.from(stored, "base64").toString("utf8");
  }
  if (!hexKey) {
    throw new Error(
      "Collective private key is encrypted but FEDERATION_KEY_ENCRYPTION_KEY is not set",
    );
  }
  const parts = stored.split(":");
  const bound = parts[0] === BOUND_PREFIX;
  if (bound && !opts.aad) throw new Error("Collective private key is bound to its owner, and no owner was given");
  const [ivHex, tagHex, encHex] = bound ? parts.slice(1) : parts;
  const tag = Buffer.from(tagHex ?? "", "hex");
  // Security: a short tag weakens GCM authentication, so only the full 16 bytes are accepted.
  if (tag.length !== GCM_TAG_BYTES) throw new Error("Collective private key has an invalid authentication tag");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    Buffer.from(hexKey, "hex"),
    Buffer.from(ivHex ?? "", "hex"),
    { authTagLength: GCM_TAG_BYTES },
  );
  if (bound) decipher.setAAD(Buffer.from(opts.aad!, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(Buffer.from(encHex ?? "", "hex")),
    decipher.final(),
  ]).toString("utf8");
}

/** Load a stored private key as a KeyObject ready for {@link signDetached} / jose. */
export function loadPrivateKey(
  stored: string,
  hexKey?: string,
  opts: { aad?: string; allowPlaintext?: boolean } = {},
): crypto.KeyObject {
  return crypto.createPrivateKey(decryptPrivateKey(stored, hexKey, opts));
}
