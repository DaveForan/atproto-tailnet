/**
 * @module identity/x509-constraints
 * Reads the nameConstraints, keyUsage and extendedKeyUsage extensions of a certificate (RFC 5280 §4.2.1) and checks a member's service CA.
 * The DER reader fails closed: anything it does not expect is an error. Pure.
 */

import { X509Certificate } from "node:crypto";
import { singlePemBlock } from "./pem.js";

export class ConstraintError extends Error {}

interface Tlv {
  tag: number;
  start: number;
  end: number;
}

const SEQUENCE = 0x30;
const OID = 0x06;
const BOOLEAN = 0x01;
const OCTET_STRING = 0x04;
const EXTENSIONS = 0xa3;
const PERMITTED = 0xa0;
const EXCLUDED = 0xa1;
/** GeneralName choices: dNSName [2] and iPAddress [7], both primitive. */
const DNS_NAME = 0x82;
const IP_ADDRESS = 0x87;
const BIT_STRING = 0x03;
/** Extension ids as hex of the DER content: nameConstraints 2.5.29.30, keyUsage 2.5.29.15, extKeyUsage 2.5.29.37. */
const NAME_CONSTRAINTS_OID = "551d1e";
const KEY_USAGE_OID = "551d0f";
const EXTENDED_KEY_USAGE_OID = "551d25";
/** id-kp-serverAuth 1.3.6.1.5.5.7.3.1 and id-kp-clientAuth 1.3.6.1.5.5.7.3.2. */
const TLS_PURPOSES = ["2b06010505070301", "2b06010505070302"];

function readTlv(buf: Buffer, pos: number, limit: number): Tlv {
  if (pos + 2 > limit) throw new ConstraintError("truncated element");
  const tag = buf[pos];
  if ((tag & 0x1f) === 0x1f) throw new ConstraintError("multi-byte tag");
  const first = buf[pos + 1];
  let start = pos + 2;
  let length = first;
  if (first === 0x80) throw new ConstraintError("indefinite length");
  if (first > 0x80) {
    const n = first & 0x7f;
    if (n > 4 || start + n > limit) throw new ConstraintError("bad length");
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + buf[start + i];
    // DER: the shortest form only
    if (length < 0x80 || buf[start] === 0) throw new ConstraintError("length is not in the shortest form");
    start += n;
  }
  if (start + length > limit) throw new ConstraintError("length past the end");
  return { tag, start, end: start + length };
}

/** The elements that fill `parent` exactly. */
function children(buf: Buffer, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let pos = parent.start;
  while (pos < parent.end) {
    const tlv = readTlv(buf, pos, parent.end);
    out.push(tlv);
    pos = tlv.end;
  }
  return out;
}

function expectTag(tlv: Tlv | undefined, tag: number, what: string): Tlv {
  if (!tlv || tlv.tag !== tag) throw new ConstraintError(`expected ${what}`);
  return tlv;
}

export interface GeneralNameBase {
  tag: number;
  value: Buffer;
}

export interface NameConstraints {
  critical: boolean;
  permitted: GeneralNameBase[];
  excluded: GeneralNameBase[];
}

function subtrees(buf: Buffer, list: Tlv): GeneralNameBase[] {
  const out = children(buf, list).map((subtree) => {
    const parts = children(buf, expectTag(subtree, SEQUENCE, "a GeneralSubtree"));
    // RFC 5280: minimum is 0 (absent in DER) and maximum is absent
    if (parts.length !== 1) throw new ConstraintError("subtree with minimum or maximum");
    return { tag: parts[0].tag, value: Buffer.from(buf.subarray(parts[0].start, parts[0].end)) };
  });
  if (out.length === 0) throw new ConstraintError("empty subtree list");
  return out;
}

interface Extension {
  critical: boolean;
  value: Tlv;
}

/**
 * The extensions of a DER certificate by the hex of their id.
 * @throws ConstraintError when the certificate is not strict DER of the expected shape, or has one extension twice.
 */
