/** Holds of device-public names (ADR-0044). The DB is a queue of results. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const h = vi.hoisted(() => ({ results: [] as unknown[], calls: [] as Array<{ op: string; method: string; arg: unknown }> }));
vi.mock("../db/index.js", () => {
  const chain = (op: string): unknown => {
    const proxy: unknown = new Proxy(function () {}, {
      get: (_t, prop) =>
        prop === "then"
          ? (res: (v: unknown) => unknown) => Promise.resolve(h.results.length ? h.results.shift() : []).then(res)
          : (...args: unknown[]) => {
              h.calls.push({ op, method: String(prop), arg: args[0] });
              return proxy;
            },
    });
    return proxy;
  };
  return { db: { select: () => chain("select"), insert: () => chain("insert"), delete: () => chain("delete") } };
});

import { holdName, nameHeldByOther, sweepNameHolds } from "../acme/name-holds.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EVE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const POST = "99999999-9999-4999-8999-999999999999";
const NEW_POST = "88888888-8888-4888-8888-888888888888";
const NOW = new Date("2026-12-12T12:00:00Z");
const hold = () => [{ name: "pilot", heldUntil: new Date("2027-03-12T00:00:00Z"), tenantId: TENANT, userId: BOB, postId: POST }];
const text = (q: unknown) => new PgDialect().sqlToQuery(q as SQL);

beforeEach(() => {
  h.results.length = 0;
  h.calls.length = 0;
});

describe("nameHeldByOther", () => {
  it("another tailnet cannot take a released name before the certificate ends", async () => {
    h.results.push(hold());
    expect(await nameHeldByOther("pilot", { tenantId: OTHER_TENANT, userId: EVE, postId: null }, NOW)).toBe(true);
    // The same person in another tailnet is another holder too
    h.results.push(hold());
    expect(await nameHeldByOther("pilot", { tenantId: OTHER_TENANT, userId: BOB, postId: null }, NOW)).toBe(true);
    h.results.push(hold());
    expect(await nameHeldByOther("pilot", { tenantId: OTHER_TENANT, userId: EVE, postId: NEW_POST }, NOW)).toBe(true);
  });

  it("another member of the same tailnet cannot take it", async () => {
    h.results.push(hold());
    expect(await nameHeldByOther("pilot", { tenantId: TENANT, userId: EVE, postId: null }, NOW)).toBe(true);
  });

  it("the same author in the same tailnet can make the name again, and the same post can take it back", async () => {
    h.results.push(hold());
    expect(await nameHeldByOther("pilot", { tenantId: TENANT, userId: BOB, postId: null }, NOW)).toBe(false);
    h.results.push(hold());
    expect(await nameHeldByOther("pilot", { tenantId: TENANT, userId: BOB, postId: NEW_POST }, NOW)).toBe(false);
    h.results.push(hold());
    expect(await nameHeldByOther("pilot", { tenantId: TENANT, userId: BOB, postId: POST }, NOW)).toBe(false);
  });

  it("after the certificate ended anyone can: the query reads only holds that end later, by the lower-case name", async () => {
    // The database gives no row for an ended hold
    expect(await nameHeldByOther("Pilot", { tenantId: OTHER_TENANT, userId: EVE, postId: null }, NOW)).toBe(false);
    const where = text(h.calls.find((c) => c.method === "where")!.arg);
    expect(where.sql).toMatch(/"name" = \$1 and .*"held_until" > \$2/);
    expect(where.params[0]).toBe("pilot");
    expect(new Date(where.params[1] as string).getTime()).toBe(NOW.getTime());
  });
});

describe("holdName", () => {
  it("stores the lower-case name with its holder; a later certificate never moves the end back", async () => {
    const until = new Date("2027-03-12T00:00:00Z");
    await holdName("Pilot", { tenantId: TENANT, userId: BOB, postId: POST }, until);
    expect(h.calls.find((c) => c.method === "values")!.arg).toEqual({ name: "pilot", heldUntil: until, tenantId: TENANT, userId: BOB, postId: POST });
    const conflict = h.calls.find((c) => c.method === "onConflictDoUpdate")!.arg as { set: { heldUntil: SQL; postId: string } };
    expect(text(conflict.set.heldUntil).sql).toMatch(/greatest\(.*"held_until", excluded\.held_until\)/);
    expect(conflict.set.postId).toBe(POST);
  });
});

describe("sweepNameHolds", () => {
  it("removes the holds that ended", async () => {
    await sweepNameHolds(NOW);
    const where = text(h.calls.find((c) => c.op === "delete" && c.method === "where")!.arg);
    expect(where.sql).toMatch(/"held_until" < \$1/);
  });
});
