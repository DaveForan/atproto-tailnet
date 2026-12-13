/**
 * Device TLS mode of web service posts (ADR-0041, phase 1): what the routes accept, list and audit.
 * The DB is a chainable mock: each awaited query resolves to the next `results` entry.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type { AddressInfo } from "node:net";

const { results, writes, chain, tableName, syncTenantAccess, logAudit, domains, nameHeldByOther } = vi.hoisted(() => {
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
  const domains = {
    gateway: true,
    service: "svc.ts.example.com" as string | null,
    private: "svc.internal" as string | null,
    device: "dev.example.com" as string | null,
  };
  return {
    results, writes, chain, tableName, syncTenantAccess: vi.fn(async () => true), logAudit: vi.fn(), domains,
    nameHeldByOther: vi.fn(async (..._args: unknown[]) => false),
  };
});

vi.mock("../db/index.js", () => ({
  db: {
    select: () => chain("select"),
    insert: (t: unknown) => chain("insert", tableName(t)),
    update: (t: unknown) => chain("update", tableName(t)),
    delete: (t: unknown) => chain("delete", tableName(t)),
  },
  pool: {},
}));
vi.mock("../access/sync.js", () => ({ syncTenantAccess }));
vi.mock("../acme/name-holds.js", () => ({ nameHeldByOther }));
vi.mock("../audit/log.js", () => ({ logAudit }));
vi.mock("../access/devices.js", () => ({
  listUserDevices: async () => [{ id: "20", name: "bob-laptop", address: "100.64.0.20", online: true }],
  listTenantDevices: async () => [{ id: "20", name: "bob-laptop", address: "100.64.0.20", online: true }],
}));
vi.mock("../notifications/service.js", () => ({ notify: vi.fn(), notifyUser: vi.fn() }));
vi.mock("../orchestrator/control-client.js", () => ({ getCoordinatorClient: () => ({ gatewayAddress: async () => "100.64.0.1" }) }));
vi.mock("../orchestrator/gateway.js", () => ({
  httpsServicesAvailable: async () => domains.gateway,
  httpsServiceDomain: async () => (domains.gateway ? domains.service : null),
  privateServiceDomain: async () => domains.private,
  deviceServiceDomain: async () => domains.device,
}));

import express from "express";
import type { Request, Response, NextFunction } from "express";
import { boardsRouter } from "../routes/boards.js";
import { deviceServiceHost, isDeviceTlsMode, serviceUrl } from "../shared/service-url.js";

const T = "11111111-1111-4111-8111-111111111111";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const POST = "99999999-9999-4999-8999-999999999999";
const ctx = () => [
  {
    tenant: { id: T, slug: "t-x", lockdownMode: false, boardEnabled: true, accessMode: "member", requireServiceApproval: true },
    membership: { id: "m", isOriginator: false, roleId: null },
    role: { permissions: ["create_posts"] },
  },
];
const post = (over: Record<string, unknown> = {}) => ({
  id: POST, tenantId: T, authorId: BOB, board: "private", status: "approved", title: "Pilot", name: "pilot", nodeId: "20",
  proto: "tcp", port: 7000, web: true, tlsMode: "gateway", allowedRoleIds: [],
  certNotAfter: null, certFingerprint: null, certIssuer: null, certWarnedAt: null, ...over,
});
const CERT = { certNotAfter: new Date("2027-01-01T00:00:00Z"), certFingerprint: "AB:CD", certIssuer: "own", certWarnedAt: new Date("2026-12-01T00:00:00Z") };
const CERT_COLUMNS = ["certNotAfter", "certFingerprint", "certIssuer", "certWarnedAt"];
const CLEARED = { certNotAfter: null, certFingerprint: null, certIssuer: null, certWarnedAt: null };
/** A query that fails as PostgreSQL does for a unique index. `wrapped`: inside Drizzle's query error. */
const uniqueViolation = (constraint: string, wrapped = true) => {
  const pg = Object.assign(new Error("duplicate key value"), { code: "23505", constraint });
  const err = wrapped ? Object.assign(new Error("Failed query"), { cause: pg }) : pg;
  return { then: (_res: unknown, rej: (e: unknown) => void) => rej(err) };
};

