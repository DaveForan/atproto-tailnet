/** "My service CA" routes (ADR-0044): what is stored, who may read it, and the download. */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const h = vi.hoisted(() => ({
  results: [] as unknown[],
  writes: [] as Array<{ op: string; method: string; arg: unknown }>,
  logAudit: vi.fn(),
  domain: "svc.internal" as string | null,
}));
vi.mock("../db/index.js", () => {
  const chain = (op: string) => (): unknown => {
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") {
          const next = h.results.length ? h.results.shift() : [];
          return (res: (v: unknown) => unknown) => Promise.resolve(next).then(res);
        }
        return (...args: unknown[]) => {
          if (prop === "values" || prop === "set") h.writes.push({ op, method: String(prop), arg: args[0] });
          return proxy;
        };
      },
    });
    return proxy;
  };
  return { db: { select: chain("select"), insert: chain("insert"), update: chain("update"), delete: chain("delete") }, pool: {} };
});
vi.mock("../audit/log.js", () => ({ logAudit: h.logAudit }));
vi.mock("../orchestrator/gateway.js", () => ({ privateServiceDomain: async () => h.domain }));

import express from "express";
import type { Request, Response, NextFunction } from "express";
import { serviceCaRouter } from "../routes/service-ca.js";

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0 && spawnSync("bash", ["--version"]).status === 0;
const SCRIPT = resolve(__dirname, "../../scripts/service-ca");
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let session: Record<string, unknown> = { userId: BOB };
let agent = false;
let mcp = false;
const app = express();
app.use(express.json());
app.use((req: Request, _res: Response, next: NextFunction) => {
  (req as unknown as { session: unknown }).session = session;
  if (agent) (req as unknown as { agentToken: unknown }).agentToken = { id: "a", tenantId: "t", userId: BOB, permissions: [] };
  if (mcp) (req as unknown as { mcpAuth: unknown }).mcpAuth = { userId: BOB };
  next();
});
app.use(serviceCaRouter);
const server = app.listen(0);
afterAll(() => server.close());

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* the certificate download */
  }
  return { status: r.status, json, text, headers: r.headers };
}

beforeEach(() => {
  h.results.length = 0;
  h.writes.length = 0;
  vi.clearAllMocks();
  h.domain = "svc.internal";
  session = { userId: BOB };
  agent = false;
  mcp = false;
});

