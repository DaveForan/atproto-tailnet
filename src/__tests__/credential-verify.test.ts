/** The public verify endpoint reports signature validity and issuer trust as separate answers. */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import * as jose from "jose";

const { results, verifyCredential } = vi.hoisted(() => ({ results: [] as unknown[], verifyCredential: vi.fn() }));

vi.mock("../db/index.js", () => {
  const chain = (): unknown =>
    new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") {
          const next = results.length ? results.shift() : [];
          return (res: (v: unknown) => unknown) => Promise.resolve(next).then(res);
        }
        return () => chain();
      },
    });
  return { db: { select: () => chain() }, pool: {} };
});
vi.mock("../credentials/verifier.js", () => ({ verifyCredential, verifyHolderBinding: vi.fn() }));
vi.mock("../orchestrator/federation-broker.js", () => ({ loadCollectiveKeyPair: async () => null }));

import express from "express";
import { credentialsRouter } from "../routes/credentials.js";

const app = express();
app.use(express.json());
app.use(credentialsRouter);
const server = app.listen(0);
afterAll(() => server.close());

const ISSUER = "did:web:tailnets.example.com:collective:eng";
const jwt = new jose.UnsecuredJWT({}).setIssuer(ISSUER).setJti("cred-1").encode();

async function verify() {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/credentials/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jwt }),
  });
  return (await res.json()) as Record<string, unknown>;
}

beforeEach(() => {
  results.length = 0;
  verifyCredential.mockResolvedValue({ valid: true, issuer: ISSUER });
});

describe("POST /api/credentials/verify", () => {
  it("a good signature from an issuer this instance does not host is valid but not trusted", async () => {
    results.push([], []); // no local collective has this DID; not revoked
    expect(await verify()).toMatchObject({ valid: true, trustedIssuer: false });
  });

  it("a credential from a collective of this instance has a trusted issuer", async () => {
    results.push([{ did: ISSUER }], []);
    expect(await verify()).toMatchObject({ valid: true, trustedIssuer: true });
  });

  it("a bad signature is neither valid nor trusted, with no issuer lookup", async () => {
    verifyCredential.mockResolvedValue({ valid: false, error: "Invalid signature" });
    results.push([{ did: ISSUER }]);
    expect(await verify()).toEqual({ valid: false, error: "Invalid signature", trustedIssuer: false });
    expect(results).toHaveLength(1);
  });

  it("a revoked credential is not valid and still names the issuer trust", async () => {
    results.push([{ did: ISSUER }], [{ revokedAt: new Date() }]);
    expect(await verify()).toMatchObject({ valid: false, revoked: true, trustedIssuer: true });
  });
});
