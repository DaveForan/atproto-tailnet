/** Expiry warnings for certificates on member devices (ADR-0044): which posts get one, and what is sent. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ results: [] as unknown[], sets: [] as unknown[], notifyUser: vi.fn() }));
vi.mock("../db/index.js", () => {
  const chain = (): unknown => {
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") {
          const next = h.results.length ? h.results.shift() : [];
          return (res: (v: unknown) => unknown) => Promise.resolve(next).then(res);
        }
        return (...args: unknown[]) => {
          if (prop === "set") h.sets.push(args[0]);
          return proxy;
        };
      },
    });
    return proxy;
  };
  return { db: { select: chain, update: chain }, pool: {} };
});
vi.mock("../notifications/service.js", async (orig) => ({ ...(await orig<typeof import("../notifications/service.js")>()), notifyUser: h.notifyUser }));

import { planCertWarnings, sweepCertificateExpiry, CERT_WARN_DAYS, CERT_REPEAT_DAYS } from "../orchestrator/certificate-expiry.js";
import { USER_NOTIFICATION_TYPES } from "../notifications/service.js";

const NOW = new Date("2026-12-12T12:00:00Z");
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const row = (id: string, notAfterDays: number | null, warnedDaysAgo: number | null = null) => ({
  id,
  certNotAfter: notAfterDays === null ? null : days(notAfterDays),
  certWarnedAt: warnedDaysAgo === null ? null : days(-warnedDaysAgo),
});

beforeEach(() => {
  h.results.length = 0;
  h.sets.length = 0;
  vi.clearAllMocks();
});

describe("planCertWarnings", () => {
  it("warns from 21 days before the end, and after the end", () => {
    expect([CERT_WARN_DAYS, CERT_REPEAT_DAYS]).toEqual([21, 7]);
    const rows = [row("far", 22), row("edge", 21), row("soon", 3), row("past", -10), row("none", null)];
    expect(planCertWarnings(rows, NOW).map((r) => r.id)).toEqual(["edge", "soon", "past"]);
  });

  it("repeats a warning only after seven days", () => {
    const rows = [row("fresh", 10, 1), row("six", 10, 6.9), row("week", 10, 7), row("old", -1, 30)];
    expect(planCertWarnings(rows, NOW).map((r) => r.id)).toEqual(["week", "old"]);
  });

  it("is empty for no rows", () => {
    expect(planCertWarnings([], NOW)).toEqual([]);
  });
});

describe("sweepCertificateExpiry", () => {
  const full = (id: string, notAfterDays: number, warned: number | null = null) => ({ ...row(id, notAfterDays, warned), tenantId: "t-1", authorId: `author-${id}`, title: `Service ${id}` });

  it("notifies the author once and records the time", async () => {
    h.results.push([full("soon", 5), full("fresh", 5, 1), full("past", -2)], [{ id: "soon" }], [{ id: "past" }]);
    expect(await sweepCertificateExpiry(NOW)).toBe(2);
    expect(h.sets).toEqual([{ certWarnedAt: NOW }, { certWarnedAt: NOW }]);
    expect(h.notifyUser).toHaveBeenCalledTimes(2);
    const [tenantId, userId, type, content] = h.notifyUser.mock.calls[0] as [string, string, string, { title: string; body: string }];
    expect([tenantId, userId, type]).toEqual(["t-1", "author-soon", "service_certificate_expiring"]);
    expect(content.body).toContain('"Service soon" expires on 2026-12-17');
    expect((h.notifyUser.mock.calls[1] as unknown[])[3]).toMatchObject({ title: "A service certificate has expired" });
    expect(USER_NOTIFICATION_TYPES).toContain("service_certificate_expiring");
  });

  it("sends nothing when another sweep recorded the warning first", async () => {
    h.results.push([full("soon", 5)], []);
    expect(await sweepCertificateExpiry(NOW)).toBe(0);
    expect(h.notifyUser).not.toHaveBeenCalled();
  });
});
