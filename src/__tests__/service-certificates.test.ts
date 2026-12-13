/**
 * Certificates of device-mode services (ADR-0044): issuance route, HTTP-01 answer and certificate-info.
 * The DB is a chainable mock: each awaited query resolves to the next `results` entry. The CA is a stub.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";

const h = vi.hoisted(() => {
  const results: unknown[] = [];
  const writes: Array<{ op: string; table?: string; method: string; arg: unknown }> = [];
  function tableName(t: unknown): string | undefined {
    if (!t || typeof t !== "object") return undefined;
    const sym = Object.getOwnPropertySymbols(t).find((s) => s.description === "drizzle:Name");
    return sym ? (t as Record<symbol, string>)[sym] : undefined;
  }
  function chain(op: string, table?: string): unknown {
    let tbl = table;
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") {
          const next = results.length ? results.shift() : [];
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(next).then(res, rej);
        }
        if (prop === "catch") return () => proxy;
        return (...args: unknown[]) => {
          if (prop === "from") tbl = tableName(args[0]);
          if (prop === "set" || prop === "values") writes.push({ op, table: tbl, method: String(prop), arg: args[0] });
          return proxy;
        };
      },
    });
    return proxy;
  }
  return {
    results,
    writes,
    chain,
    tableName,
    logAudit: vi.fn(),
    domains: { private: "svc.internal" as string | null, device: "dev.example.com" as string | null },
    issueCertificate: vi.fn(),
    claimAttempt: vi.fn(),
    finishAttempt: vi.fn(),
    notifyUser: vi.fn(),
    liveHostnames: [] as string[],
  };
});

vi.mock("../db/index.js", () => ({
  db: {
    select: () => h.chain("select"),
    insert: (t: unknown) => h.chain("insert", h.tableName(t)),
    update: (t: unknown) => h.chain("update", h.tableName(t)),
    delete: (t: unknown) => h.chain("delete", h.tableName(t)),
  },
  pool: {},
}));
vi.mock("../orchestrator/hostnames.js", async (orig) => ({
  ...(await orig<typeof import("../orchestrator/hostnames.js")>()),
  liveHostnamesByTenant: async (ids: string[]) => new Map(ids.map((id) => [id, h.liveHostnames])),
}));
vi.mock("../access/sync.js", () => ({ syncTenantAccess: vi.fn(async () => true) }));
vi.mock("../audit/log.js", () => ({ logAudit: h.logAudit }));
vi.mock("../access/devices.js", () => ({ listUserDevices: async () => [], listTenantDevices: async () => [] }));
vi.mock("../notifications/service.js", () => ({ notify: vi.fn(), notifyUser: h.notifyUser }));
vi.mock("../orchestrator/control-client.js", () => ({ getCoordinatorClient: () => ({}) }));
vi.mock("../orchestrator/gateway.js", () => ({
  httpsServicesAvailable: async () => false,
  httpsServiceDomain: async () => null,
  privateServiceDomain: async () => h.domains.private,
  deviceServiceDomain: async () => h.domains.device,
}));
vi.mock("../acme/issuance.js", async (orig) => ({
  ...(await orig<typeof import("../acme/issuance.js")>()),
  issueCertificate: h.issueCertificate,
  claimAttempt: h.claimAttempt,
  finishAttempt: h.finishAttempt,
}));

import express from "express";
import type { Request, Response, NextFunction } from "express";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { ACME_CHALLENGE_PREFIX, acmeChallengeEnd, acmeChallengeRouter, serviceCertificatesRouter } from "../routes/service-certificates.js";
import { AcmeError } from "../acme/client.js";
import { MAX_CONCURRENT_ISSUANCES } from "../acme/issuance.js";
import { config } from "../config.js";

const T = "11111111-1111-4111-8111-111111111111";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EVE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const POST = "99999999-9999-4999-8999-999999999999";
const ctx = (over: Record<string, unknown> = {}) => [
  {
    tenant: { id: T, slug: "t-x", lockdownMode: false, boardEnabled: true, accessMode: "member", ...over },
    membership: { id: "m", isOriginator: false, roleId: null },
    role: { permissions: [] },
  },
];
const post = (over: Record<string, unknown> = {}) => ({
  id: POST, tenantId: T, authorId: BOB, board: "private", status: "approved", title: "Pilot", name: "pilot", nodeId: "20",
  proto: "tcp", port: 7000, web: true, tlsMode: "device-public", allowedRoleIds: [],
  certNotAfter: null, certFingerprint: null, certIssuer: null, certWarnedAt: null, ...over,
});

const CSR_DER = Buffer.from([0x30, 0x03, 0x02, 0x01, 0x00]);
const CSR = `-----BEGIN CERTIFICATE REQUEST-----\n${CSR_DER.toString("base64")}\n-----END CERTIFICATE REQUEST-----\n`;
const CHAIN = "-----BEGIN CERTIFICATE-----\nTEVBRg==\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nSVNTVUVS\n-----END CERTIFICATE-----\n";
const NOT_AFTER = new Date("2027-03-12T10:00:00.000Z");
const FP = Array.from({ length: 32 }, () => "AB").join(":");

const app = express();
// As in index.ts
app.set("case sensitive routing", true);
app.use(acmeChallengeRouter);
app.use(ACME_CHALLENGE_PREFIX, acmeChallengeEnd);
const reached = vi.fn();
app.use((_req: Request, _res: Response, next: NextFunction) => {
  reached();
  next();
});
app.use(express.json());
app.use((req: Request, _res: Response, next: NextFunction) => {
  const who = String(req.headers["x-user"] ?? BOB);
  if (req.headers["x-agent"]) {
    (req as unknown as { session: unknown }).session = {};
    (req as unknown as { agentToken: unknown }).agentToken = { id: "a", tenantId: T, userId: who, permissions: [] };
  } else {
    (req as unknown as { session: unknown }).session = req.headers["x-anonymous"] ? {} : { userId: who, did: "did:plc:x" };
  }
  next();
});
app.use(serviceCertificatesRouter);
const server = app.listen(0);
afterAll(() => server.close());
const port = () => (server.address() as AddressInfo).port;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = typeof body === "string";
  const r = await fetch(`http://127.0.0.1:${port()}/api/tenants/${T}${path}`, {
    method,
    headers: { ...(raw ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* a PEM answer */
  }
  return { status: r.status, json, text, headers: r.headers };
}

