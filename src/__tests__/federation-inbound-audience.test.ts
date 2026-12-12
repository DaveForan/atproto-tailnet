import { describe, it, expect, vi, beforeEach } from "vitest";
import * as crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";

const ALPHA = "did:web:alpha.example.com:collective:alpha";
const BETA = "did:web:local.example.com:collective:beta";
const GAMMA = "did:web:local.example.com:collective:gamma";

const h = vi.hoisted(() => ({
  rows: (_table: unknown): unknown[] => [],
  updates: [] as unknown[],
  alphaKey: null as unknown,
}));

vi.mock("../db/index.js", () => {
  const query = (table: unknown) => {
    const q: Record<string, unknown> = {};
    for (const m of ["from", "where", "limit", "orderBy"]) {
      q[m] = (arg: unknown) => (m === "from" ? query(arg) : q);
    }
    q.then = (ok: (rows: unknown[]) => unknown, fail: (e: unknown) => unknown) =>
      Promise.resolve(h.rows(table)).then(ok, fail);
    return q;
  };
  return {
    db: {
      select: () => query(null),
      update: (table: unknown) => ({
        set: (values: unknown) => ({
          where: async () => {
            h.updates.push({ table, values });
          },
        }),
      }),
    },
  };
});

vi.mock("../orchestrator/federation-broker.js", () => ({
  LOCAL_CAPABILITIES: ["route-exchange"],
  markSessionEstablished: vi.fn(),
  signAsCollective: vi.fn(),
  validatePeerCidrsForTenant: vi.fn(),
  withdrawFederatedRoutes: vi.fn(),
}));

vi.mock("../identity/resolver.js", async (orig) => ({
  ...(await orig<typeof import("../identity/resolver.js")>()),
  getResolver: () => ({ resolve: async (did: string) => (did === ALPHA ? h.alphaKey : null) }),
}));

import { brokerSessions, collectiveDids, federationLinks } from "../db/schema.js";
import { signMessage } from "../federation/auth.js";
import { RECIPIENT_HEADER } from "../federation/transport.js";
import { signDetached } from "../identity/keys.js";
import { federationBodyParser, federationMessagesRouter } from "../routes/federation-messages.js";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
h.alphaKey = publicKey;
const signAsAlpha = async (payload: string) => signDetached(privateKey, payload);

const TENANT_OF: Record<string, string> = { [BETA]: "tenant-beta", [GAMMA]: "tenant-gamma" };

/** Both local collectives have an active link and a session with ALPHA. */
function serveBoth(recipientDid: string) {
  const tenantId = TENANT_OF[recipientDid];
  h.rows = (table) => {
    if (table === collectiveDids) return [{ tenantId, did: recipientDid }];
    if (table === federationLinks) return [{ id: `link-${tenantId}`, localTenantId: tenantId, peerDid: ALPHA, status: "active" }];
    if (table === brokerSessions) {
      return [{
        id: `session-${tenantId}`,
        cfpSessionId: "shared-session-id",
        localTenantId: tenantId,
        federationLinkId: `link-${tenantId}`,
        peerDid: ALPHA,
        status: "established",
        importedRoutes: [],
      }];
    }
    return [];
  };
}

async function post(path: string, recipientDid: string, message: object): Promise<number> {
  serveBoth(recipientDid);
  const app = express();
  app.use("/api/federation/messages", federationBodyParser);
  app.use(federationMessagesRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/federation/messages/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [RECIPIENT_HEADER]: recipientDid },
      body: JSON.stringify(message),
    });
    return res.status;
  } finally {
    server.close();
  }
}

describe("inbound CFP messages are bound to the recipient collective", () => {
  beforeEach(() => {
    h.updates.length = 0;
  });

  const linkRevoke = () =>
    signMessage(
      {
        type: "LINK_REVOKE" as const,
        messageId: crypto.randomUUID(),
        collectiveDid: ALPHA,
        permanent: true,
        timestamp: new Date().toISOString(),
      },
      BETA,
      signAsAlpha,
    );

  it("refuses a LINK_REVOKE for one collective when delivered to another", async () => {
    expect(await post("link-revoke", GAMMA, await linkRevoke())).toBe(403);
    expect(h.updates).toEqual([]);
  });

  it("accepts the LINK_REVOKE at the collective it was signed for", async () => {
    expect(await post("link-revoke", BETA, await linkRevoke())).toBe(200);
    expect(h.updates.some((u) => (u as { table: unknown }).table === federationLinks)).toBe(true);
  });

  const revoke = () =>
    signMessage(
      {
        type: "REVOKE" as const,
        sessionId: "shared-session-id",
        permanent: true,
        timestamp: new Date().toISOString(),
      },
      BETA,
      signAsAlpha,
    );

  it("refuses a session REVOKE for one collective when delivered to another", async () => {
    expect(await post("revoke", GAMMA, await revoke())).toBe(403);
    expect(h.updates).toEqual([]);
  });

  it("accepts the session REVOKE at the collective it was signed for", async () => {
    expect(await post("revoke", BETA, await revoke())).toBe(200);
  });
});
