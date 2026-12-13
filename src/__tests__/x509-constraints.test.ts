/** Strict nameConstraints reader and the service CA check (ADR-0044), against certificates made with openssl. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConstraintError, canSignCertificates, readExtendedKeyUsage, readNameConstraints, validateServiceCa } from "../identity/x509-constraints.js";
import { singlePemBlock } from "../identity/pem.js";

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0 && spawnSync("bash", ["--version"]).status === 0;
const SCRIPT = resolve(__dirname, "../../scripts/service-ca");
const DOMAIN = "svc.internal";
const NO_IP = "excluded;IP:0.0.0.0/0.0.0.0, excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0";

/** DER element with a short or long definite length. */
function tlv(tag: number, ...content: Array<Buffer | number[]>): Buffer {
  const body = Buffer.concat(content.map((c) => Buffer.from(c)));
  const len = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}
const OID = tlv(0x06, [0x55, 0x1d, 0x1e]);
const dns = (name: string) => tlv(0x30, tlv(0x82, Buffer.from(name)));
const constraints = (...fields: Buffer[]) => tlv(0x30, ...fields);
const extension = (value: Buffer, critical: Buffer | null = tlv(0x01, [0xff])) => tlv(0x30, OID, ...(critical ? [critical] : []), tlv(0x04, value));
/** The outline of a certificate: only what the reader walks. */
const certWith = (...extensions: Buffer[]) => tlv(0x30, tlv(0x30, tlv(0x02, [1]), tlv(0xa3, tlv(0x30, ...extensions))), tlv(0x30), tlv(0x03, [0]));

describe("readNameConstraints", () => {
  it("reads the critical flag and the subtrees", () => {
    const der = certWith(extension(constraints(tlv(0xa0, dns("svc.internal")), tlv(0xa1, tlv(0x30, tlv(0x87, Buffer.alloc(8)))))));
    const c = readNameConstraints(der)!;
    expect(c.critical).toBe(true);
    expect(c.permitted.map((p) => [p.tag, p.value.toString()])).toEqual([[0x82, "svc.internal"]]);
    expect(c.excluded).toEqual([{ tag: 0x87, value: Buffer.alloc(8) }]);
  });

  it("no flag, or a false flag, is not critical; no extension is null", () => {
    const value = constraints(tlv(0xa0, dns("svc.internal")));
    expect(readNameConstraints(certWith(extension(value, null)))!.critical).toBe(false);
    expect(readNameConstraints(certWith(extension(value, tlv(0x01, [0x00]))))!.critical).toBe(false);
    expect(readNameConstraints(certWith(tlv(0x30, tlv(0x06, [0x55, 0x1d, 0x13]), tlv(0x04, tlv(0x30)))))).toBeNull();
    expect(readNameConstraints(tlv(0x30, tlv(0x30, tlv(0x02, [1])), tlv(0x30), tlv(0x03, [0])))).toBeNull();
  });

  const ok = certWith(extension(constraints(tlv(0xa0, dns("svc.internal")))));
  const bad: Array<[string, Buffer]> = [
    ["an indefinite length", Buffer.concat([Buffer.from([0x30, 0x80]), ok.subarray(2), Buffer.from([0, 0])])],
    ["a length past the buffer", Buffer.concat([Buffer.from([0x30, ok[1] + 5]), ok.subarray(2)])],
    ["bytes after the certificate", Buffer.concat([ok, Buffer.from([0x05, 0x00])])],
    ["a length that is not in the shortest form", Buffer.concat([Buffer.from([0x30, 0x81, ok[1]]), ok.subarray(2)])],
    ["a truncated certificate", ok.subarray(0, ok.length - 3)],
    ["a multi-byte tag", certWith(tlv(0x30, tlv(0x1f, [0x55]), tlv(0x04, [0])))],
    ["two nameConstraints extensions", certWith(extension(constraints(tlv(0xa0, dns("svc.internal")))), extension(constraints(tlv(0xa0, dns("svc.internal")))))],
    ["a subtree with a minimum", certWith(extension(constraints(tlv(0xa0, tlv(0x30, tlv(0x82, Buffer.from("svc.internal")), tlv(0x80, [1]))))))],
    ["an unknown field in NameConstraints", certWith(extension(constraints(tlv(0xa2, dns("svc.internal")))))],
    ["excluded before permitted", certWith(extension(constraints(tlv(0xa1, dns("x.example")), tlv(0xa0, dns("svc.internal")))))],
    ["an empty permitted list", certWith(extension(constraints(tlv(0xa0))))],
    ["empty NameConstraints", certWith(extension(constraints()))],
    ["bytes after NameConstraints", certWith(extension(Buffer.concat([constraints(tlv(0xa0, dns("svc.internal"))), Buffer.from([0x05, 0x00])])))],
    ["a critical flag of two bytes", certWith(extension(constraints(tlv(0xa0, dns("svc.internal"))), tlv(0x01, [0xff, 0xff])))],
    ["an extension value that is no octet string", certWith(tlv(0x30, OID, tlv(0x30, constraints(tlv(0xa0, dns("svc.internal"))))))],
    ["extensions that are not the last field", tlv(0x30, tlv(0x30, tlv(0xa3, tlv(0x30, extension(constraints(tlv(0xa0, dns("svc.internal")))))), tlv(0x02, [1])), tlv(0x30), tlv(0x03, [0]))],
    ["no certificate at all", Buffer.from("hello")],
    ["nothing", Buffer.alloc(0)],
  ];
  it.each(bad)("fails closed on %s", (_name, der) => {
    expect(() => readNameConstraints(der)).toThrow(ConstraintError);
  });
});

