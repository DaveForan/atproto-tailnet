/** ACME client (RFC 8555) against a fake CA in this process. The fake verifies every JWS with jose. */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import * as jose from "jose";
import { AcmeClient, AcmeError, keyAuthorization, nodeAcmeTransport } from "../acme/client.js";

const CHAIN = "-----BEGIN CERTIFICATE-----\nTEVBRg==\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nSVNTVUVS\n-----END CERTIFICATE-----\n";
const E = "urn:ietf:params:acme:error:";

/** What the fake CA does differently in one test. */
const behaviour = {
  badNonces: 0,
  challenge: "valid" as "valid" | "invalid" | "never",
  rateLimitOrder: false,
  retryAfter: null as string | null,
  noHttp01: false,
};
const seen = {
  problems: [] as string[],
  posts: [] as Array<{ path: string; header: Record<string, unknown>; payload: string }>,
  csr: null as string | null,
  keyAuthorizationOk: null as boolean | null,
  contact: null as unknown,
};
/** What the client published for the HTTP-01 challenge. */
const published = new Map<string, string>();

let base = "";
const nonces = new Set<string>();
let accountJwk: jose.JWK | null = null;
let authzStatus = "pending";
let orderStatus = "pending";
let badNoncesSent = 0;
const TOKEN = "tok_" + randomBytes(16).toString("base64url");

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const nonce = randomBytes(12).toString("base64url");
  nonces.add(nonce);
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Replay-Nonce": nonce, "Content-Type": status >= 400 ? "application/problem+json" : "application/json", ...headers });
  res.end(text);
}

const order = () => ({
  status: orderStatus,
  identifiers: [{ type: "dns", value: "pilot.dev.example.com" }],
  authorizations: [`${base}/authz/1`],
  finalize: `${base}/finalize/1`,
  ...(orderStatus === "valid" ? { certificate: `${base}/cert/1` } : {}),
});