beforeEach(() => {
  h.results.length = 0;
  h.writes.length = 0;
  vi.clearAllMocks();
  Object.assign(h.domains, { private: "svc.internal", device: "dev.example.com" });
  h.liveHostnames = [];
  h.claimAttempt.mockResolvedValue({ id: "attempt-1" });
  h.finishAttempt.mockResolvedValue(undefined);
  h.issueCertificate.mockResolvedValue({ chain: CHAIN, notAfter: NOT_AFTER, fingerprint: FP });
});

const postUpdate = () => h.writes.find((w) => w.op === "update" && w.table === "service_posts")?.arg as Record<string, unknown> | undefined;
const audits = () => h.logAudit.mock.calls.map(([e]) => e as { action: string; metadata: Record<string, unknown>; tenantId: string; actorUserId: string; targetId: string });
const ISSUE = `/boards/posts/${POST}/certificate`;

describe("POST .../certificate", () => {
  it("issues for the author's CSR, stores expiry and fingerprint, and audits", async () => {
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, { csr: CSR });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ certificate: CHAIN, notAfter: NOT_AFTER.toISOString(), fingerprint: FP });
    expect(h.issueCertificate).toHaveBeenCalledTimes(1);
    const [host, der] = h.issueCertificate.mock.calls[0] as [string, Buffer];
    expect(host).toBe("pilot.dev.example.com");
    expect(Buffer.compare(der, CSR_DER)).toBe(0);
    expect(postUpdate()).toEqual({ certNotAfter: NOT_AFTER, certFingerprint: FP, certIssuer: "public", certWarnedAt: null });
    expect(h.claimAttempt).toHaveBeenCalledWith({ postId: POST, userId: BOB, tenantId: T });
    expect(h.finishAttempt).toHaveBeenCalledWith("attempt-1", true);
    // The claim ends before anything else is written
    expect(h.finishAttempt.mock.invocationCallOrder[0]).toBeGreaterThan(h.issueCertificate.mock.invocationCallOrder[0]);
    expect(h.writes.find((w) => w.op === "insert" && w.table === "device_public_name_holds")?.arg).toEqual({
      name: "pilot", heldUntil: NOT_AFTER, tenantId: T, userId: BOB, postId: POST,
    });
    expect(h.writes.map((w) => w.table)).toEqual(["device_public_name_holds", "service_posts"]);
    expect(audits()).toEqual([
      expect.objectContaining({
        action: "service_certificate_issued", tenantId: T, actorUserId: BOB, targetId: POST,
        metadata: { host: "pilot.dev.example.com", fingerprint: FP, notAfter: NOT_AFTER.toISOString() },
      }),
    ]);
  });

  it("the author's agent token may ask too", async () => {
    h.results.push(ctx(), [post()]);
    expect((await call("POST", ISSUE, { csr: CSR }, { "x-agent": "1" })).status).toBe(200);
  });

  it("is allowed in lockdown: issuance changes no access", async () => {
    h.results.push(ctx({ lockdownMode: true }), [post()]);
    expect((await call("POST", ISSUE, { csr: CSR })).status).toBe(200);
  });

  it("answers PEM only when the client asks for it, with the expiry in a header", async () => {
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, { csr: CSR }, { accept: "application/x-pem-file" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^application\/x-pem-file/);
    expect(r.headers.get("x-certificate-not-after")).toBe(NOT_AFTER.toISOString());
    expect(r.text).toBe(CHAIN);
    expect(r.text.indexOf("TEVBRg==")).toBeLessThan(r.text.indexOf("SVNTVUVS"));

    // curl's default Accept keeps the JSON answer
    h.results.push(ctx(), [post()]);
    const plain = await call("POST", ISSUE, { csr: CSR }, { accept: "*/*" });
    expect(plain.headers.get("content-type")).toMatch(/json/);
    expect(plain.json.certificate).toBe(CHAIN);
  });

  it("takes the CSR as a raw application/pkcs10 body", async () => {
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, CSR, { "content-type": "application/pkcs10", accept: "application/x-pem-file" });
    expect(r.status).toBe(200);
    expect(r.text).toBe(CHAIN);
    expect(Buffer.compare((h.issueCertificate.mock.calls[0] as [string, Buffer])[1], CSR_DER)).toBe(0);
  });

  it("errors stay JSON for a PEM client, and a raw body has the same size limit", async () => {
    h.results.push(ctx(), [post()]);
    const garbage = await call("POST", ISSUE, "not a csr", { "content-type": "application/pkcs10", accept: "application/x-pem-file" });
    expect([garbage.status, garbage.json.code]).toEqual([400, "invalid_csr"]);
    expect(garbage.headers.get("content-type")).toMatch(/json/);

    const big = `-----BEGIN CERTIFICATE REQUEST-----\n${Buffer.alloc(9000, 0x30).toString("base64")}\n-----END CERTIFICATE REQUEST-----\n`;
    h.results.push(ctx(), [post()]);
    const tooBig = await call("POST", ISSUE, big, { "content-type": "application/pkcs10" });
    expect([tooBig.status, tooBig.json.code]).toEqual([400, "invalid_csr"]);
    h.results.push(ctx(), [post()]);
    const tooBigJson = await call("POST", ISSUE, { csr: big });
    expect([tooBigJson.status, tooBigJson.json.code]).toEqual([400, "invalid_csr"]);
    expect(h.claimAttempt).not.toHaveBeenCalled();
  });

  it("only the author: another member, another member's agent token and an unknown post get the same 404", async () => {
    h.results.push(ctx(), [post()]);
    const other = await call("POST", ISSUE, { csr: CSR }, { "x-user": EVE });
    h.results.push(ctx(), [post()]);
    const agent = await call("POST", ISSUE, { csr: CSR }, { "x-user": EVE, "x-agent": "1" });
    h.results.push(ctx(), []);
    const unknown = await call("POST", ISSUE, { csr: CSR });
    h.results.push(ctx(), [post({ status: "removed" })]);
    const removed = await call("POST", ISSUE, { csr: CSR });
    for (const r of [other, agent, unknown, removed]) {
      expect(r.status).toBe(404);
      expect(r.text).toBe(unknown.text);
    }
    expect(h.issueCertificate).not.toHaveBeenCalled();
    expect(h.claimAttempt).not.toHaveBeenCalled();
  });

  it("needs a sign-in, and tailnet membership", async () => {
    expect((await call("POST", ISSUE, { csr: CSR }, { "x-anonymous": "1" })).status).toBe(401);
    h.results.push([]);
    const r = await call("POST", ISSUE, { csr: CSR });
    expect([r.status, r.json.error]).toEqual([404, "Tenant not found"]);
  });

  it.each([["gateway"], ["device"]])("a %s post gets no public certificate", async (tlsMode) => {
    h.results.push(ctx(), [post({ tlsMode })]);
    const r = await call("POST", ISSUE, { csr: CSR });
    expect([r.status, r.json.code]).toEqual([400, "not_device_public"]);
    expect(h.issueCertificate).not.toHaveBeenCalled();
  });

  it("is refused when the coordinator reports no device service domain", async () => {
    h.domains.device = null;
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, { csr: CSR });
    expect([r.status, r.json.code]).toEqual([400, "device_public_unavailable"]);
    expect(h.claimAttempt).not.toHaveBeenCalled();
  });

  it("refuses a host name that is not well formed before any ACME call", async () => {
    h.domains.device = "dev_example..com";
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, { csr: CSR });
    expect([r.status, r.json.code]).toEqual([400, "invalid_host"]);
    expect(h.claimAttempt).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", {}],
    ["a number", { csr: 7 }],
    ["a certificate", { csr: CSR.replace(/CERTIFICATE REQUEST/g, "CERTIFICATE") }],
    ["two requests", { csr: CSR + CSR }],
    ["base64 with other characters", { csr: CSR.replace("MAMCAQA=", "MAMC*QA=") }],
    ["base64 that is not canonical", { csr: "-----BEGIN CERTIFICATE REQUEST-----\nMAMCAQB=\n-----END CERTIFICATE REQUEST-----" }],
    ["bytes that are no DER sequence", { csr: "-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----" }],
  ])("refuses %s as the CSR", async (_name, body) => {
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, body);
    expect([r.status, r.json.code]).toEqual([400, "invalid_csr"]);
    expect(h.claimAttempt).not.toHaveBeenCalled();
  });

  it("answers 429 when a limit is reached, and asks the CA nothing", async () => {
    h.claimAttempt.mockResolvedValue("limited");
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, { csr: CSR });
    expect([r.status, r.json.code]).toEqual([429, "certificate_rate_limited"]);
    expect(h.issueCertificate).not.toHaveBeenCalled();
    expect(postUpdate()).toBeUndefined();
  });

  it("answers 409 while another issuance for the post runs, and asks the CA nothing", async () => {
    h.claimAttempt.mockResolvedValue("in_progress");
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, { csr: CSR });
    expect([r.status, r.json.code]).toEqual([409, "certificate_in_progress"]);
    expect(h.issueCertificate).not.toHaveBeenCalled();
    expect(h.finishAttempt).not.toHaveBeenCalled();
  });

  it("one process runs two orders at most: the third request gets 503 certificate_busy and uses no attempt", async () => {
    expect(MAX_CONCURRENT_ISSUANCES).toBe(2);
    const done: Array<() => void> = [];
    h.issueCertificate.mockImplementation(
      () => new Promise((resolve) => done.push(() => resolve({ chain: CHAIN, notAfter: NOT_AFTER, fingerprint: FP }))),
    );
    const other = "88888888-8888-4888-8888-888888888888";
    h.results.push(ctx(), [post()]);
    const first = call("POST", ISSUE, { csr: CSR });
    await vi.waitFor(() => expect(done).toHaveLength(1));
    h.results.push(ctx(), [post({ id: other, name: "other" })]);
    const second = call("POST", `/boards/posts/${other}/certificate`, { csr: CSR });
    await vi.waitFor(() => expect(done).toHaveLength(2));

    h.results.push(ctx(), [post()]);
    const third = await call("POST", ISSUE, { csr: CSR });
    expect([third.status, third.json.code]).toEqual([503, "certificate_busy"]);
    expect(third.headers.get("retry-after")).toBe("30");
    expect(h.claimAttempt).toHaveBeenCalledTimes(2);

    done.forEach((finish) => finish());
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    // The slots are free again, also after a failure
    h.issueCertificate.mockRejectedValue(new AcmeError("acme_failed", "ACME"));
    for (let i = 0; i < 3; i++) {
      h.results.push(ctx(), [post()]);
      expect((await call("POST", ISSUE, { csr: CSR })).status).toBe(502);
    }
  });

  it("the author check runs before the body is read: a stranger's large raw body gets 404, not the CSR answer", async () => {
    const big = `-----BEGIN CERTIFICATE REQUEST-----\n${Buffer.alloc(9000, 0x30).toString("base64")}\n-----END CERTIFICATE REQUEST-----\n`;
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, big, { "content-type": "application/pkcs10", "x-user": EVE });
    expect(r.status).toBe(404);
    h.results.push([]);
    const outsider = await call("POST", ISSUE, big, { "content-type": "application/pkcs10" });
    expect([outsider.status, outsider.json.error]).toEqual([404, "Tenant not found"]);
  });

  it("tells the author about each certificate, and about no failure", async () => {
    h.results.push(ctx(), [post()]);
    await call("POST", ISSUE, { csr: CSR }, { "x-agent": "1" });
    expect(h.notifyUser).toHaveBeenCalledTimes(1);
    const [tenantId, userId, type, content] = h.notifyUser.mock.calls[0] as [string, string, string, { title: string; body: string }];
    expect([tenantId, userId, type]).toEqual([T, BOB, "service_certificate_issued"]);
    expect(content.body).toContain("pilot.dev.example.com");
    expect(content.body).toContain("2027-03-12");

    h.notifyUser.mockClear();
    h.issueCertificate.mockRejectedValue(new AcmeError("acme_failed", "ACME"));
    h.results.push(ctx(), [post()]);
    await call("POST", ISSUE, { csr: CSR });
    expect(h.notifyUser).not.toHaveBeenCalled();
  });

  it("is refused for a tailnet whose address is the label of the device service domain", async () => {
    const before = config.baseDomain;
    (config as { baseDomain: string }).baseDomain = "example.com";
    try {
      h.liveHostnames = ["quiet-harbor-1234", "dev"];
      h.results.push(ctx(), [post()]);
      const r = await call("POST", ISSUE, { csr: CSR });
      expect([r.status, r.json.code]).toEqual([400, "device_public_unavailable"]);
      expect(h.claimAttempt).not.toHaveBeenCalled();
      h.liveHostnames = ["quiet-harbor-1234"];
      h.results.push(ctx(), [post()]);
      expect((await call("POST", ISSUE, { csr: CSR })).status).toBe(200);
    } finally {
      (config as { baseDomain: string }).baseDomain = before;
    }
  });

  it.each([
    ["acme_challenge_failed", "urn:ietf:params:acme:error:connection"],
    ["acme_rate_limited", "urn:ietf:params:acme:error:rateLimited"],
    ["acme_failed", "urn:ietf:params:acme:error:badCSR"],
  ] as const)("a CA failure is 502 %s with the CA's text, counted and audited", async (code, type) => {
    h.issueCertificate.mockRejectedValue(new AcmeError(code, "ACME", { type, detail: "the CA says no" }));
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, { csr: CSR }, { accept: "application/x-pem-file" });
    expect(r.status).toBe(502);
    expect(r.json).toMatchObject({ code, detail: "the CA says no" });
    expect(h.finishAttempt).toHaveBeenCalledWith("attempt-1", false);
    expect(h.writes.some((w) => w.table === "device_public_name_holds")).toBe(false);
    expect(postUpdate()).toBeUndefined();
    expect(audits()).toEqual([expect.objectContaining({ action: "service_certificate_failed", metadata: { host: "pilot.dev.example.com", code, type } })]);
  });

  it("another failure is a coarse 502 without internal text", async () => {
    h.issueCertificate.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:5432"));
    h.results.push(ctx(), [post()]);
    const r = await call("POST", ISSUE, { csr: CSR });
    expect(r.status).toBe(502);
    expect(r.json).toMatchObject({ code: "acme_failed", detail: null });
    expect(r.text).not.toMatch(/ECONNREFUSED|10\.0\.0\.5/);
    expect(audits()[0].action).toBe("service_certificate_failed");
  });
});