const app = express();
app.use(express.json());
app.use((req: Request, _res: Response, next: NextFunction) => {
  (req as unknown as { session: Record<string, unknown> }).session = { userId: BOB, did: "did:plc:x" };
  next();
});
app.use(boardsRouter);
const server = app.listen(0);
afterAll(() => server.close());

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/tenants/${T}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}

beforeEach(() => {
  results.length = 0;
  writes.length = 0;
  vi.clearAllMocks();
  nameHeldByOther.mockResolvedValue(false);
  Object.assign(domains, { gateway: true, service: "svc.ts.example.com", private: "svc.internal", device: "dev.example.com" });
});

const inserted = () => writes.find((w) => w.op === "insert" && w.table === "service_posts")?.arg as Record<string, unknown> | undefined;
const updated = () => writes.find((w) => w.op === "update" && w.table === "service_posts")?.arg as Record<string, unknown> | undefined;
const modeAudits = () => logAudit.mock.calls.filter(([e]) => e.metadata?.operation === "service_post_tls_mode_changed");

describe("serviceUrl", () => {
  const d = { serviceDomain: "svc.ts.example.com", privateServiceDomain: "svc.internal" };
  const all = { ...d, deviceServiceDomain: "dev.example.com" };
  it("device-public mode is the name under the device service domain, with the port unless it is 443", () => {
    expect(serviceUrl({ web: true, name: "shop", port: 7000, tlsMode: "device-public" }, all)).toBe("https://shop.dev.example.com:7000");
    expect(serviceUrl({ web: true, name: "shop", port: 443, tlsMode: "device-public" }, all)).toBe("https://shop.dev.example.com");
    // Never the private domain, and nothing without the device domain
    expect(serviceUrl({ web: true, name: "shop", port: 7000, tlsMode: "device-public" }, d)).toBeNull();
    expect(serviceUrl({ web: true, name: "shop", port: 7000, tlsMode: "device-public" }, { ...all, deviceServiceDomain: null })).toBeNull();
    expect(serviceUrl({ web: false, name: "shop", port: 7000, tlsMode: "device-public" }, all)).toBeNull();
  });
  it("deviceServiceHost is the certificate name of the two device modes only", () => {
    expect(deviceServiceHost({ web: true, name: "pilot", port: 7000, tlsMode: "device" }, all)).toBe("pilot.svc.internal");
    expect(deviceServiceHost({ web: true, name: "shop", port: 7000, tlsMode: "device-public" }, all)).toBe("shop.dev.example.com");
    expect(deviceServiceHost({ web: true, name: "notes", port: 3000, tlsMode: "gateway" }, all)).toBeNull();
    expect(deviceServiceHost({ web: true, name: "notes", port: 3000 }, all)).toBeNull();
    expect(deviceServiceHost({ web: false, name: "shop", port: 7000, tlsMode: "device-public" }, all)).toBeNull();
    expect(isDeviceTlsMode("device")).toBe(true);
    expect(isDeviceTlsMode("device-public")).toBe(true);
    expect(isDeviceTlsMode("gateway")).toBe(false);
    expect(isDeviceTlsMode(null)).toBe(false);
  });
  it("gateway mode is the name under the service domain", () => {
    expect(serviceUrl({ web: true, name: "notes", port: 3000, tlsMode: "gateway" }, d)).toBe("https://notes.svc.ts.example.com");
    expect(serviceUrl({ web: true, name: "notes", port: 3000 }, d)).toBe("https://notes.svc.ts.example.com");
  });
  it("device mode is the name under the private service domain, with the port unless it is 443", () => {
    expect(serviceUrl({ web: true, name: "pilot", port: 7000, tlsMode: "device" }, d)).toBe("https://pilot.svc.internal:7000");
    expect(serviceUrl({ web: true, name: "pilot", port: 443, tlsMode: "device" }, d)).toBe("https://pilot.svc.internal");
  });
  it("is null without the domain of the mode, a name or web", () => {
    expect(serviceUrl({ web: true, name: "pilot", port: 7000, tlsMode: "device" }, { ...d, privateServiceDomain: null })).toBeNull();
    expect(serviceUrl({ web: true, name: "notes", port: 3000 }, { ...d, serviceDomain: null })).toBeNull();
    expect(serviceUrl({ web: false, name: "notes", port: 3000, tlsMode: "device" }, d)).toBeNull();
    expect(serviceUrl({ web: true, name: null, port: 3000 }, d)).toBeNull();
  });
});