async function handle(req: IncomingMessage, res: ServerResponse) {
  const path = req.url ?? "";
  if (req.method === "GET" && path === "/dir") {
    return send(res, 200, { newNonce: `${base}/nonce`, newAccount: `${base}/acct`, newOrder: `${base}/order` });
  }
  if (req.method === "HEAD" && path === "/nonce") return send(res, 200, "");
  if (req.method !== "POST") return send(res, 405, { type: `${E}malformed` });

  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const jws = JSON.parse(Buffer.concat(chunks).toString()) as jose.FlattenedJWS;
  const header = JSON.parse(Buffer.from(jws.protected!, "base64url").toString()) as Record<string, unknown>;
  seen.posts.push({ path, header, payload: jws.payload });
  if (req.headers["content-type"] !== "application/jose+json") seen.problems.push(`${path}: content type`);
  if (header.url !== `${base}${path}`) seen.problems.push(`${path}: url ${String(header.url)}`);
  if (header.alg !== "ES256") seen.problems.push(`${path}: alg`);

  if (badNoncesSent < behaviour.badNonces && path === "/order") {
    badNoncesSent++;
    return send(res, 400, { type: `${E}badNonce`, detail: "JWS has an invalid anti-replay nonce" });
  }
  if (!nonces.delete(String(header.nonce))) {
    seen.problems.push(`${path}: unknown nonce`);
    return send(res, 400, { type: `${E}badNonce` });
  }
  const isNewAccount = path === "/acct";
  if (isNewAccount ? !header.jwk || header.kid : header.kid !== `${base}/acct/1` || header.jwk) seen.problems.push(`${path}: jwk/kid`);
  const jwk = isNewAccount ? (header.jwk as jose.JWK) : accountJwk!;
  try {
    await jose.flattenedVerify(jws, await jose.importJWK(jwk, "ES256"), { algorithms: ["ES256"] });
  } catch {
    seen.problems.push(`${path}: signature`);
    return send(res, 400, { type: `${E}malformed` });
  }
  const payload = jws.payload === "" ? null : (JSON.parse(Buffer.from(jws.payload, "base64url").toString()) as Record<string, unknown>);

  if (isNewAccount) {
    accountJwk = jwk;
    seen.contact = payload?.contact;
    if (payload?.termsOfServiceAgreed !== true) seen.problems.push("terms not agreed");
    return send(res, 201, { status: "valid" }, { Location: `${base}/acct/1` });
  }
  if (path === "/order") {
    if (behaviour.rateLimitOrder) return send(res, 429, { type: `${E}rateLimited`, detail: "too many certificates (5) already issued for this exact set of domains\nin the last 168h" });
    if (JSON.stringify(payload?.identifiers) !== JSON.stringify([{ type: "dns", value: "pilot.dev.example.com" }])) seen.problems.push("identifiers");
    return send(res, 201, order(), { Location: `${base}/order/1` });
  }
  const retry: Record<string, string> = behaviour.retryAfter ? { "Retry-After": behaviour.retryAfter } : {};
  if (path === "/authz/1") {
    if (payload !== null) seen.problems.push("authz read is not POST-as-GET");
    const failed = authzStatus === "invalid";
    return send(
      res,
      200,
      {
        status: authzStatus,
        identifier: { type: "dns", value: "pilot.dev.example.com" },
        challenges: [
          { type: "dns-01", url: `${base}/chall/dns`, token: "other", status: "pending" },
          ...(behaviour.noHttp01
            ? []
            : [
                {
                  type: "http-01",
                  url: `${base}/chall/1`,
                  token: TOKEN,
                  status: failed ? "invalid" : authzStatus,
                  ...(failed ? { error: { type: `${E}connection`, detail: "203.0.113.9: Fetching http://pilot.dev.example.com/.well-known/acme-challenge/x: Connection refused" } } : {}),
                },
              ]),
        ],
      },
      retry,
    );
  }
  if (path === "/chall/1") {
    if (JSON.stringify(payload) !== "{}") seen.problems.push("challenge answer is not {}");
    seen.keyAuthorizationOk = published.get(TOKEN) === `${TOKEN}.${await jose.calculateJwkThumbprint(accountJwk!, "sha256")}`;
    if (behaviour.challenge === "valid" && seen.keyAuthorizationOk) {
      authzStatus = "valid";
      orderStatus = "ready";
    } else if (behaviour.challenge !== "never") authzStatus = "invalid";
    return send(res, 200, { type: "http-01", status: "processing", url: `${base}/chall/1`, token: TOKEN });
  }
  if (path === "/order/1") return send(res, 200, order(), retry);
  if (path === "/finalize/1") {
    seen.csr = String(payload?.csr);
    orderStatus = "processing";
    const body = order();
    orderStatus = "valid";
    return send(res, 200, body);
  }
  if (path === "/cert/1") {
    if (req.headers.accept !== "application/pem-certificate-chain") seen.problems.push("certificate accept");
    return send(res, 200, CHAIN, { "Content-Type": "application/pem-certificate-chain" });
  }
  return send(res, 404, { type: `${E}malformed` });
}

const server = createServer((req, res) => void handle(req, res));
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

beforeEach(() => {
  Object.assign(behaviour, { badNonces: 0, challenge: "valid", rateLimitOrder: false, retryAfter: null, noHttp01: false });
  Object.assign(seen, { problems: [], posts: [], csr: null, keyAuthorizationOk: null, contact: null });
  published.clear();
  nonces.clear();
  accountJwk = null;
  authzStatus = "pending";
  orderStatus = "pending";
  badNoncesSent = 0;
});

const CSR = Buffer.from("3082not-a-real-csr-but-the-client-does-not-parse-it");