describe("canSignCertificates and readExtendedKeyUsage", () => {
  const keyUsage = (...bits: number[]) => tlv(0x30, tlv(0x06, [0x55, 0x1d, 0x0f]), tlv(0x04, tlv(0x03, bits)));
  const purpose = (last: number) => tlv(0x06, [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, last]);
  const eku = (...purposes: Buffer[]) => tlv(0x30, tlv(0x06, [0x55, 0x1d, 0x25]), tlv(0x04, tlv(0x30, ...purposes)));

  it("reads the keyCertSign bit, and is false without the extension", () => {
    expect(canSignCertificates(certWith(keyUsage(1, 0x06)))).toBe(true);
    expect(canSignCertificates(certWith(keyUsage(1, 0x02)))).toBe(false);
    expect(canSignCertificates(certWith(keyUsage(5, 0xa0)))).toBe(false);
    expect(canSignCertificates(certWith(eku(purpose(1))))).toBe(false);
    expect(() => canSignCertificates(certWith(keyUsage(0)))).toThrow(ConstraintError);
    expect(() => canSignCertificates(certWith(keyUsage(1, 0x06), keyUsage(1, 0x06)))).toThrow(ConstraintError);
    expect(() => canSignCertificates(certWith(tlv(0x30, tlv(0x06, [0x55, 0x1d, 0x0f]), tlv(0x04, tlv(0x04, [1, 0x06])))))).toThrow(ConstraintError);
  });

  it("reads the purposes in order, null without the extension, and fails closed on another shape", () => {
    expect(readExtendedKeyUsage(certWith(eku(purpose(1), purpose(2))))).toEqual(["2b06010505070301", "2b06010505070302"]);
    expect(readExtendedKeyUsage(certWith(eku()))).toEqual([]);
    expect(readExtendedKeyUsage(certWith(keyUsage(1, 0x06)))).toBeNull();
    expect(() => readExtendedKeyUsage(certWith(eku(tlv(0x0c, Buffer.from("serverAuth")))))).toThrow(ConstraintError);
    expect(() => readExtendedKeyUsage(certWith(eku(purpose(1)), eku(purpose(2))))).toThrow(ConstraintError);
  });
});

