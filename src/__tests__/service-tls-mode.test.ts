/**
 * Device TLS mode of web service posts (ADR-0041, phase 1): what the routes accept, list and audit.
 * The DB is a chainable mock: each awaited query resolves to the next `results` entry.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type { AddressInfo } from "node:net";

const { results, writes, chain, tableName, syncTenantAccess, logAudit, domains } = vi.hoisted(() => {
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
  const domains = { gateway: true, service: "svc.ts.example.com" as string | null, private: "svc.internal" as string | null };
  return { results, writes, chain, tableName, syncTenantAccess: vi.fn(async () => true), logAudit: vi.fn(), domains };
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
}));

import express from "express";
import type { Request, Response, NextFunction } from "express";
import { boardsRouter } from "../routes/boards.js";
import { serviceUrl } from "../shared/service-url.js";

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
  proto: "tcp", port: 7000, web: true, tlsMode: "gateway", allowedRoleIds: [], ...over,
});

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
  Object.assign(domains, { gateway: true, service: "svc.ts.example.com", private: "svc.internal" });
});

const inserted = () => writes.find((w) => w.op === "insert" && w.table === "service_posts")?.arg as Record<string, unknown> | undefined;
const updated = () => writes.find((w) => w.op === "update" && w.table === "service_posts")?.arg as Record<string, unknown> | undefined;
const modeAudits = () => logAudit.mock.calls.filter(([e]) => e.metadata?.operation === "service_post_tls_mode_changed");

describe("serviceUrl", () => {
  const d = { serviceDomain: "svc.ts.example.com", privateServiceDomain: "svc.internal" };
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