function readExtensions(der: Buffer): Map<string, Extension> {
  const found = new Map<string, Extension>();
  const cert = expectTag(readTlv(der, 0, der.length), SEQUENCE, "a certificate");
  if (cert.end !== der.length) throw new ConstraintError("bytes after the certificate");
  const certParts = children(der, cert);
  if (certParts.length !== 3) throw new ConstraintError("expected three certificate fields");
  const tbs = children(der, expectTag(certParts[0], SEQUENCE, "TBSCertificate"));
  const wrappers = tbs.filter((t) => t.tag === EXTENSIONS);
  if (wrappers.length === 0) return found;
  if (wrappers.length !== 1 || tbs[tbs.length - 1] !== wrappers[0]) throw new ConstraintError("misplaced extensions");
  const inner = children(der, wrappers[0]);
  if (inner.length !== 1) throw new ConstraintError("expected one extension list");

  for (const ext of children(der, expectTag(inner[0], SEQUENCE, "the extension list"))) {
    const parts = children(der, expectTag(ext, SEQUENCE, "an extension"));
    if (parts.length !== 2 && parts.length !== 3) throw new ConstraintError("extension with a wrong field count");
    const oid = expectTag(parts[0], OID, "an extension id");
    let critical = false;
    if (parts.length === 3) {
      const flag = expectTag(parts[1], BOOLEAN, "the critical flag");
      if (flag.end - flag.start !== 1) throw new ConstraintError("bad critical flag");
      critical = der[flag.start] === 0xff;
    }
    const value = expectTag(parts[parts.length - 1], OCTET_STRING, "an extension value");
    const id = der.subarray(oid.start, oid.end).toString("hex");
    if (found.has(id)) throw new ConstraintError("one extension twice");
    found.set(id, { critical, value });
  }
  return found;
}

/** The one element that fills the value of an extension. */
function extensionBody(der: Buffer, ext: Extension, tag: number, what: string): Tlv {
  const body = expectTag(readTlv(der, ext.value.start, ext.value.end), tag, what);
  if (body.end !== ext.value.end) throw new ConstraintError(`bytes after ${what}`);
  return body;
}

/**
 * The nameConstraints extension of a DER certificate, or null when it has none.
 * @throws ConstraintError when the certificate or the extension is not strict DER of the expected shape.
 */
export function readNameConstraints(der: Buffer): NameConstraints | null {
  const ext = readExtensions(der).get(NAME_CONSTRAINTS_OID);
  if (!ext) return null;
  const fields = children(der, extensionBody(der, ext, SEQUENCE, "NameConstraints"));
  const tags = fields.map((f) => f.tag).join(",");
  if (![`${PERMITTED}`, `${EXCLUDED}`, `${PERMITTED},${EXCLUDED}`].includes(tags)) {
    throw new ConstraintError("unexpected NameConstraints fields");
  }
  const permitted = fields.find((f) => f.tag === PERMITTED);
  const excluded = fields.find((f) => f.tag === EXCLUDED);
  return { critical: ext.critical, permitted: permitted ? subtrees(der, permitted) : [], excluded: excluded ? subtrees(der, excluded) : [] };
}

/**
 * True when the keyUsage extension (RFC 5280 §4.2.1.3) has keyCertSign. False without the extension.
 * @throws ConstraintError as {@link readNameConstraints}.
 */
export function canSignCertificates(der: Buffer): boolean {
  const ext = readExtensions(der).get(KEY_USAGE_OID);
  if (!ext) return false;
  const bits = extensionBody(der, ext, BIT_STRING, "KeyUsage");
  // The first byte is the count of unused bits. keyCertSign is bit 5 from the left of the next byte
  if (bits.end - bits.start < 2 || der[bits.start] > 7) throw new ConstraintError("bad KeyUsage");
  return (der[bits.start + 1] & 0x04) !== 0;
}

/**
 * The purposes in the extendedKeyUsage extension (RFC 5280 §4.2.1.12) as hex of their ids, or null without the extension.
 * @throws ConstraintError as {@link readNameConstraints}.
 */
