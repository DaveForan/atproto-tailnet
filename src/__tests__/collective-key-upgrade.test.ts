/** A collective key stored without encryption or tenant binding is stored again on load. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as crypto from "node:crypto";

const HEX_KEY = "ab".repeat(32);
vi.hoisted(() => {
  process.env.FEDERATION_KEY_ENCRYPTION_KEY = "ab".repeat(32);
});
const mode = vi.hoisted(() => ({ upgrade: true }));
vi.mock("../config.js", async (orig) => {
  const real = await orig<typeof import("../config.js")>();
  return { ...real, config: new Proxy(real.config, { get: (t, k) => (k === "collectiveKeyUpgrade" ? mode.upgrade : t[k as keyof typeof t]) }) };
});

const { rows, sets } = vi.hoisted(() => ({ rows: [] as unknown[], sets: [] as Array<Record<string, string>> }));
vi.mock("../db/index.js", () => {
  const chain = (result: unknown): unknown =>
    new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
        if (prop === "set") return (v: Record<string, string>) => (sets.push(v), chain([]));
        return () => chain(result);
      },
    });
  return { db: { select: () => chain(rows), update: () => chain([]) }, pool: {} };
});

import { loadCollectiveKeyPair, collectiveKeyAad } from "../orchestrator/federation-broker.js";
import { decryptPrivateKey, encryptPrivateKey } from "../identity/keys.js";

const T = "11111111-1111-4111-8111-111111111111";
const pem = crypto.generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();

beforeEach(() => {
  rows.length = 0;
  sets.length = 0;
  mode.upgrade = true;
});

describe("old collective key forms without the upgrade start", () => {
  it.each([
    ["plain", encryptPrivateKey(pem)],
    ["encrypted but unbound", encryptPrivateKey(pem, HEX_KEY)],
  ])("a %s row is refused and not written", async (_name, stored) => {
    mode.upgrade = false;
    rows.push({ did: "did:web:x:collective:a", encryptedPrivateKey: stored });
    await expect(loadCollectiveKeyPair(T)).rejects.toThrow(/COLLECTIVE_KEY_UPGRADE/);
    expect(sets).toHaveLength(0);
  });

  it("a bound row loads", async () => {
    mode.upgrade = false;
    rows.push({ did: "d", encryptedPrivateKey: encryptPrivateKey(pem, HEX_KEY, collectiveKeyAad(T)) });
    expect(await loadCollectiveKeyPair(T)).not.toBeNull();
  });
});

describe("collective key upgrade on load", () => {
  it.each([
    ["plain", encryptPrivateKey(pem)],
    ["encrypted but unbound", encryptPrivateKey(pem, HEX_KEY)],
  ])("a %s row loads and is stored again, encrypted and bound to the tailnet", async (_name, stored) => {
    rows.push({ did: "did:web:x:collective:a", encryptedPrivateKey: stored });
    const keys = await loadCollectiveKeyPair(T);
    expect(keys?.privateKey.export({ format: "pem", type: "pkcs8" }).toString()).toBe(pem);
    expect(sets).toHaveLength(1);
    const again = sets[0].encryptedPrivateKey;
    expect(again.startsWith("v2:")).toBe(true);
    expect(decryptPrivateKey(again, HEX_KEY, { aad: collectiveKeyAad(T) })).toBe(pem);
  });

  it("a bound row loads with no write", async () => {
    rows.push({ did: "d", encryptedPrivateKey: encryptPrivateKey(pem, HEX_KEY, collectiveKeyAad(T)) });
    expect(await loadCollectiveKeyPair(T)).not.toBeNull();
    expect(sets).toHaveLength(0);
  });

  it("a row bound to another tailnet does not load", async () => {
    rows.push({ did: "d", encryptedPrivateKey: encryptPrivateKey(pem, HEX_KEY, collectiveKeyAad("other")) });
    await expect(loadCollectiveKeyPair(T)).rejects.toThrow();
    expect(sets).toHaveLength(0);
  });
});
