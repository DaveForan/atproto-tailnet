/** scripts/service-ca (ADR-0041): a real CA and leaf in a temporary directory, checked with openssl. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(__dirname, "../../scripts/service-ca");
const hasOpenssl = spawnSync("openssl", ["version"]).status === 0 && spawnSync("bash", ["--version"]).status === 0;

const run = (...args: string[]) => spawnSync(SCRIPT, args, { encoding: "utf8" });
const openssl = (...args: string[]) => spawnSync("openssl", args, { encoding: "utf8" });
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

describe.skipIf(!hasOpenssl)("scripts/service-ca", () => {
  let tmp: string;
  let dir: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "service-ca-"));
    dir = join(tmp, "ca");
    const init = run("init", "--dir", dir);
    expect(init.status, init.stderr).toBe(0);
    expect(init.stdout).toMatch(/Fingerprint=([0-9A-F]{2}:){31}[0-9A-F]{2}/i);
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("init makes a private key directory and a CA limited to the domain", () => {
    expect(mode(dir)).toBe("700");
    expect(mode(join(dir, "ca.key"))).toBe("600");
    const text = openssl("x509", "-in", join(dir, "ca.crt"), "-noout", "-text").stdout;
    expect(text).toMatch(/Name Constraints: critical\s+Permitted:\s+DNS:svc\.internal/);
    expect(text).toMatch(/CA:TRUE/);
  });

  it("init never replaces a CA", () => {
    const before = readFileSync(join(dir, "ca.key"), "utf8");
    const again = run("init", "--dir", dir);
    expect(again.status).toBe(1);
    expect(again.stderr).toMatch(/a CA exists/);
    expect(readFileSync(join(dir, "ca.key"), "utf8")).toBe(before);
  });

  it("issue makes a P-256 server certificate for <name>.<domain> that verifies, and prints its expiry", () => {
    const out = run("issue", "pilot", "--dir", dir, "--days", "90");
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toMatch(/Expires: .+ GMT/);
    const crt = join(dir, "pilot.svc.internal.crt");
    expect(out.stdout).toContain(crt);
    expect(mode(join(dir, "pilot.svc.internal.key"))).toBe("600");
    expect(openssl("verify", "-CAfile", join(dir, "ca.crt"), crt).status).toBe(0);
    const text = openssl("x509", "-in", crt, "-noout", "-text").stdout;
    expect(text).toMatch(/DNS:pilot\.svc\.internal/);
    expect(text).toMatch(/TLS Web Server Authentication/);
    expect(text).toMatch(/prime256v1/);
    // Valid for 90 days, not for 91
    expect(openssl("x509", "-in", crt, "-noout", "-checkend", String(89 * 86400)).status).toBe(0);
    expect(openssl("x509", "-in", crt, "-noout", "-checkend", String(91 * 86400)).status).toBe(1);
  });

  it("the default lifetime is 397 days", () => {
    expect(run("issue", "notes", "--dir", dir).status).toBe(0);
    const crt = join(dir, "notes.svc.internal.crt");
    expect(openssl("x509", "-in", crt, "-noout", "-checkend", String(396 * 86400)).status).toBe(0);
    expect(openssl("x509", "-in", crt, "-noout", "-checkend", String(398 * 86400)).status).toBe(1);
  });

  it.each([
    ["a name with a dot", ["issue", "a.b"]],
    ["a name with capitals", ["issue", "Pilot"]],
    ["a name that starts with a hyphen", ["issue", "--", "-x"]],
    ["more than 397 days", ["issue", "x", "--days", "398"]],
    ["zero days", ["issue", "x", "--days", "0"]],
    ["a domain other than the CA's", ["issue", "x", "--domain", "other.internal"]],
  ])("issue refuses %s", (_label, args) => {
    expect(run(...args, "--dir", dir).status).not.toBe(0);
  });

  it.each(["svc.example.com", "internal", "home.arpa", "Svc.internal", "svc.internal.example.com"])("init refuses the domain %s", (domain) => {
    const out = run("init", "--dir", join(tmp, `no-${domain}`), "--domain", domain);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/\.internal or \.home\.arpa/);
  });

  it("init accepts a .home.arpa domain", () => {
    const other = join(tmp, "arpa");
    expect(run("init", "--dir", other, "--domain", "apps.home.arpa").status).toBe(0);
    expect(run("issue", "x", "--dir", other).stdout).toContain("x.apps.home.arpa");
  });

  it("client makes a client certificate that is not a server certificate", () => {
    const out = run("client", "phone", "--dir", dir);
    expect(out.status).toBe(0);
    const crt = join(dir, "client-phone.crt");
    expect(openssl("verify", "-purpose", "sslclient", "-CAfile", join(dir, "ca.crt"), crt).status).toBe(0);
    expect(openssl("verify", "-purpose", "sslserver", "-CAfile", join(dir, "ca.crt"), crt).status).not.toBe(0);
    for (const file of ["client-phone.key", "client-phone.p12", "client-phone.p12.pass"]) {
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    }
    expect(run("client", "Bad_Name", "--dir", dir).status).not.toBe(0);
    expect(run("client", "x\nextendedKeyUsage = serverAuth", "--dir", dir).status).not.toBe(0);
  });

  it("the CA permits no IP address names", () => {
    const text = openssl("x509", "-in", join(dir, "ca.crt"), "-noout", "-text").stdout;
    expect(text).toMatch(/Excluded:[\s\S]*IP:0\.0\.0\.0\/0\.0\.0\.0/);
  });

  it("a certificate from this CA for a name outside the domain fails verification", () => {
    const f = (n: string) => join(tmp, n);
    execFileSync("openssl", ["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", f("bad.key")], { stdio: "ignore" });
    execFileSync("openssl", ["req", "-new", "-key", f("bad.key"), "-subj", "/CN=www.example.com", "-out", f("bad.csr")], { stdio: "ignore" });
    writeFileSync(f("bad.ext"), "subjectAltName = DNS:www.example.com\nextendedKeyUsage = serverAuth\n");
    execFileSync(
      "openssl",
      ["x509", "-req", "-in", f("bad.csr"), "-CA", join(dir, "ca.crt"), "-CAkey", join(dir, "ca.key"), "-set_serial", "7", "-days", "30", "-extfile", f("bad.ext"), "-out", f("bad.crt")],
      { stdio: "ignore" },
    );
    const verify = openssl("verify", "-CAfile", join(dir, "ca.crt"), f("bad.crt"));
    expect(verify.status).not.toBe(0);
    expect(verify.stdout + verify.stderr).toMatch(/permitted subtree violation/);
  });
});