export function readExtendedKeyUsage(der: Buffer): string[] | null {
  const ext = readExtensions(der).get(EXTENDED_KEY_USAGE_OID);
  if (!ext) return null;
  return children(der, extensionBody(der, ext, SEQUENCE, "ExtKeyUsageSyntax")).map((purpose) => {
    expectTag(purpose, OID, "a key purpose id");
    return der.subarray(purpose.start, purpose.end).toString("hex");
  });
}

export type ServiceCaRefusal =
  | "not_one_certificate"
  | "too_large"
  | "unparseable"
  | "not_a_ca"
  | "not_valid_now"
  | "no_name_constraints"
  | "constraints_not_critical"
  | "constraints_malformed"
  | "no_permitted_names"
  | "permitted_not_dns_only"
  | "permitted_outside_domain"
  | "ip_addresses_not_excluded"
  | "no_key_cert_sign"
  | "eku_missing"
  | "eku_too_wide";

export type ServiceCaCheck =
  | { ok: true; pem: string; fingerprint: string; notAfter: Date; subject: string }
  | { ok: false; reason: ServiceCaRefusal };

const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

function excludesAll(excluded: GeneralNameBase[], bytes: number): boolean {
  return excluded.some((e) => e.tag === IP_ADDRESS && e.value.length === bytes && e.value.every((b) => b === 0));
}

/**
 * Checks the CA certificate a member gives for their device-mode services.
 * Security: people install this file as a trusted root on phones. A CA that can sign a name outside
 * `domain`, or any IP address, must never be stored or handed out, so every doubt is a refusal.
 */
export function validateServiceCa(pem: unknown, domain: string, now: Date = new Date()): ServiceCaCheck {
  const refuse = (reason: ServiceCaRefusal): ServiceCaCheck => ({ ok: false, reason });
  const block = singlePemBlock(pem, "CERTIFICATE");
  if ("reason" in block) return refuse(block.reason === "too_large" ? "too_large" : "not_one_certificate");
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(block.der);
  } catch {
    return refuse("unparseable");
  }
  if (cert.ca !== true) return refuse("not_a_ca");
  const notBefore = new Date(cert.validFrom);
  const notAfter = new Date(cert.validTo);
  if (!(notBefore.getTime() <= now.getTime() && now.getTime() < notAfter.getTime())) return refuse("not_valid_now");

  let constraints: NameConstraints | null;
  let signs: boolean;
  let purposes: string[] | null;
  try {
    constraints = readNameConstraints(block.der);
    signs = canSignCertificates(block.der);
    purposes = readExtendedKeyUsage(block.der);
  } catch {
    return refuse("constraints_malformed");
  }
  if (!constraints) return refuse("no_name_constraints");
  if (!constraints.critical) return refuse("constraints_not_critical");
  if (constraints.permitted.length === 0) return refuse("no_permitted_names");
  const wanted = domain.toLowerCase();
  for (const base of constraints.permitted) {
    if (base.tag !== DNS_NAME) return refuse("permitted_not_dns_only");
    const name = base.value.toString("latin1").toLowerCase();
    // An empty dNSName permits every name, and a parent such as `internal` permits other people's names
    if (!HOST_RE.test(name) || (name !== wanted && !name.endsWith(`.${wanted}`))) return refuse("permitted_outside_domain");
  }
  // Permitted DNS names do not limit IP addresses: without these two entries the CA can sign `https://<any address>`
  if (!excludesAll(constraints.excluded, 8) || !excludesAll(constraints.excluded, 32)) return refuse("ip_addresses_not_excluded");

  if (!signs) return refuse("no_key_cert_sign");
  // Clients apply the purposes of a CA to the certificates under it: this CA can make TLS certificates only
  if (!purposes || purposes.length === 0) return refuse("eku_missing");
  if (!purposes.every((p) => TLS_PURPOSES.includes(p))) return refuse("eku_too_wide");

  return {
    ok: true,
    pem: block.pem,
    fingerprint: cert.fingerprint256,
    notAfter,
    subject: cert.subject.replace(/\s*\n\s*/g, ", ").slice(0, 300),
  };
}
