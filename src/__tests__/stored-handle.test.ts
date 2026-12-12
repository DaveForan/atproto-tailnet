/** The stored handle feeds X-Tailnet-User and approval screens: one account for each handle, checked again. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({ due: [] as unknown[], sets: [] as Record<string, unknown>[] }));
vi.mock("../db/index.js", () => {
  const update = () => ({
    set: (values: Record<string, unknown>) => {
      state.sets.push(values);
      return { where: async () => undefined };
    },
  });
  const select = () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => state.due }) }) }) });
  const db = { update, select, transaction: async (run: (tx: unknown) => Promise<void>) => run({ update }) };
  return { db, pool: {} };
});
const lookup = vi.hoisted(() => vi.fn());
vi.mock("../identity/handles.js", () => ({ lookupVerifiedHandle: lookup }));

import { users } from "../db/schema.js";
import { recheckStoredHandles, storeVerifiedHandle } from "../identity/stored-handle.js";

const NOW = new Date("2026-12-11T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

beforeEach(() => {
  state.due = [];
  state.sets = [];
  lookup.mockReset();
});

describe("storeVerifiedHandle", () => {
  it("takes the handle from other accounts, then stores it in lower case", async () => {
    await storeVerifiedHandle("u1", DID, "Alice.Example.com", NOW);
    expect(state.sets).toEqual([
      { handle: users.did, handleVerifiedAt: null, updatedAt: expect.any(Date) },
      { handle: "alice.example.com", handleVerifiedAt: NOW, handleCheckedAt: NOW },
    ]);
  });
});

describe("recheckStoredHandles", () => {
  it("stores a handle that moved and reports the change", async () => {
    state.due = [{ id: "u1", did: DID, handle: "old.example.com", verifiedAt: daysAgo(2) }];
    lookup.mockResolvedValue("new.example.com");
    expect(await recheckStoredHandles(NOW)).toBe(true);
    expect(state.sets.at(-1)).toMatchObject({ handle: "new.example.com", handleVerifiedAt: NOW });
  });

  it("reports no change when the handle verifies again", async () => {
    state.due = [{ id: "u1", did: DID, handle: "alice.example.com", verifiedAt: daysAgo(2) }];
    lookup.mockResolvedValue("alice.example.com");
    expect(await recheckStoredHandles(NOW)).toBe(false);
  });

  it("keeps a handle through a short lookup failure", async () => {
    state.due = [{ id: "u1", did: DID, handle: "alice.example.com", verifiedAt: daysAgo(3) }];
    lookup.mockResolvedValue(null);
    expect(await recheckStoredHandles(NOW)).toBe(false);
    expect(state.sets).toEqual([{ handleCheckedAt: NOW }]);
  });

  it("replaces a handle by the DID when it did not verify for a week", async () => {
    state.due = [{ id: "u1", did: DID, handle: "alice.example.com", verifiedAt: daysAgo(8) }];
    lookup.mockResolvedValue(null);
    expect(await recheckStoredHandles(NOW)).toBe(true);
    expect(state.sets).toEqual([{ handle: DID, handleCheckedAt: NOW, updatedAt: NOW }]);
  });

  it("drops a handle that was never verified on the first failed check", async () => {
    state.due = [{ id: "u1", did: DID, handle: "alice.example.com", verifiedAt: null }];
    lookup.mockResolvedValue(null);
    expect(await recheckStoredHandles(NOW)).toBe(true);
  });
});
