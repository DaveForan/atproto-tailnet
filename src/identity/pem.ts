/**
 * @module identity/pem
 * Strict reader for a text that must be exactly one PEM block. Pure.
 */

export const MAX_PEM_BYTES = 8 * 1024;

export type PemBlock = { der: Buffer; pem: string } | { reason: "not_text" | "too_large" | "not_one_block" | "bad_base64" };

/** The DER bytes and the normal PEM form of the one `label` block in `text`, or why it is refused. */
export function singlePemBlock(text: unknown, label: string): PemBlock {
  if (typeof text !== "string") return { reason: "not_text" };
  if (Buffer.byteLength(text, "utf8") > MAX_PEM_BYTES) return { reason: "too_large" };
  const m = new RegExp(`^-----BEGIN ${label}-----\\r?\\n([A-Za-z0-9+/=\\r\\n]+)-----END ${label}-----$`).exec(text.trim());
  if (!m) return { reason: "not_one_block" };
  const b64 = m[1].replace(/[\r\n]/g, "");
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { reason: "bad_base64" };
  const der = Buffer.from(b64, "base64");
  // Node skips characters it does not know; the round trip refuses every non-canonical form
  if (der.toString("base64") !== b64) return { reason: "bad_base64" };
  return { der, pem: derToPem(der, label) };
}

export function derToPem(der: Buffer, label: string): string {
  const lines = der.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** The PEM blocks of `label` in a chain, in order. */
export function pemBlocks(text: string, label: string): string[] {
  return text.match(new RegExp(`-----BEGIN ${label}-----[A-Za-z0-9+/=\\r\\n]+-----END ${label}-----`, "g")) ?? [];
}

/** SHA-256 fingerprints are shown as upper-case hex pairs with colons. */
export function colonHex(digest: Buffer): string {
  return (digest.toString("hex").toUpperCase().match(/.{2}/g) ?? []).join(":");
}
