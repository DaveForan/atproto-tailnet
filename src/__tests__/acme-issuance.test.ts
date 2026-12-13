/** ACME account storage, issuance limits and the HTTP-01 answer rows (ADR-0044). The DB is a queue of results. */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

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
          if (op === "delete" && prop === "where") writes.push({ op, table: tbl, method: "where", arg: args[0] });
          if (prop === "set" || prop === "values") writes.push({ op, table: tbl, method: String(prop), arg: args[0] });
          return proxy;
        };
      },
    });
    return proxy;
  }
  return {
    results, writes, chain, tableName,
    /** Open transactions and pool clients: each one is a database connection in use. */
    held: 0,
    connects: 0,
    executed: [] as unknown[],
    heldAtAccount: [] as number[],
    clients: [] as Array<{ accountUrl?: string | null; accountKey: unknown }>,
    issue: vi.fn(),
  };
});

vi.mock("../db/index.js", () => ({
  db: {
    select: () => h.chain("select"),
    insert: (t: unknown) => h.chain("insert", h.tableName(t)),
    update: (t: unknown) => h.chain("update", h.tableName(t)),
    delete: (t: unknown) => h.chain("delete", h.tableName(t)),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      h.held++;
      try {
        return await fn({
          select: () => h.chain("select"),
          insert: (t: unknown) => h.chain("insert", h.tableName(t)),
          update: (t: unknown) => h.chain("update", h.tableName(t)),
          execute: async (q: unknown) => void h.executed.push(q),
        });
      } finally {
        h.held--;
      }
    },
  },
  pool: {
    connect: async () => {
      h.connects++;
      h.held++;
      return { query: async () => ({ rows: [] }), release: () => void h.held-- };
    },
  },
}));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../acme/client.js", async (orig) => {
  const real = await orig<typeof import("../acme/client.js")>();
  class FakeClient {
    accountUrl: string | null;
    constructor(readonly opts: { accountUrl?: string | null; accountKey: unknown }) {
      this.accountUrl = opts.accountUrl ?? null;
      h.clients.push(opts);
    }
    async ensureAccount() {
      h.heldAtAccount.push(h.held);
      this.accountUrl ??= "https://ca.test/acct/7";
      return this.accountUrl;
    }
    issue = h.issue;
  }
  return { ...real, AcmeClient: FakeClient };
});

import {
  accountEncryptionKey,
  claimAttempt,
  finishAttempt,
  issueCertificate,
  loadAcmeClient,
  sweepAcmeState,
  takeIssuanceSlot,
  MAX_ATTEMPTS_PER_INSTANCE,
  MAX_ATTEMPTS_PER_POST,
  MAX_ATTEMPTS_PER_TENANT,
  MAX_ATTEMPTS_PER_USER,
  MAX_CONCURRENT_ISSUANCES,
  MAX_ISSUED_PER_WEEK,
  STALE_CLAIM_MS,
} from "../acme/issuance.js";
import { AcmeError } from "../acme/client.js";
import { LOCK_CERTIFICATE_ATTEMPTS } from "../db/locks.js";
import { loadPrivateKey } from "../identity/keys.js";
import { config } from "../config.js";

beforeEach(() => {
  h.results.length = 0;
  h.writes.length = 0;
  h.held = 0;
  h.connects = 0;
  h.executed.length = 0;
  h.heldAtAccount.length = 0;
  h.clients.length = 0;
  vi.clearAllMocks();
});

const POST = "99999999-9999-4999-8999-999999999999";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OWNER = { postId: POST, userId: BOB, tenantId: TENANT };
const counts = (over: Partial<Record<"post" | "user" | "tenant" | "hour" | "issued", number>> = {}) => [{ post: 0, user: 0, tenant: 0, hour: 0, issued: 0, ...over }];
const text = (q: unknown) => new PgDialect().sqlToQuery(q as SQL);