describe("creating a post", () => {
  const body = { board: "private", title: "Pilot", nodeId: "20", port: 7000, name: "pilot", web: true };

  it("stores gateway mode by default", async () => {
    results.push(ctx(), [], [], [post()]);
    expect((await call("POST", "/boards/posts", body)).status).toBe(201);
    expect(inserted()).toMatchObject({ web: true, tlsMode: "gateway" });
  });

  it("stores device mode for a private web service, with no gateway on the instance", async () => {
    domains.gateway = false;
    results.push(ctx(), [], [], [post({ tlsMode: "device" })]);
    const r = await call("POST", "/boards/posts", { ...body, tlsMode: "device" });
    expect(r.status).toBe(201);
    expect(inserted()).toMatchObject({ web: true, tlsMode: "device", board: "private", status: "approved" });
    expect(syncTenantAccess).toHaveBeenCalledWith(T);
  });

  it("device mode needs web", async () => {
    for (const web of [false, undefined]) {
      results.length = 0;
      results.push(ctx(), []);
      const r = await call("POST", "/boards/posts", { ...body, web, tlsMode: "device" });
      expect(r.status).toBe(400);
      expect(r.json.code).toBe("device_mode_needs_web");
    }
    expect(inserted()).toBeUndefined();
  });

  it("device mode on the public board is refused", async () => {
    results.push(ctx(), []);
    const r = await call("POST", "/boards/posts", { ...body, board: "public", tlsMode: "device" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("device_mode_private_only");
    expect(r.json.error).toMatch(/private board only/);
    expect(inserted()).toBeUndefined();
  });

  it("device mode is refused when the coordinator reports no private service domain", async () => {
    domains.private = null;
    results.push(ctx(), []);
    const r = await call("POST", "/boards/posts", { ...body, tlsMode: "device" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("device_mode_unavailable");
    expect(inserted()).toBeUndefined();
  });

  it("device mode still needs TCP, and an unknown mode is invalid", async () => {
    results.push(ctx(), []);
    expect((await call("POST", "/boards/posts", { ...body, proto: "udp", tlsMode: "device" })).json.code).toBe("web_needs_tcp");
    results.length = 0;
    results.push(ctx());
    expect((await call("POST", "/boards/posts", { ...body, tlsMode: "passthrough" })).status).toBe(400);
  });

  it("gateway mode still needs the gateway", async () => {
    domains.gateway = false;
    results.push(ctx(), []);
    expect((await call("POST", "/boards/posts", body)).json.code).toBe("web_unavailable");
  });

  it("stores device-public mode for a private web service, with no gateway and no private domain", async () => {
    domains.gateway = false;
    domains.private = null;
    results.push(ctx(), [], [], [post({ tlsMode: "device-public" })]);
    const r = await call("POST", "/boards/posts", { ...body, tlsMode: "device-public" });
    expect(r.status).toBe(201);
    expect(inserted()).toMatchObject({ web: true, tlsMode: "device-public", board: "private", status: "approved" });
    expect(r.json).toMatchObject({ tlsMode: "device-public", certificate: null });
    expect(syncTenantAccess).toHaveBeenCalledWith(T);
  });

  it("device-public mode is refused when the coordinator reports no device service domain", async () => {
    domains.device = null;
    results.push(ctx(), []);
    const r = await call("POST", "/boards/posts", { ...body, tlsMode: "device-public" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("device_public_unavailable");
    expect(inserted()).toBeUndefined();
  });

  it("device-public mode has the rules of device mode: web, private board, TCP", async () => {
    results.push(ctx(), []);
    expect((await call("POST", "/boards/posts", { ...body, web: false, tlsMode: "device-public" })).json.code).toBe("device_mode_needs_web");
    results.length = 0;
    results.push(ctx(), []);
    expect((await call("POST", "/boards/posts", { ...body, board: "public", tlsMode: "device-public" })).json.code).toBe("device_mode_private_only");
    results.length = 0;
    results.push(ctx(), []);
    expect((await call("POST", "/boards/posts", { ...body, proto: "udp", tlsMode: "device-public" })).json.code).toBe("web_needs_tcp");
    expect(inserted()).toBeUndefined();
  });

  it.each([[true], [false]])("a device-public name that another post on the instance has is 409 name_taken (wrapped error: %s)", async (wrapped) => {
    results.push(ctx(), [], [], uniqueViolation("service_posts_device_public_name_idx", wrapped));
    const r = await call("POST", "/boards/posts", { ...body, tlsMode: "device-public" });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("name_taken");
  });

  it("a name the member already uses keeps the earlier 409 without a code", async () => {
    results.push(ctx(), [], [], uniqueViolation("service_posts_private_name_idx"));
    const r = await call("POST", "/boards/posts", { ...body, tlsMode: "device-public" });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ error: "That service name is already in use" });
  });
});

describe("changing a post", () => {
  it("a change to device mode is stored, pushed and audited", async () => {
    results.push(ctx(), [post()], [post({ tlsMode: "device" })]);
    const r = await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device" });
    expect(r.status).toBe(200);
    expect(updated()).toMatchObject({ tlsMode: "device" });
    expect(syncTenantAccess).toHaveBeenCalledWith(T);
    expect(modeAudits()).toHaveLength(1);
    expect(modeAudits()[0][0]).toMatchObject({ tenantId: T, actorUserId: BOB, metadata: { postId: POST, from: "gateway", to: "device" } });
  });

  it("a change back to gateway mode is audited too, and needs the gateway", async () => {
    results.push(ctx(), [post({ tlsMode: "device" })], [post()]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "gateway" })).status).toBe(200);
    expect(modeAudits()[0][0].metadata).toMatchObject({ from: "device", to: "gateway" });

    domains.gateway = false;
    results.push(ctx(), [post({ tlsMode: "device" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "gateway" })).json.code).toBe("web_unavailable");
  });

  it("the same mode again writes no audit entry", async () => {
    results.push(ctx(), [post({ tlsMode: "device" })], [post({ tlsMode: "device", title: "New" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device", title: "New" })).status).toBe(200);
    expect(modeAudits()).toHaveLength(0);
  });

  it("a public post cannot change to device mode", async () => {
    results.push(ctx(), [post({ board: "public" })]);
    const r = await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("device_mode_private_only");
    expect(updated()).toBeUndefined();
  });

  it("a device-mode post cannot move to the public board", async () => {
    results.push(ctx(), [post({ tlsMode: "device" })]);
    const r = await call("PATCH", `/boards/posts/${POST}`, { board: "public" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("device_mode_private_only");
    expect(updated()).toBeUndefined();
  });

  it("device mode needs web: a post that is not a web service, or stops being one, is refused", async () => {
    results.push(ctx(), [post({ web: false })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device" })).json.code).toBe("device_mode_needs_web");
    results.push(ctx(), [post({ tlsMode: "device" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { web: false })).json.code).toBe("device_mode_needs_web");
    expect(updated()).toBeUndefined();
    // Web and the mode can change in one request
    results.push(ctx(), [post({ web: false })], [post({ tlsMode: "device" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { web: true, tlsMode: "device" })).status).toBe(200);
  });

  it("a change to device mode is refused without the private service domain; a post already in device mode can still change", async () => {
    domains.private = null;
    results.push(ctx(), [post()]);
    const r = await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("device_mode_unavailable");
    results.push(ctx(), [post({ tlsMode: "device" })], [post({ tlsMode: "device", title: "New" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { title: "New" })).status).toBe(200);
  });

  it("a new port of a device-mode post is pushed: the record and the rule carry the port", async () => {
    results.push(ctx(), [post({ tlsMode: "device" })], [post({ tlsMode: "device", port: 7001 })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { port: 7001 })).status).toBe(200);
    expect(syncTenantAccess).toHaveBeenCalledWith(T);
  });
});

describe("changing to and from device-public", () => {
  it("device to device-public is stored, pushed, audited, and drops the certificate on record", async () => {
    results.push(ctx(), [post({ tlsMode: "device", ...CERT })], [post({ tlsMode: "device-public" })]);
    const r = await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device-public" });
    expect(r.status).toBe(200);
    expect(updated()).toMatchObject({ tlsMode: "device-public", ...CLEARED });
    // The record changes (public_cert), so names are pushed again
    expect(syncTenantAccess).toHaveBeenCalledWith(T);
    expect(modeAudits()[0][0].metadata).toMatchObject({ from: "device", to: "device-public" });
    expect(r.json.certificate).toBeNull();
  });

  it("back to device mode, and to gateway mode, drops the certificate too", async () => {
    results.push(ctx(), [post({ tlsMode: "device-public", ...CERT, certIssuer: "public" })], [post({ tlsMode: "device" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device" })).status).toBe(200);
    expect(updated()).toMatchObject({ tlsMode: "device", ...CLEARED });
    expect(syncTenantAccess).toHaveBeenCalledWith(T);
    writes.length = 0;
    results.push(ctx(), [post({ tlsMode: "device-public", ...CERT })], [post()]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "gateway" })).status).toBe(200);
    expect(updated()).toMatchObject({ tlsMode: "gateway", ...CLEARED });
  });

  it("a new name drops the certificate; another change keeps it", async () => {
    results.push(ctx(), [post({ tlsMode: "device", ...CERT })], [], [post({ tlsMode: "device", name: "cockpit" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { name: "cockpit" })).status).toBe(200);
    expect(updated()).toMatchObject({ name: "cockpit", ...CLEARED });
    writes.length = 0;
    results.push(ctx(), [post({ tlsMode: "device", ...CERT })], [], [post({ tlsMode: "device", ...CERT, title: "New", port: 7001 })]);
    const kept = await call("PATCH", `/boards/posts/${POST}`, { title: "New", port: 7001, name: "pilot", tlsMode: "device" });
    expect(kept.status).toBe(200);
    for (const column of CERT_COLUMNS) expect(updated()).not.toHaveProperty(column);
    expect(kept.json.certificate).toEqual({ notAfter: "2027-01-01T00:00:00.000Z", fingerprint: "AB:CD", issuer: "own" });
  });

  it("a change to device-public needs the device service domain; a post already in the mode can still change", async () => {
    domains.device = null;
    results.push(ctx(), [post({ tlsMode: "device" })]);
    const r = await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device-public" });
    expect([r.status, r.json.code]).toEqual([400, "device_public_unavailable"]);
    expect(updated()).toBeUndefined();
    results.push(ctx(), [post({ tlsMode: "device-public" })], [post({ tlsMode: "device-public", title: "New" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { title: "New" })).status).toBe(200);
    // Back to device mode needs the private domain
    domains.private = null;
    results.push(ctx(), [post({ tlsMode: "device-public" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device" })).json.code).toBe("device_mode_unavailable");
  });

  it("a device-public post cannot go to the public board or stop being a web service, and a public post cannot take the mode", async () => {
    results.push(ctx(), [post({ tlsMode: "device-public" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { board: "public" })).json.code).toBe("device_mode_private_only");
    results.push(ctx(), [post({ tlsMode: "device-public" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { web: false })).json.code).toBe("device_mode_needs_web");
    results.push(ctx(), [post({ board: "public" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device-public" })).json.code).toBe("device_mode_private_only");
    expect(updated()).toBeUndefined();
  });

  it("a name whose certificate is still valid in other hands is 409 name_taken, with the body of a live conflict", async () => {
    const live = { error: "That name is taken on this instance. A public certificate needs a name that no other service has", code: "name_taken" };
    const body = { board: "private", title: "Pilot", nodeId: "20", port: 7000, name: "pilot", web: true };
    nameHeldByOther.mockResolvedValue(true);
    // A new post
    results.push(ctx());
    const created = await call("POST", "/boards/posts", { ...body, tlsMode: "device-public" });
    expect([created.status, created.json]).toEqual([409, live]);
    expect(nameHeldByOther).toHaveBeenLastCalledWith("pilot", { tenantId: T, userId: BOB, postId: null });
    expect(inserted()).toBeUndefined();
    // A change of mode
    results.push(ctx(), [post({ tlsMode: "device" })]);
    const mode = await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device-public" });
    expect([mode.status, mode.json]).toEqual([409, live]);
    expect(nameHeldByOther).toHaveBeenLastCalledWith("pilot", { tenantId: T, userId: BOB, postId: POST });
    // A new name in the mode
    results.push(ctx(), [post({ tlsMode: "device-public" })], []);
    const renamed = await call("PATCH", `/boards/posts/${POST}`, { name: "shop" });
    expect([renamed.status, renamed.json]).toEqual([409, live]);
    expect(nameHeldByOther).toHaveBeenLastCalledWith("shop", { tenantId: T, userId: BOB, postId: POST });
    expect(updated()).toBeUndefined();
    expect(syncTenantAccess).not.toHaveBeenCalled();
  });

  it("holds are for device-public names only, and a change that keeps name and mode asks nothing", async () => {
    nameHeldByOther.mockResolvedValue(true);
    const body = { board: "private", title: "Pilot", nodeId: "20", port: 7000, name: "pilot", web: true };
    results.push(ctx(), [], [], [post({ tlsMode: "device" })]);
    expect((await call("POST", "/boards/posts", { ...body, tlsMode: "device" })).status).toBe(201);
    results.push(ctx(), [post({ tlsMode: "device-public" })], [post({ tlsMode: "device-public", port: 7001 })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { port: 7001 })).status).toBe(200);
    results.push(ctx(), [post({ tlsMode: "device-public" })], [post({ tlsMode: "device" })]);
    expect((await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device" })).status).toBe(200);
    expect(nameHeldByOther).not.toHaveBeenCalled();
  });

  it("taking the mode, or a new name in the mode, is 409 name_taken when the instance has the name", async () => {
    results.push(ctx(), [post({ tlsMode: "device" })], uniqueViolation("service_posts_device_public_name_idx"));
    const mode = await call("PATCH", `/boards/posts/${POST}`, { tlsMode: "device-public" });
    expect([mode.status, mode.json.code]).toEqual([409, "name_taken"]);
    results.push(ctx(), [post({ tlsMode: "device-public" })], [], uniqueViolation("service_posts_device_public_name_idx", false));
    const name = await call("PATCH", `/boards/posts/${POST}`, { name: "shop" });
    expect([name.status, name.json.code]).toEqual([409, "name_taken"]);
    expect(syncTenantAccess).not.toHaveBeenCalled();
  });
});

describe("certificate data is for the author only", () => {
  it("my posts carry `certificate` and never the columns; the form gets the device service domain", async () => {
    results.push(ctx(), [
      post({ id: "p-own", tlsMode: "device", ...CERT }),
      post({ id: "p-public", name: "shop", tlsMode: "device-public", ...CERT, certIssuer: "public", certWarnedAt: null }),
      post({ id: "p-none", name: "bare", tlsMode: "device" }),
      post({ id: "p-gateway", name: "notes", port: 3000 }),
    ]);
    const r = await call("GET", "/boards/mine");
    expect(r.json.deviceServiceDomain).toBe("dev.example.com");
    const posts = r.json.posts as Array<Record<string, unknown>>;
    expect(posts.map((p) => [p.id, p.url, p.certificate])).toEqual([
      ["p-own", "https://pilot.svc.internal:7000", { notAfter: "2027-01-01T00:00:00.000Z", fingerprint: "AB:CD", issuer: "own" }],
      ["p-public", "https://shop.dev.example.com:7000", { notAfter: "2027-01-01T00:00:00.000Z", fingerprint: "AB:CD", issuer: "public" }],
      ["p-none", "https://bare.svc.internal:7000", null],
      ["p-gateway", "https://notes.svc.ts.example.com", null],
    ]);
    for (const p of posts) for (const column of CERT_COLUMNS) expect(p).not.toHaveProperty(column);
    domains.device = null;
    results.push(ctx(), []);
    expect((await call("GET", "/boards/mine")).json.deviceServiceDomain).toBeNull();
  });

  it("the review queue, a review answer and the public board carry no certificate data", async () => {
    const reviewer = () => [{ ...ctx()[0], role: { permissions: ["approve_services"] } }];
    results.push(reviewer(), [{ post: post({ board: "public", status: "pending", ...CERT }), authorHandle: "bob.test" }]);
    const pending = await call("GET", "/boards/pending");
    expect((pending.json.posts as unknown[]).length).toBe(1);
    results.push(reviewer(), [post({ board: "public", status: "pending", ...CERT })], [post({ board: "public", ...CERT })]);
    const approved = await call("POST", `/boards/posts/${POST}/approve`);
    expect(approved.status).toBe(200);
    results.push(ctx(), [{ post: post({ board: "public", name: "notes", port: 3000, ...CERT }), authorHandle: "bob.test", authorName: null }], []);
    const board = await call("GET", "/boards/public");
    expect((board.json.posts as unknown[]).length).toBe(1);
    for (const answer of [pending, approved, board]) {
      const text = JSON.stringify(answer.json);
      expect(text).not.toMatch(/cert|AB:CD|2027-01-01/i);
    }
  });
});

describe("listings", () => {
  it("my posts carry the mode and the full URL, and the private service domain for the form", async () => {
    results.push(ctx(), [
      post({ id: "p-device", tlsMode: "device" }),
      post({ id: "p-443", name: "site", port: 443, tlsMode: "device" }),
      post({ id: "p-gateway", name: "notes", port: 3000 }),
      post({ id: "p-plain", name: "db", port: 5432, web: false }),
    ]);
    const r = await call("GET", "/boards/mine");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ serviceDomain: "svc.ts.example.com", privateServiceDomain: "svc.internal" });
    const posts = r.json.posts as Array<Record<string, unknown>>;
    expect(posts.map((p) => [p.id, p.tlsMode, p.url])).toEqual([
      ["p-device", "device", "https://pilot.svc.internal:7000"],
      ["p-443", "device", "https://site.svc.internal"],
      ["p-gateway", "gateway", "https://notes.svc.ts.example.com"],
      ["p-plain", "gateway", null],
    ]);
  });

  it("without the private service domain the form gets null", async () => {
    domains.private = null;
    results.push(ctx(), []);
    expect((await call("GET", "/boards/mine")).json.privateServiceDomain).toBeNull();
  });

  it("the public board gives the mode and the gateway URL to the author", async () => {
    results.push(ctx(), [{ post: post({ board: "public", name: "notes", port: 3000 }), authorHandle: "bob.test", authorName: null }], []);
    const posts = (await call("GET", "/boards/public")).json.posts as Array<Record<string, unknown>>;
    expect(posts[0]).toMatchObject({ tlsMode: "gateway", url: "https://notes.svc.ts.example.com" });
  });
});