describe.skipIf(!hasOpenssl)("validateServiceCa", () => {
  let tmp: string;
  const openssl = (...args: string[]) => {
    const r = spawnSync("openssl", args, { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  /** A self-signed certificate with these v3 extension lines. */
  function make(name: string, lines: string[]): string {
    const conf = join(tmp, `${name}.cnf`);
    writeFileSync(conf, `[req]\ndistinguished_name = dn\nprompt = no\nx509_extensions = v3\n[dn]\nCN = ${name}\n[v3]\n${lines.join("\n")}\n`);
    const key = join(tmp, `${name}.key`);
    openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", key);
    openssl("req", "-new", "-x509", "-sha256", "-key", key, "-days", "30", "-config", conf, "-out", join(tmp, `${name}.crt`));
    return readFileSync(join(tmp, `${name}.crt`), "utf8");
  }
  const BASIC = "basicConstraints = critical, CA:TRUE, pathlen:0";
  const SIGNS = "keyUsage = critical, keyCertSign, cRLSign";
  const TLS_ONLY = "extendedKeyUsage = serverAuth, clientAuth";
  const CA = [BASIC, SIGNS, TLS_ONLY];
  const GOOD_NAMES = `nameConstraints = critical, permitted;DNS:svc.internal, ${NO_IP}`;
  const ca = (name: string, nameConstraints: string | null) => make(name, [...CA, ...(nameConstraints ? [`nameConstraints = ${nameConstraints}`] : [])]);
  let fromScript: string;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "x509-constraints-"));
    const init = spawnSync(SCRIPT, ["init", "--dir", join(tmp, "ca")], { encoding: "utf8" });
    expect(init.status, init.stderr).toBe(0);
    fromScript = readFileSync(join(tmp, "ca", "ca.crt"), "utf8");
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  const reason = (pem: unknown, now?: Date) => {
    const r = validateServiceCa(pem, DOMAIN, now);
    return r.ok ? "ok" : r.reason;
  };

  it("accepts the CA that scripts/service-ca init makes", () => {
    const r = validateServiceCa(fromScript, DOMAIN);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(openssl("x509", "-in", join(tmp, "ca", "ca.crt"), "-noout", "-fingerprint", "-sha256")).toContain(r.fingerprint);
    expect(r.notAfter.getTime()).toBeGreaterThan(Date.now());
    expect(r.subject).toMatch(/CN=/);
    expect(r.pem).toMatch(/^-----BEGIN CERTIFICATE-----\n[\s\S]+\n-----END CERTIFICATE-----\n$/);
  });

  it("accepts a CA for a name under the domain, and compares names without case", () => {
    expect(reason(ca("sub", `critical, permitted;DNS:lab.svc.internal, ${NO_IP}`))).toBe("ok");
    expect(validateServiceCa(fromScript, "SVC.Internal").ok).toBe(true);
  });

  it("refuses a CA without name constraints", () => {
    expect(reason(ca("open", null))).toBe("no_name_constraints");
  });

  it("refuses name constraints that are not critical", () => {
    expect(reason(ca("soft", `permitted;DNS:svc.internal, ${NO_IP}`))).toBe("constraints_not_critical");
  });

  it("refuses a permitted name outside the domain, a parent of the domain and a look-alike", () => {
    expect(reason(ca("outside", `critical, permitted;DNS:example.com, ${NO_IP}`))).toBe("permitted_outside_domain");
    expect(reason(ca("parent", `critical, permitted;DNS:internal, ${NO_IP}`))).toBe("permitted_outside_domain");
    expect(reason(ca("suffix", `critical, permitted;DNS:evilsvc.internal, ${NO_IP}`))).toBe("permitted_outside_domain");
    expect(reason(ca("both", `critical, permitted;DNS:svc.internal, permitted;DNS:example.com, ${NO_IP}`))).toBe("permitted_outside_domain");
    expect(reason(ca("dot", `critical, permitted;DNS:.svc.internal, ${NO_IP}`))).toBe("permitted_outside_domain");
  });

  it("refuses permitted names of another kind, and constraints with no permitted name", () => {
    expect(reason(ca("mail", `critical, permitted;DNS:svc.internal, permitted;email:svc.internal, ${NO_IP}`))).toBe("permitted_not_dns_only");
    expect(reason(ca("ip", `critical, permitted;DNS:svc.internal, permitted;IP:10.0.0.0/255.0.0.0`))).toBe("permitted_not_dns_only");
    expect(reason(ca("excluded-only", `critical, ${NO_IP}`))).toBe("no_permitted_names");
  });

  it("refuses a CA that can sign IP addresses", () => {
    expect(reason(ca("ips", "critical, permitted;DNS:svc.internal"))).toBe("ip_addresses_not_excluded");
    expect(reason(ca("ip4", "critical, permitted;DNS:svc.internal, excluded;IP:0.0.0.0/0.0.0.0"))).toBe("ip_addresses_not_excluded");
    expect(reason(ca("ip-part", "critical, permitted;DNS:svc.internal, excluded;IP:10.0.0.0/255.0.0.0, excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0"))).toBe("ip_addresses_not_excluded");
  });

  it("refuses a CA whose key usage does not include certificate signing", () => {
    expect(reason(make("no-ku", [BASIC, TLS_ONLY, GOOD_NAMES]))).toBe("no_key_cert_sign");
    // OpenSSL does not call these a CA at all, so the first check refuses them
    expect(reason(make("crl-only", [BASIC, "keyUsage = critical, cRLSign", TLS_ONLY, GOOD_NAMES]))).toBe("not_a_ca");
    expect(reason(make("ds-only", [BASIC, "keyUsage = critical, digitalSignature, keyEncipherment", TLS_ONLY, GOOD_NAMES]))).toBe("not_a_ca");
    // decipherOnly makes the bit string two bytes long
    expect(reason(make("nine-bits", [BASIC, "keyUsage = critical, keyCertSign, keyAgreement, decipherOnly", TLS_ONLY, GOOD_NAMES]))).toBe("ok");
  });

  it("refuses a CA without extended key usage, and one with a purpose other than TLS server and client", () => {
    expect(reason(make("no-eku", [BASIC, SIGNS, GOOD_NAMES]))).toBe("eku_missing");
    expect(reason(make("server-only", [BASIC, SIGNS, "extendedKeyUsage = serverAuth", GOOD_NAMES]))).toBe("ok");
    expect(reason(make("client-only", [BASIC, SIGNS, "extendedKeyUsage = clientAuth", GOOD_NAMES]))).toBe("ok");
    expect(reason(make("code", [BASIC, SIGNS, "extendedKeyUsage = serverAuth, codeSigning", GOOD_NAMES]))).toBe("eku_too_wide");
    expect(reason(make("mail", [BASIC, SIGNS, "extendedKeyUsage = emailProtection", GOOD_NAMES]))).toBe("eku_too_wide");
    expect(reason(make("any", [BASIC, SIGNS, "extendedKeyUsage = serverAuth, anyExtendedKeyUsage", GOOD_NAMES]))).toBe("eku_too_wide");
  });

  it("refuses a certificate that is not a CA", () => {
    expect(reason(make("leaf", ["basicConstraints = critical, CA:FALSE", "subjectAltName = DNS:pilot.svc.internal"]))).toBe("not_a_ca");
    expect(reason(make("plain", ["subjectAltName = DNS:pilot.svc.internal"]))).toBe("not_a_ca");
  });

  it("refuses a CA that is expired or not valid yet", () => {
    const day = 24 * 3_600_000;
    expect(reason(fromScript, new Date(Date.now() + 100 * 365 * day))).toBe("not_valid_now");
    expect(reason(fromScript, new Date(Date.now() - 2 * day))).toBe("not_valid_now");
    expect(reason(ca("short", `critical, permitted;DNS:svc.internal, ${NO_IP}`), new Date(Date.now() + 31 * day))).toBe("not_valid_now");
  });

  it("refuses two PEM blocks, text around the block, another label, garbage and a large input", () => {
    expect(reason(fromScript + fromScript)).toBe("not_one_certificate");
    expect(reason(fromScript + ca("second", null))).toBe("not_one_certificate");
    expect(reason(`# my CA\n${fromScript}`)).toBe("not_one_certificate");
    expect(reason(fromScript.replace(/CERTIFICATE/g, "TRUSTED CERTIFICATE"))).toBe("not_one_certificate");
    expect(reason("garbage")).toBe("not_one_certificate");
    expect(reason("")).toBe("not_one_certificate");
    expect(reason(undefined)).toBe("not_one_certificate");
    expect(reason({ pem: fromScript })).toBe("not_one_certificate");
    expect(reason("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----")).toBe("unparseable");
    expect(reason("-----BEGIN CERTIFICATE-----\nAA=A\n-----END CERTIFICATE-----")).toBe("not_one_certificate");
    expect(reason(`${fromScript}${"\n".repeat(9000)}`)).toBe("too_large");
  });

  it("refuses a certificate whose bytes were cut", () => {
    const block = singlePemBlock(fromScript, "CERTIFICATE");
    if ("reason" in block) throw new Error(block.reason);
    const cut = block.der.subarray(0, block.der.length - 40).toString("base64");
    expect(reason(`-----BEGIN CERTIFICATE-----\n${cut.slice(0, cut.length - (cut.length % 4))}\n-----END CERTIFICATE-----`)).toMatch(/unparseable|not_one_certificate/);
  });
});