function client(over: Partial<ConstructorParameters<typeof AcmeClient>[0]> = {}) {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const clock = { now: 1_000_000, sleeps: [] as number[] };
  const c = new AcmeClient({
    directoryUrl: `${base}/dir`,
    accountKey: privateKey,
    transport: nodeAcmeTransport({ allowInsecure: true }),
    allowInsecure: true,
    contactEmail: "ops@example.com",
    now: () => clock.now,
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.now += ms;
    },
    ...over,
  });
  return { c, clock, privateKey };
}

const issue = (c: AcmeClient) =>
  c.issue({
    host: "Pilot.dev.example.com",
    csrDer: CSR,
    present: async ({ token, keyAuthorization: ka }) => void published.set(token, ka),
  });

describe("AcmeClient", () => {
  it("gets a certificate: account, order, HTTP-01, finalize, download", async () => {
    const { c, privateKey } = client();
    expect(await issue(c)).toBe(CHAIN);
    expect(seen.problems).toEqual([]);
    expect(c.accountUrl).toBe(`${base}/acct/1`);
    expect(seen.contact).toEqual(["mailto:ops@example.com"]);
    // The CSR goes to the CA as it came, base64url
    expect(seen.csr).toBe(CSR.toString("base64url"));
    // Key authorization: token "." base64url(SHA-256 thumbprint of the account key)
    expect(seen.keyAuthorizationOk).toBe(true);
    const jwk = (await jose.exportJWK(privateKey)) as { crv: string; kty: string; x: string; y: string };
    expect(published.get(TOKEN)).toBe(keyAuthorization(TOKEN, jwk));
    expect(published.get(TOKEN)).toBe(`${TOKEN}.${await jose.calculateJwkThumbprint(jwk, "sha256")}`);
    // newAccount carries the key; every later request names the account
    expect(seen.posts[0]).toMatchObject({ path: "/acct" });
    expect(seen.posts[0].header).toHaveProperty("jwk");
    expect(seen.posts.slice(1).every((p) => p.header.kid === `${base}/acct/1` && !("jwk" in p.header))).toBe(true);
    // Reads are POST-as-GET
    expect(seen.posts.filter((p) => /^\/(authz|order\/|cert)/.test(p.path)).every((p) => p.payload === "")).toBe(true);
    // No nonce is used twice
    const used = seen.posts.map((p) => p.header.nonce);
    expect(new Set(used).size).toBe(used.length);
  });

  it("an existing account is used without newAccount", async () => {
    const first = client();
    await first.c.ensureAccount();
    seen.posts.length = 0;
    const again = client({ accountKey: first.privateKey, accountUrl: first.c.accountUrl });
    expect(await issue(again.c)).toBe(CHAIN);
    expect(seen.posts.some((p) => p.path === "/acct")).toBe(false);
    expect(seen.problems).toEqual([]);
  });

  it("retries with the new nonce after badNonce", async () => {
    behaviour.badNonces = 1;
    const { c } = client();
    expect(await issue(c)).toBe(CHAIN);
    const orders = seen.posts.filter((p) => p.path === "/order");
    expect(orders).toHaveLength(2);
    expect(orders[1].header.nonce).not.toBe(orders[0].header.nonce);
    expect(seen.problems).toEqual([]);
  });

  it("retries badNonce three times, then gives up", async () => {
    behaviour.badNonces = 3;
    const ok = client();
    expect(await issue(ok.c)).toBe(CHAIN);
    expect(seen.posts.filter((p) => p.path === "/order")).toHaveLength(4);
    expect(seen.problems).toEqual([]);

    seen.posts.length = 0;
    badNoncesSent = 0;
    behaviour.badNonces = 99;
    const never = client();
    await expect(issue(never.c)).rejects.toMatchObject({ code: "acme_failed", type: `${E}badNonce` });
    expect(seen.posts.filter((p) => p.path === "/order")).toHaveLength(4);
  });

  it("a challenge the CA finds invalid is acme_challenge_failed with the CA's text", async () => {
    behaviour.challenge = "invalid";
    const { c } = client();
    const err = await issue(c).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcmeError);
    expect(err).toMatchObject({ code: "acme_challenge_failed", type: `${E}connection` });
    expect((err as AcmeError).detail).toMatch(/Connection refused/);
    expect(seen.csr).toBeNull();
    expect(seen.problems).toEqual([]);
  });

  it("a CA without an http-01 challenge is acme_challenge_failed, and nothing is published", async () => {
    behaviour.noHttp01 = true;
    const { c } = client();
    await expect(issue(c)).rejects.toMatchObject({ code: "acme_challenge_failed" });
    expect(published.size).toBe(0);
  });

  it("stops after about a minute when the authorization never ends", async () => {
    behaviour.challenge = "never";
    const { c, clock } = client();
    const err = await issue(c).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "acme_failed", detail: "The certificate authority did not finish in time" });
    const waited = clock.sleeps.reduce((a, b) => a + b, 0);
    expect(waited).toBeGreaterThan(40_000);
    expect(waited).toBeLessThanOrEqual(60_000);
    // Back-off: 1 s, 2 s, 4 s, then 8 s
    expect(clock.sleeps.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
  });

  it("honours Retry-After up to ten seconds", async () => {
    behaviour.challenge = "never";
    behaviour.retryAfter = "3";
    const short = client();
    await issue(short.c).catch(() => {});
    expect(short.clock.sleeps.every((ms) => ms === 3_000)).toBe(true);

    authzStatus = "pending";
    behaviour.retryAfter = "3600";
    const long = client();
    await issue(long.c).catch(() => {});
    expect(long.clock.sleeps.length).toBeGreaterThan(0);
    expect(long.clock.sleeps.every((ms) => ms === 10_000)).toBe(true);
  });

  it("a rate limit of the CA has its own code, and the detail is one clipped line", async () => {
    behaviour.rateLimitOrder = true;
    const { c } = client();
    const err = (await issue(c).catch((e: unknown) => e)) as AcmeError;
    expect(err).toMatchObject({ code: "acme_rate_limited", type: `${E}rateLimited`, status: 429 });
    expect(err.detail).toBe("too many certificates (5) already issued for this exact set of domains in the last 168h");
  });

  it("a CA that cannot be reached is acme_failed without the Node error text", async () => {
    const { c } = client({ directoryUrl: "http://127.0.0.1:1/dir" });
    const err = (await issue(c).catch((e: unknown) => e)) as AcmeError;
    expect(err.code).toBe("acme_failed");
    expect(`${err.message} ${err.detail}`).not.toMatch(/127\.0\.0\.1|ECONNREFUSED/);
  });

  it("refuses http URLs unless the client is in test mode", async () => {
    const { c } = client({ allowInsecure: false });
    await expect(issue(c)).rejects.toMatchObject({ code: "acme_failed" });
    expect(seen.posts).toHaveLength(0);
  });
});

describe("nodeAcmeTransport", () => {
  it("accepts only https and public addresses by default", async () => {
    const strict = nodeAcmeTransport({ allowInsecure: false });
    await expect(strict({ method: "GET", url: `${base}/dir`, headers: {} })).rejects.toThrow(/https/);
    await expect(strict({ method: "GET", url: "https://127.0.0.1:9/dir", headers: {} })).rejects.toThrow(/non-public/);
    await expect(strict({ method: "GET", url: "https://[::1]:9/dir", headers: {} })).rejects.toThrow(/non-public/);
    await expect(strict({ method: "GET", url: "https://localhost:9/dir", headers: {} })).rejects.toThrow();
  });

  it("does not follow a redirect", async () => {
    const redirector = createServer((_req, res) => res.writeHead(302, { Location: `${base}/dir` }).end());
    await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", r));
    try {
      const res = await nodeAcmeTransport({ allowInsecure: true })({ method: "GET", url: `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/`, headers: {} });
      expect(res.status).toBe(302);
    } finally {
      redirector.close();
    }
  });
});