describe("GET /.well-known/acme-challenge/:token", () => {
  const TOKEN = "tok_abcDEF123-xyz";
  const row = (over: Record<string, unknown> = {}) => [
    { token: TOKEN, host: "pilot.dev.example.com", keyAuthorization: `${TOKEN}.thumb`, expiresAt: new Date(Date.now() + 60_000), ...over },
  ];
  /** node:http, because fetch does not send a foreign Host header. */
  const get = (path: string, host: string) =>
    new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: port(), path, headers: { Host: host } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), body }));
      });
      req.on("error", reject);
      req.end();
    });

  it("answers the key authorization as text for the host of the order, with no session", async () => {
    h.results.push(row());
    const r = await get(`/.well-known/acme-challenge/${TOKEN}`, "pilot.dev.example.com");
    expect(r).toMatchObject({ status: 200, body: `${TOKEN}.thumb` });
    expect(r.type).toMatch(/^text\/plain/);
  });

  it("compares the host without case and without the port", async () => {
    h.results.push(row());
    expect((await get(`/.well-known/acme-challenge/${TOKEN}`, "Pilot.Dev.Example.com:80")).status).toBe(200);
  });

  it.each([["control.example.com"], ["other.dev.example.com"], ["pilot.dev.example.com.evil.test"], ["127.0.0.1"]])(
    "is 404 for the host %s",
    async (host) => {
      h.results.push(row());
      const r = await get(`/.well-known/acme-challenge/${TOKEN}`, host);
      expect(r.status).toBe(404);
      expect(r.body).not.toContain("thumb");
    },
  );

  it("is 404 for an expired row, an unknown token and a token of another shape", async () => {
    h.results.push(row({ expiresAt: new Date(Date.now() - 1) }));
    expect((await get(`/.well-known/acme-challenge/${TOKEN}`, "pilot.dev.example.com")).status).toBe(404);
    h.results.push([]);
    expect((await get(`/.well-known/acme-challenge/${TOKEN}`, "pilot.dev.example.com")).status).toBe(404);
    // No query for a token that cannot be one
    h.results.push(row());
    expect((await get("/.well-known/acme-challenge/a%2Fb", "pilot.dev.example.com")).status).toBe(404);
    expect(h.results).toHaveLength(1);
  });

  it("never answers on the dashboard host or the control domain, and asks the database nothing", async () => {
    const cfg = config as { controlDomain?: string };
    const before = cfg.controlDomain;
    cfg.controlDomain = "control.example.net";
    try {
      // A row for these hosts cannot come from an order; the refusal does not depend on that
      for (const host of [new URL(config.publicUrl).hostname, "control.example.net", "CONTROL.example.net:80"]) {
        h.results.length = 0;
        h.results.push(row({ host: host.toLowerCase().replace(/:\d+$/, "") }));
        const r = await get(`/.well-known/acme-challenge/${TOKEN}`, host);
        expect(r.status).toBe(404);
        expect(r.body).not.toContain("thumb");
        expect(h.results).toHaveLength(1);
      }
    } finally {
      cfg.controlDomain = before;
    }
  });

  it("the prefix ends there: another method, a deeper path, the bare prefix and another case never reach the rest of the server", async () => {
    const send = (method: string, path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: port(), path, method, headers: { Host: "pilot.dev.example.com" } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        req.end();
      });
    const paths: Array<[string, string]> = [
      ["POST", `/.well-known/acme-challenge/${TOKEN}`],
      ["PUT", `/.well-known/acme-challenge/${TOKEN}`],
      ["DELETE", `/.well-known/acme-challenge/${TOKEN}`],
      ["GET", `/.well-known/acme-challenge/${TOKEN}/more`],
      ["GET", "/.well-known/acme-challenge"],
      ["GET", "/.well-known/acme-challenge/"],
      ["GET", `/.well-known/ACME-challenge/${TOKEN}`],
      ["GET", "/.Well-Known/Acme-Challenge"],
      ["GET", "/.well-known/acme-challenge/a%2Fb"],
    ];
    for (const [method, path] of paths) expect([method, path, await send(method, path)]).toEqual([method, path, 404]);
    expect(reached).not.toHaveBeenCalled();
    // No lookup for any of them
    expect(h.results).toHaveLength(0);
    // Another path goes on as before
    await send("GET", "/.well-known/jwks.json");
    await send("GET", "/.well-known/acme-challenges/x");
    expect(reached).toHaveBeenCalledTimes(2);
  });
});

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