describe.skipIf(!hasOpenssl)("/api/service-ca/mine", () => {
  let tmp: string;
  let good: string;
  let open: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "service-ca-routes-"));
    const init = spawnSync(SCRIPT, ["init", "--dir", join(tmp, "ca")], { encoding: "utf8" });
    expect(init.status, init.stderr).toBe(0);
    good = readFileSync(join(tmp, "ca", "ca.crt"), "utf8");
    const r = spawnSync(
      "openssl",
      ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", join(tmp, "k"), "-out", join(tmp, "open.crt"), "-days", "30", "-subj", "/CN=Open CA", "-addext", "basicConstraints=critical,CA:TRUE"],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(r.stderr);
    open = readFileSync(join(tmp, "open.crt"), "utf8");
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  const stored = (over: Record<string, unknown> = {}) => ({
    userId: BOB, pem: good, fingerprint: "AA:BB", notAfter: new Date("2036-01-01T00:00:00Z"), subject: "CN=Tailnet service CA (svc.internal)", createdAt: new Date("2026-12-12T00:00:00Z"), ...over,
  });

  it("GET is null without a CA, and a summary without the PEM with one", async () => {
    h.results.push([]);
    expect((await call("GET", "/api/service-ca/mine")).json).toEqual({ ca: null });
    h.results.push([stored()]);
    const r = await call("GET", "/api/service-ca/mine");
    expect(r.json).toEqual({
      ca: { fingerprint: "AA:BB", notAfter: "2036-01-01T00:00:00.000Z", subject: "CN=Tailnet service CA (svc.internal)", createdAt: "2026-12-12T00:00:00.000Z" },
    });
    expect(r.text).not.toContain("BEGIN CERTIFICATE");
  });

  it("PUT stores a CA limited to the private service domain, for the caller, and audits it", async () => {
    h.results.push([stored()]);
    const r = await call("PUT", "/api/service-ca/mine", { pem: good });
    expect(r.status).toBe(200);
    const values = h.writes.find((w) => w.op === "insert" && w.method === "values")!.arg as Record<string, unknown>;
    expect(values.userId).toBe(BOB);
    expect(values.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(values.subject).toContain("Tailnet service CA (svc.internal)");
    expect((values.notAfter as Date).getTime()).toBeGreaterThan(Date.now());
    expect(String(values.pem)).toMatch(/^-----BEGIN CERTIFICATE-----\n/);
    expect(r.json.ca).toHaveProperty("fingerprint");
    expect(h.logAudit).toHaveBeenCalledWith({ tenantId: null, actorUserId: BOB, action: "service_ca_updated", metadata: { fingerprint: values.fingerprint } });
  });

  it("PUT refuses a CA without constraints, a CA of another domain and garbage, with a reason", async () => {
    const cases: Array<[unknown, string]> = [
      [open, "no_name_constraints"],
      ["garbage", "not_one_certificate"],
      [good + good, "not_one_certificate"],
    ];
    for (const [pem, reason] of cases) {
      const r = await call("PUT", "/api/service-ca/mine", { pem });
      expect([r.status, r.json.code, r.json.reason]).toEqual([400, "invalid_ca", reason]);
    }
    h.domain = "svc.home.arpa";
    const other = await call("PUT", "/api/service-ca/mine", { pem: good });
    expect([other.status, other.json.reason]).toEqual([400, "permitted_outside_domain"]);
    expect((await call("PUT", "/api/service-ca/mine", {})).json.error).toBe("Invalid body");
    expect(h.writes).toHaveLength(0);
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it("PUT answers device_mode_unavailable without a private service domain", async () => {
    h.domain = null;
    const r = await call("PUT", "/api/service-ca/mine", { pem: good });
    expect([r.status, r.json.code]).toEqual([400, "device_mode_unavailable"]);
    expect(h.writes).toHaveLength(0);
  });

  it("PUT and DELETE need a fresh device proof on a trusted-device session; reads do not", async () => {
    session = { userId: BOB, trustedDeviceId: "dev-1", deviceVerifiedAt: Date.now() - 60 * 60_000 };
    expect((await call("PUT", "/api/service-ca/mine", { pem: good })).json.code).toBe("step_up_required");
    expect((await call("DELETE", "/api/service-ca/mine")).json.code).toBe("step_up_required");
    expect(h.writes).toHaveLength(0);
    h.results.push([]);
    expect((await call("GET", "/api/service-ca/mine")).status).toBe(200);
  });

  it("DELETE removes the caller's CA and audits it", async () => {
    h.results.push([{ fingerprint: "AA:BB" }]);
    expect((await call("DELETE", "/api/service-ca/mine")).json).toEqual({ ca: null });
    expect(h.logAudit).toHaveBeenCalledWith({ tenantId: null, actorUserId: BOB, action: "service_ca_removed", metadata: { fingerprint: "AA:BB" } });
    h.logAudit.mockClear();
    h.results.push([]);
    expect((await call("DELETE", "/api/service-ca/mine")).status).toBe(200);
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it("the download is the PEM as an attachment that is not cached", async () => {
    h.results.push([stored()]);
    const r = await call("GET", "/api/service-ca/mine/ca.crt");
    expect(r.status).toBe(200);
    expect(r.text).toBe(good);
    expect(r.headers.get("content-type")).toMatch(/^application\/x-x509-ca-cert/);
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="tailnet-service-ca.crt"');
    expect(r.headers.get("cache-control")).toBe("no-store");
    h.results.push([]);
    expect((await call("GET", "/api/service-ca/mine/ca.crt")).status).toBe(404);
  });

  it("is for dashboard sessions only: no agent token, no MCP token, no anonymous caller", async () => {
    const all: Array<[string, string]> = [["GET", "/api/service-ca/mine"], ["PUT", "/api/service-ca/mine"], ["DELETE", "/api/service-ca/mine"], ["GET", "/api/service-ca/mine/ca.crt"]];
    for (const setup of [() => (agent = true), () => (mcp = true), () => (session = {})]) {
      session = { userId: BOB };
      agent = false;
      mcp = false;
      setup();
      for (const [method, path] of all) {
        expect((await call(method, path, method === "PUT" ? { pem: good } : undefined)).status).toBe(401);
      }
    }
    expect(h.writes).toHaveLength(0);
  });
});