describe("claimAttempt", () => {
  /** The results of one claim, in order: reap stale claims, open claims of the post, counts, insert. */
  const claim = (open: unknown[], n?: unknown[], inserted: unknown[] = [{ id: "a-1" }]) => h.results.push([], open, ...(n ? [n, inserted] : []));

  it("is one transaction under the transaction lock, and records the claim below all limits", async () => {
    claim([], counts({ post: MAX_ATTEMPTS_PER_POST - 1, user: MAX_ATTEMPTS_PER_USER - 1, tenant: MAX_ATTEMPTS_PER_TENANT - 1, hour: MAX_ATTEMPTS_PER_INSTANCE - 1, issued: MAX_ISSUED_PER_WEEK - 1 }));
    expect(await claimAttempt(OWNER)).toEqual({ id: "a-1" });
    expect(h.executed).toHaveLength(1);
    const lock = text(h.executed[0]);
    expect(lock.sql).toMatch(/pg_advisory_xact_lock\(\$1\)/);
    expect(lock.params).toEqual([LOCK_CERTIFICATE_ATTEMPTS]);
    expect(h.writes.find((w) => w.op === "insert")?.arg).toMatchObject(OWNER);
    // The connection of the transaction is back, and no other was taken
    expect(h.held).toBe(0);
    expect(h.connects).toBe(0);
  });

  it("a post with an open claim is in progress: nothing is counted or written", async () => {
    claim([{ id: "running" }]);
    expect(await claimAttempt(OWNER)).toBe("in_progress");
    expect(h.writes.filter((w) => w.op === "insert")).toHaveLength(0);
    expect(h.results).toHaveLength(0);
  });

  it("a claim older than five minutes is closed first, so it blocks nobody", async () => {
    expect(STALE_CLAIM_MS).toBe(5 * 60_000);
    const now = new Date("2026-12-12T12:00:00Z");
    claim([], counts());
    await claimAttempt(OWNER, now);
    const reap = h.writes[0];
    expect([reap.op, reap.table, reap.arg]).toEqual(["update", "certificate_attempts", { finishedAt: now }]);
  });

  it.each([
    ["three attempts for one post in 24 hours", { post: 3 }, MAX_ATTEMPTS_PER_POST],
    ["six attempts of one author in 24 hours, across all their posts", { user: 6 }, MAX_ATTEMPTS_PER_USER],
    ["ten attempts of one tailnet in 24 hours", { tenant: 10 }, MAX_ATTEMPTS_PER_TENANT],
    ["twenty attempts on the instance in one hour", { hour: 20 }, MAX_ATTEMPTS_PER_INSTANCE],
    ["thirty-five certificates of the instance in seven days", { issued: 35 }, MAX_ISSUED_PER_WEEK],
  ])("the limit is %s", async (_name, reached, constant) => {
    expect(Object.values(reached)[0]).toBe(constant);
    claim([], counts(reached), []);
    expect(await claimAttempt(OWNER)).toBe("limited");
    expect(h.writes.filter((w) => w.op === "insert")).toHaveLength(0);
  });

  it("the counts ask for the right rows and windows", async () => {
    const dbModule = await import("../db/index.js");
    const original = dbModule.db.transaction;
    const fields: Array<Record<string, SQL>> = [];
    const wheres: SQL[] = [];
    const answers: unknown[] = [[], [], counts(), [{ id: "a-1" }]];
    const spy = (record: boolean) => {
      const proxy: unknown = new Proxy(function () {}, {
        get: (_t, prop) =>
          prop === "then"
            ? (res: (v: unknown) => unknown) => Promise.resolve(answers.shift()).then(res)
            : (...args: unknown[]) => {
                if (record && prop === "where") wheres.push(args[0] as SQL);
                return proxy;
              },
      });
      return proxy;
    };
    (dbModule.db as unknown as { transaction: unknown }).transaction = (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async () => undefined,
        update: () => spy(false),
        insert: () => spy(false),
        select: (f: Record<string, SQL>) => {
          fields.push(f);
          return spy(true);
        },
      });
    const now = new Date("2026-12-12T12:00:00Z");
    try {
      await claimAttempt(OWNER, now);
    } finally {
      (dbModule.db as unknown as { transaction: unknown }).transaction = original;
    }
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const n = fields[1];
    expect(text(n.post).sql).toMatch(/"post_id" = \$1 AND .*"created_at" > \$2/);
    expect(text(n.post).params).toEqual([POST, ago(24 * 3_600_000)]);
    expect(text(n.user).sql).toMatch(/"user_id" = \$1 AND .*"created_at" > \$2/);
    expect(text(n.user).params).toEqual([BOB, ago(24 * 3_600_000)]);
    expect(text(n.tenant).sql).toMatch(/"tenant_id" = \$1 AND .*"created_at" > \$2/);
    expect(text(n.tenant).params).toEqual([TENANT, ago(24 * 3_600_000)]);
    expect(text(n.hour).params).toEqual([ago(3_600_000)]);
    // Failed attempts are not certificates; an order in progress can become one
    expect(text(n.issued).sql).toMatch(/"ok" OR .*"finished_at" IS NULL/);
    expect(text(n.issued).sql).not.toMatch(/post_id|user_id|tenant_id/);
    // All of it reads the last seven days only
    const week = text(wheres[1]);
    expect(week.sql).toMatch(/"created_at" > \$1/);
    expect(new Date(week.params[0] as string).getTime()).toBe(now.getTime() - 7 * 24 * 3_600_000);
  });

  it("finishAttempt ends the claim with the outcome", async () => {
    const now = new Date();
    await finishAttempt("a-1", true, now);
    await finishAttempt("a-2", false, now);
    expect(h.writes.map((w) => w.arg)).toEqual([{ ok: true, finishedAt: now }, { ok: false, finishedAt: now }]);
  });
});