describe.skipIf(!hasOpenssl)("PUT/DELETE .../certificate-info", () => {
  let tmp: string;
  const pems: Record<string, string> = {};
  function make(name: string, lines: string[]) {
    const conf = join(tmp, `${name}.cnf`);
    writeFileSync(conf, `[req]\ndistinguished_name = dn\nprompt = no\nx509_extensions = v3\n[dn]\nCN = ${name}\n[v3]\n${lines.join("\n")}\n`);
    const run = (...args: string[]) => {
      const r = spawnSync("openssl", args, { encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    run("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(tmp, `${name}.key`));
    run("req", "-new", "-x509", "-sha256", "-key", join(tmp, `${name}.key`), "-days", "30", "-config", conf, "-out", join(tmp, `${name}.crt`));
    pems[name] = readFileSync(join(tmp, `${name}.crt`), "utf8");
  }
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "cert-info-"));
    make("own", ["basicConstraints = critical, CA:FALSE", "subjectAltName = DNS:pilot.svc.internal, DNS:other.svc.internal"]);
    make("public", ["basicConstraints = critical, CA:FALSE", "subjectAltName = DNS:pilot.dev.example.com"]);
    make("wildcard", ["basicConstraints = critical, CA:FALSE", "subjectAltName = DNS:*.svc.internal"]);
    make("cn-only", ["basicConstraints = critical, CA:FALSE"]);
    make("ca", ["basicConstraints = critical, CA:TRUE", "subjectAltName = DNS:pilot.svc.internal"]);
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const INFO = `/boards/posts/${POST}/certificate-info`;

  it("stores expiry and fingerprint of the member's own certificate and resets the warning", async () => {
    const cert = new X509Certificate(pems.own);
    const stored = { certNotAfter: new Date(cert.validTo), certFingerprint: cert.fingerprint256, certIssuer: "own", certWarnedAt: null };
    h.results.push(ctx(), [post({ tlsMode: "device", certWarnedAt: new Date() })], [post({ tlsMode: "device", ...stored })]);
    const r = await call("PUT", INFO, { pem: pems.own });
    expect(r.status).toBe(200);
    expect(postUpdate()).toEqual(stored);
    expect(r.json).toEqual({ certificate: { notAfter: stored.certNotAfter.toISOString(), fingerprint: cert.fingerprint256, issuer: "own" } });
    expect(cert.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  });

  it("a device-public post takes a certificate for its public name", async () => {
    h.results.push(ctx(), [post()], [post()]);
    expect((await call("PUT", INFO, { pem: pems.public }, { "x-agent": "1" })).status).toBe(200);
    expect(postUpdate()).toMatchObject({ certIssuer: "public" });
    // The private name is not the name of this post
    h.results.push(ctx(), [post()]);
    expect((await call("PUT", INFO, { pem: pems.own })).json.reason).toBe("name_mismatch");
  });

  it.each([
    ["public", "name_mismatch"],
    ["wildcard", "name_mismatch"],
    ["cn-only", "name_mismatch"],
    ["ca", "is_a_ca"],
  ])("refuses the %s certificate for pilot.svc.internal: %s", async (name, reason) => {
    h.results.push(ctx(), [post({ tlsMode: "device" })]);
    const r = await call("PUT", INFO, { pem: pems[name] });
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ code: "invalid_certificate", reason });
    expect(postUpdate()).toBeUndefined();
  });

  it("refuses two blocks, garbage, a large input and a body without pem", async () => {
    for (const [pem, reason] of [
      [pems.own + pems.own, "not_one_certificate"],
      ["garbage", "not_one_certificate"],
      ["-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", "unparseable"],
      [pems.own + "\n".repeat(9000), "too_large"],
    ]) {
      h.results.push(ctx(), [post({ tlsMode: "device" })]);
      const r = await call("PUT", INFO, { pem });
      expect([r.status, r.json.reason]).toEqual([400, reason]);
    }
    h.results.push(ctx(), [post({ tlsMode: "device" })]);
    expect((await call("PUT", INFO, {})).json.error).toBe("Invalid body");
    expect(postUpdate()).toBeUndefined();
  });

  it("is for device-mode posts of the author only", async () => {
    h.results.push(ctx(), [post({ tlsMode: "gateway" })]);
    expect((await call("PUT", INFO, { pem: pems.own })).json.code).toBe("not_device_mode");
    h.results.push(ctx(), [post({ tlsMode: "device" })]);
    expect((await call("PUT", INFO, { pem: pems.own }, { "x-user": EVE })).status).toBe(404);
    h.results.push(ctx(), [post({ tlsMode: "device" })]);
    expect((await call("DELETE", INFO, undefined, { "x-user": EVE })).status).toBe(404);
    h.domains.private = null;
    h.results.push(ctx(), [post({ tlsMode: "device" })]);
    expect((await call("PUT", INFO, { pem: pems.own })).json.code).toBe("device_mode_unavailable");
    expect(postUpdate()).toBeUndefined();
  });

  it("DELETE clears the record", async () => {
    h.results.push(ctx(), [post({ tlsMode: "device", certNotAfter: new Date() })]);
    const r = await call("DELETE", INFO);
    expect([r.status, r.json]).toEqual([200, { certificate: null }]);
    expect(postUpdate()).toEqual({ certNotAfter: null, certFingerprint: null, certIssuer: null, certWarnedAt: null });
  });
});

describe("the stored record follows the post", () => {
  it("the update after issuance names the post, the mode and the name it was issued for", async () => {
    const wheres: SQL[] = [];
    const dbModule = await import("../db/index.js");
    const original = dbModule.db.update;
    (dbModule.db as unknown as { update: unknown }).update = () => {
      const proxy: unknown = new Proxy(function () {}, {
        get: (_t, prop) =>
          prop === "then"
            ? (res: (v: unknown) => unknown) => Promise.resolve([]).then(res)
            : (...args: unknown[]) => {
                if (prop === "where") wheres.push(args[0] as SQL);
                return proxy;
              },
      });
      return proxy;
    };
    try {
      h.results.push(ctx(), [post()]);
      expect((await call("POST", ISSUE, { csr: CSR })).status).toBe(200);
    } finally {
      (dbModule.db as unknown as { update: unknown }).update = original;
    }
    const q = new PgDialect().sqlToQuery(wheres[0]);
    expect(q.sql).toMatch(/"id" = \$1 and .*"tls_mode" = \$2 and .*"name" = \$3 and .*"status" <> \$4/);
    expect(q.params).toEqual([POST, "device-public", "pilot", "removed"]);
  });
});