describe("takeIssuanceSlot", () => {
  it("gives two slots; a slot comes back once, however often it is freed", () => {
    expect(MAX_CONCURRENT_ISSUANCES).toBe(2);
    const a = takeIssuanceSlot();
    const b = takeIssuanceSlot();
    expect(a && b).toBeTruthy();
    expect(takeIssuanceSlot()).toBeNull();
    a!();
    a!();
    const c = takeIssuanceSlot();
    expect(c).toBeTruthy();
    expect(takeIssuanceSlot()).toBeNull();
    b!();
    c!();
  });
});

describe("the ACME account", () => {
  it("is made on first use with no connection held, and its key is stored encrypted and bound to the directory", async () => {
    h.results.push([]);
    const client = await loadAcmeClient();
    expect(client.accountUrl).toBe("https://ca.test/acct/7");
    expect(h.heldAtAccount).toEqual([0]);
    expect(h.connects).toBe(0);
    const row = h.writes.find((w) => w.op === "insert" && w.table === "acme_accounts")!.arg as { directoryUrl: string; accountUrl: string; privateKey: string };
    expect(row).toMatchObject({ directoryUrl: config.acmeDirectoryUrl, accountUrl: "https://ca.test/acct/7" });
    expect(row.privateKey).toMatch(/^v2:[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(row.privateKey).not.toContain("PRIVATE KEY");
    expect(Buffer.from(row.privateKey.split(":")[3], "hex").toString()).not.toContain("PRIVATE KEY");
    // The key opens with the HKDF key and this directory only
    const key = loadPrivateKey(row.privateKey, accountEncryptionKey(), { aad: `acme-account:${config.acmeDirectoryUrl}` });
    expect(key.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    expect(() => loadPrivateKey(row.privateKey, accountEncryptionKey(), { aad: "acme-account:https://other.test/dir" })).toThrow();
    expect(() => loadPrivateKey(row.privateKey, accountEncryptionKey("another-session-secret"), { aad: `acme-account:${config.acmeDirectoryUrl}` })).toThrow();

    // The next use reads the stored account and makes none
    h.writes.length = 0;
    h.results.push([{ directoryUrl: config.acmeDirectoryUrl, accountUrl: row.accountUrl, privateKey: row.privateKey }]);
    const again = await loadAcmeClient();
    expect(again.accountUrl).toBe("https://ca.test/acct/7");
    expect(h.writes).toHaveLength(0);
    const stored = h.clients[1].accountKey as ReturnType<typeof createPrivateKey>;
    expect(stored.export({ type: "pkcs8", format: "pem" })).toBe(key.export({ type: "pkcs8", format: "pem" }));
  });

  it("when another replica stored its account first, that account is used", async () => {
    // Make the account of the other replica
    h.results.push([]);
    await loadAcmeClient();
    const theirs = h.writes.find((w) => w.op === "insert" && w.table === "acme_accounts")!.arg as { privateKey: string };
    const winner = { directoryUrl: config.acmeDirectoryUrl, accountUrl: "https://ca.test/acct/first", privateKey: theirs.privateKey };
    h.clients.length = 0;
    // No row at the start; the insert does nothing; the row read after it is the winner
    h.results.push([], [], [winner]);
    const client = await loadAcmeClient();
    expect(client.accountUrl).toBe("https://ca.test/acct/first");
    const theirKey = loadPrivateKey(theirs.privateKey, accountEncryptionKey(), { aad: `acme-account:${config.acmeDirectoryUrl}` });
    const used = h.clients[h.clients.length - 1].accountKey as ReturnType<typeof createPrivateKey>;
    expect(used.export({ type: "pkcs8", format: "pem" })).toBe(theirKey.export({ type: "pkcs8", format: "pem" }));
  });

  it("the encryption key is derived from the secret, never the secret itself", () => {
    expect(accountEncryptionKey("s3cret")).toMatch(/^[0-9a-f]{64}$/);
    expect(accountEncryptionKey("s3cret")).toBe(accountEncryptionKey("s3cret"));
    expect(accountEncryptionKey("s3cret")).not.toBe(accountEncryptionKey("s3cret2"));
    expect(accountEncryptionKey("s3cret")).not.toBe(Buffer.from("s3cret").toString("hex"));
  });

  it("a stored key that does not decrypt is replaced by a new account", async () => {
    h.results.push([{ directoryUrl: config.acmeDirectoryUrl, accountUrl: "https://ca.test/acct/old", privateKey: `v2:${"00".repeat(16)}:${"00".repeat(16)}:abcd` }]);
    const client = await loadAcmeClient();
    expect(client.accountUrl).toBe("https://ca.test/acct/7");
    expect(h.writes.map((w) => [w.op, w.table])).toEqual([["delete", "acme_accounts"], ["insert", "acme_accounts"]]);
  });
});

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

describe.skipIf(!hasOpenssl)("issueCertificate", () => {
  let tmp: string;
  let leaf: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "acme-issuance-"));
    const r = spawnSync(
      "openssl",
      ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", join(tmp, "k"), "-out", join(tmp, "c"), "-days", "90", "-subj", "/CN=x", "-addext", "subjectAltName=DNS:pilot.dev.example.com"],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(r.stderr);
    leaf = readFileSync(join(tmp, "c"), "utf8");
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const account = () => [];

  it("publishes the HTTP-01 answer for the host while the order runs, then removes it", async () => {
    h.results.push(account());
    h.issue.mockImplementation(async (p: { host: string; present: (c: { token: string; keyAuthorization: string }) => Promise<void> }) => {
      // The claim of the attempt was one transaction and is over: no connection is in use while the CA works
      expect(h.held).toBe(0);
      await p.present({ token: "tok-1", keyAuthorization: "tok-1.thumb" });
      expect(h.held).toBe(0);
      expect(h.writes.some((w) => w.op === "delete" && w.table === "acme_challenges")).toBe(false);
      return `${leaf}\n${leaf}`;
    });
    const before = Date.now();
    h.results.unshift([], [], counts(), [{ id: "a-1" }]);
    expect(await claimAttempt(OWNER)).toEqual({ id: "a-1" });
    h.writes.length = 0;
    const issued = await issueCertificate("pilot.dev.example.com", Buffer.from([0x30]));
    expect(h.issue).toHaveBeenCalledTimes(1);
    expect(h.connects).toBe(0);
    const row = h.writes.find((w) => w.op === "insert" && w.table === "acme_challenges")!.arg as { token: string; host: string; keyAuthorization: string; expiresAt: Date };
    expect(row).toMatchObject({ token: "tok-1", host: "pilot.dev.example.com", keyAuthorization: "tok-1.thumb" });
    expect(row.expiresAt.getTime() - before).toBeGreaterThan(60_000);
    expect(row.expiresAt.getTime() - before).toBeLessThanOrEqual(15 * 60_000);
    expect(h.writes.filter((w) => w.op === "delete" && w.table === "acme_challenges")).toHaveLength(1);

    const cert = new X509Certificate(leaf);
    expect(issued.fingerprint).toBe(cert.fingerprint256);
    expect(issued.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(issued.notAfter.toISOString()).toBe(new Date(cert.validTo).toISOString());
    expect(issued.chain.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
    expect(issued.chain.startsWith("-----BEGIN CERTIFICATE-----")).toBe(true);
  });

  it("removes the answer after a failed order too, and passes the CA's error on", async () => {
    h.results.push(account());
    h.issue.mockImplementation(async (p: { present: (c: { token: string; keyAuthorization: string }) => Promise<void> }) => {
      await p.present({ token: "tok-2", keyAuthorization: "tok-2.thumb" });
      throw new AcmeError("acme_challenge_failed", "ACME", { detail: "no" });
    });
    await expect(issueCertificate("pilot.dev.example.com", Buffer.from([0x30]))).rejects.toMatchObject({ code: "acme_challenge_failed" });
    expect(h.writes.filter((w) => w.op === "delete" && w.table === "acme_challenges")).toHaveLength(1);
  });

  it("refuses a certificate for another name, and a chain that does not parse", async () => {
    h.results.push(account());
    h.issue.mockResolvedValue(leaf);
    await expect(issueCertificate("other.dev.example.com", Buffer.from([0x30]))).rejects.toMatchObject({ code: "acme_failed" });
    h.results.push(account());
    h.issue.mockResolvedValue("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n");
    await expect(issueCertificate("pilot.dev.example.com", Buffer.from([0x30]))).rejects.toMatchObject({ code: "acme_failed" });
  });

  it("forgets an account that the CA no longer knows", async () => {
    h.results.push(account());
    h.issue.mockRejectedValue(new AcmeError("acme_failed", "ACME", { type: "urn:ietf:params:acme:error:accountDoesNotExist" }));
    await expect(issueCertificate("pilot.dev.example.com", Buffer.from([0x30]))).rejects.toBeInstanceOf(AcmeError);
    expect(h.writes.some((w) => w.op === "delete" && w.table === "acme_accounts")).toBe(true);
  });
});

describe("sweepAcmeState", () => {
  it("removes expired answers and name holds, and attempts older than seven days", async () => {
    const now = new Date("2026-12-12T12:00:00Z");
    await sweepAcmeState(now);
    const deletes = h.writes.filter((w) => w.op === "delete");
    expect(deletes.map((w) => w.table)).toEqual(["acme_challenges", "certificate_attempts", "device_public_name_holds"]);
    const attempts = text(deletes[1].arg);
    expect(attempts.sql).toMatch(/"created_at" < \$1/);
    expect(new Date(attempts.params[0] as string).getTime()).toBe(now.getTime() - 7 * 24 * 3_600_000);
    const holds = text(deletes[2].arg);
    expect(holds.sql).toMatch(/"held_until" < \$1/);
  });
});
