/**
 * @module acme/client
 * ACME client (RFC 8555) for one order with one DNS name and the HTTP-01 challenge.
 * The caller makes the CSR elsewhere: this module never sees the certificate's private key.
 */

import * as crypto from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import type * as dns from "node:dns";
import { guardedAgent, guardedLookup, isPublicAddress } from "../identity/resolver.js";

export type AcmeErrorCode = "acme_failed" | "acme_rate_limited" | "acme_challenge_failed";

export interface AcmeProblem {
  /** The ACME problem type, for example `urn:ietf:params:acme:error:rateLimited`. */
  type?: string;
  /** The CA's own text, cut to {@link MAX_DETAIL} characters. */
  detail?: string;
  status?: number;
}

export const MAX_DETAIL = 300;
const ERROR_PREFIX = "urn:ietf:params:acme:error:";

/** A failed ACME step, with the CA's problem document when it sent one. */
export class AcmeError extends Error {
  readonly type?: string;
  readonly detail?: string;
  readonly status?: number;
  constructor(
    readonly code: AcmeErrorCode,
    message: string,
    problem: AcmeProblem = {},
  ) {
    super(message);
    this.name = "AcmeError";
    this.type = problem.type;
    this.detail = problem.detail;
    this.status = problem.status;
  }
}

export interface AcmeHttpRequest {
  method: "GET" | "HEAD" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface AcmeHttpResponse {
  status: number;
  /** Lower-case header names. */
  headers: Record<string, string | undefined>;
  body: string;
}

/** Sends one request. It must not follow redirects. */
export type AcmeTransport = (req: AcmeHttpRequest) => Promise<AcmeHttpResponse>;

const MAX_RESPONSE_BYTES = 256 * 1024;

/**
 * Default transport on node:http(s): no redirects, a timeout and a size cap.
 * Security: unless `allowInsecure` is set it accepts only https and public addresses, checked again at connect time.
 */
export function nodeAcmeTransport(opts: { allowInsecure: boolean; ca?: string | Buffer; timeoutMs?: number }): AcmeTransport {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  return (request) =>
    new Promise((resolve, reject) => {
      const url = new URL(request.url);
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (!opts.allowInsecure) {
        if (url.protocol !== "https:") return reject(new Error("Only https is allowed"));
        if (net.isIP(host) && !isPublicAddress(host)) return reject(new Error("Host is a non-public address"));
      }
      const mod = url.protocol === "https:" ? https : http;
      const req = mod.request(
        url,
        {
          method: request.method,
          headers: {
            ...request.headers,
            "User-Agent": "atproto-tailnet-acme",
            ...(request.body !== undefined ? { "Content-Length": String(Buffer.byteLength(request.body)) } : {}),
          },
          agent: opts.allowInsecure ? undefined : guardedAgent,
          lookup: opts.allowInsecure ? undefined : (guardedLookup as unknown as typeof dns.lookup),
          ...(opts.ca ? { ca: opts.ca } : {}),
          signal: AbortSignal.timeout(timeoutMs),
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              res.destroy(new Error("Response too large"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => {
            const headers: Record<string, string | undefined> = {};
            for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
            resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString("utf8") });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Request timed out")));
      req.on("error", reject);
      req.end(request.body);
    });
}

type EcJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };

const b64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

function publicJwk(key: crypto.KeyObject): EcJwk {
  const jwk = crypto.createPublicKey(key).export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) throw new Error("The ACME account key must be a P-256 key");
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

/** RFC 7638 thumbprint (SHA-256, base64url) of a P-256 public key. */
export function jwkThumbprint(jwk: { crv: string; kty: string; x: string; y: string }): string {
  // RFC 7638: the required members only, in lexicographic order, with no whitespace
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return crypto.createHash("sha256").update(canonical).digest("base64url");
}

/** RFC 8555 §8.1: what the HTTP-01 resource must answer. */
export function keyAuthorization(token: string, jwk: { crv: string; kty: string; x: string; y: string }): string {
  return `${token}.${jwkThumbprint(jwk)}`;
}

export interface AcmeChallenge {
  token: string;
  keyAuthorization: string;
}

export interface AcmeClientOptions {
  directoryUrl: string;
  /** P-256 private key of the account. */
  accountKey: crypto.KeyObject;
  /** The account URL (`kid`), when the account exists. */
  accountUrl?: string | null;
  contactEmail?: string;
  transport: AcmeTransport;
  /** Accept http URLs from the CA. For tests against a local CA. */
  allowInsecure?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Total time for polling one order. */
  pollBudgetMs?: number;
}

interface Directory {
  newNonce: string;
  newAccount: string;
  newOrder: string;
}

interface OrderBody {
  status?: string;
  authorizations?: unknown;
  finalize?: unknown;
  certificate?: unknown;
  error?: unknown;
}

interface AuthorizationBody {
  status?: string;
  identifier?: { type?: unknown; value?: unknown };
  challenges?: Array<{ type?: unknown; url?: unknown; token?: unknown; status?: unknown; error?: unknown }>;
}

const NONCE_RE = /^[A-Za-z0-9_-]+$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,256}$/;
const RETRY_AFTER_CAP_MS = 10_000;
const MAX_BACKOFF_MS = 8_000;
/** A CA may refuse a good nonce more than once in a row (Pebble does so on purpose). */
const MAX_BAD_NONCE_RETRIES = 3;

function cleanDetail(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_DETAIL) || undefined;
}

function problemOf(value: unknown, status?: number): AcmeProblem {
  const p = (value && typeof value === "object" ? value : {}) as { type?: unknown; detail?: unknown };
  return { type: typeof p.type === "string" ? p.type.slice(0, 200) : undefined, detail: cleanDetail(p.detail), status };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function errorFor(problem: AcmeProblem, fallback: AcmeErrorCode = "acme_failed"): AcmeError {
  const limited = problem.type === `${ERROR_PREFIX}rateLimited` || problem.status === 429;
  return new AcmeError(limited ? "acme_rate_limited" : fallback, `ACME: ${problem.type ?? `HTTP ${problem.status ?? "error"}`}`, problem);
}

export class AcmeClient {
  accountUrl: string | null;
  private readonly jwk: EcJwk;
  private directory: Directory | null = null;
  private nonce: string | null = null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly opts: AcmeClientOptions) {
    this.accountUrl = opts.accountUrl ?? null;
    this.jwk = publicJwk(opts.accountKey);
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  /** A URL the CA gave: https only, unless the client is in test mode. */
  private caUrl(value: unknown, what: string): string {
    let url: URL | null = null;
    try {
      url = typeof value === "string" ? new URL(value) : null;
    } catch {
      url = null;
    }
    if (!url || (url.protocol !== "https:" && !(this.opts.allowInsecure && url.protocol === "http:"))) {
      throw new AcmeError("acme_failed", `ACME: the CA gave no usable ${what} URL`);
    }
    return url.href;
  }

  private async send(request: AcmeHttpRequest): Promise<AcmeHttpResponse> {
    try {
      return await this.opts.transport(request);
    } catch {
      // The Node error text names hosts and addresses: it stays out of the answer
      throw new AcmeError("acme_failed", "ACME: request failed", { detail: "The certificate authority could not be reached" });
    }
  }

  private async getDirectory(): Promise<Directory> {
    if (this.directory) return this.directory;
    const res = await this.send({ method: "GET", url: this.caUrl(this.opts.directoryUrl, "directory"), headers: { Accept: "application/json" } });
    const body = parseJson(res.body) as Record<string, unknown> | null;
    if (res.status !== 200 || !body) throw errorFor(problemOf(body, res.status));
    this.directory = {
      newNonce: this.caUrl(body.newNonce, "newNonce"),
      newAccount: this.caUrl(body.newAccount, "newAccount"),
      newOrder: this.caUrl(body.newOrder, "newOrder"),
    };
    return this.directory;
  }

  private takeNonce(res: AcmeHttpResponse): void {
    const nonce = res.headers["replay-nonce"];
    this.nonce = nonce && NONCE_RE.test(nonce) ? nonce : null;
  }

  private async freshNonce(): Promise<string> {
    const res = await this.send({ method: "HEAD", url: (await this.getDirectory()).newNonce, headers: {} });
    this.takeNonce(res);
    const nonce = this.nonce;
    this.nonce = null;
    if (!nonce) throw new AcmeError("acme_failed", "ACME: the CA gave no nonce");
    return nonce;
  }

  /** Flattened JWS (RFC 8555 §6.2). `payload` null is POST-as-GET. */
  private sign(url: string, nonce: string, payload: unknown, withJwk: boolean): string {
    if (!withJwk && !this.accountUrl) throw new AcmeError("acme_failed", "ACME: no account");
    const header = { alg: "ES256", nonce, url, ...(withJwk ? { jwk: this.jwk } : { kid: this.accountUrl }) };
    const protectedPart = b64url(JSON.stringify(header));
    const payloadPart = payload === null ? "" : b64url(JSON.stringify(payload));
    const signature = crypto
      .sign("sha256", Buffer.from(`${protectedPart}.${payloadPart}`), { key: this.opts.accountKey, dsaEncoding: "ieee-p1363" })
      .toString("base64url");
    return JSON.stringify({ protected: protectedPart, payload: payloadPart, signature });
  }

  private async post(url: string, payload: unknown, o: { withJwk?: boolean; accept?: string; failAs?: AcmeErrorCode } = {}): Promise<AcmeHttpResponse> {
    for (let attempt = 0; ; attempt++) {
      const nonce = this.nonce ?? (await this.freshNonce());
      this.nonce = null;
      const res = await this.send({
        method: "POST",
        url,
        headers: { "Content-Type": "application/jose+json", ...(o.accept ? { Accept: o.accept } : {}) },
        body: this.sign(url, nonce, payload, o.withJwk === true),
      });
      this.takeNonce(res);
      if (res.status >= 200 && res.status < 300) return res;
      const problem = problemOf(parseJson(res.body), res.status);
      // RFC 8555 §6.5: the error answer carries a new nonce for the retry
      if (problem.type === `${ERROR_PREFIX}badNonce` && attempt < MAX_BAD_NONCE_RETRIES) continue;
      throw errorFor(problem, o.failAs);
    }
  }

  private async readObject<T>(url: string): Promise<{ body: T; res: AcmeHttpResponse }> {
    const res = await this.post(url, null);
    const body = parseJson(res.body);
    if (!body || typeof body !== "object") throw new AcmeError("acme_failed", "ACME: the CA sent no JSON object");
    return { body: body as T, res };
  }

  /** Reads `url` again until `done`, with back-off, inside the budget of the order. */
  private async poll<T>(url: string, done: (body: T) => boolean, deadline: number): Promise<T> {
    let backoff = 1_000;
    for (;;) {
      const { body, res } = await this.readObject<T>(url);
      if (done(body)) return body;
      const retryAfter = Number(res.headers["retry-after"]);
      const wait = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : backoff, RETRY_AFTER_CAP_MS);
      if (this.now() + wait > deadline) {
        throw new AcmeError("acme_failed", "ACME: timed out", { detail: "The certificate authority did not finish in time" });
      }
      await this.sleep(wait);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }

  /** Makes the account when there is none (RFC 8555 §7.3). Returns the account URL. */
  async ensureAccount(): Promise<string> {
    if (this.accountUrl) return this.accountUrl;
    const { newAccount } = await this.getDirectory();
    const res = await this.post(
      newAccount,
      { termsOfServiceAgreed: true, ...(this.opts.contactEmail ? { contact: [`mailto:${this.opts.contactEmail}`] } : {}) },
      { withJwk: true },
    );
    this.accountUrl = this.caUrl(res.headers.location, "account");
    return this.accountUrl;
  }

  /**
   * Gets a certificate for `host` and the public key in `csrDer`.
   * `present` must make the key authorization available at
   * `http://<host>/.well-known/acme-challenge/<token>` before it returns.
   * @returns the certificate chain as PEM, leaf first.
   * @throws AcmeError
   */
  async issue(params: { host: string; csrDer: Buffer; present: (challenge: AcmeChallenge) => Promise<void> }): Promise<string> {
    const host = params.host.toLowerCase();
    const directory = await this.getDirectory();
    await this.ensureAccount();
    const deadline = this.now() + (this.opts.pollBudgetMs ?? 60_000);

    const created = await this.post(directory.newOrder, { identifiers: [{ type: "dns", value: host }] });
    const orderUrl = this.caUrl(created.headers.location, "order");
    let order = (parseJson(created.body) ?? {}) as OrderBody;
    const authorizations = Array.isArray(order.authorizations) ? order.authorizations : [];
    if (authorizations.length !== 1) throw new AcmeError("acme_failed", "ACME: expected one authorization");
    const authzUrl = this.caUrl(authorizations[0], "authorization");
    const finalizeUrl = this.caUrl(order.finalize, "finalize");

    let authz = (await this.readObject<AuthorizationBody>(authzUrl)).body;
    if (authz.identifier?.type !== "dns" || String(authz.identifier?.value).toLowerCase() !== host) {
      throw new AcmeError("acme_failed", "ACME: the authorization is for another name");
    }
    if (authz.status === "pending") {
      const challenge = (authz.challenges ?? []).find((c) => c.type === "http-01");
      if (!challenge || typeof challenge.token !== "string" || !TOKEN_RE.test(challenge.token)) {
        throw new AcmeError("acme_challenge_failed", "ACME: no http-01 challenge", { detail: "The certificate authority offered no HTTP-01 challenge" });
      }
      const challengeUrl = this.caUrl(challenge.url, "challenge");
      await params.present({ token: challenge.token, keyAuthorization: keyAuthorization(challenge.token, this.jwk) });
      await this.post(challengeUrl, {}, { failAs: "acme_challenge_failed" });
      authz = await this.poll<AuthorizationBody>(authzUrl, (a) => a.status !== "pending", deadline);
    }
    if (authz.status !== "valid") {
      const failed = (authz.challenges ?? []).find((c) => c.type === "http-01" && c.error) ?? (authz.challenges ?? []).find((c) => c.error);
      const problem = problemOf(failed?.error);
      throw new AcmeError("acme_challenge_failed", `ACME: authorization is ${String(authz.status)}`, {
        ...problem,
        detail: problem.detail ?? "The certificate authority could not validate the name",
      });
    }

    order = await this.poll<OrderBody>(orderUrl, (o) => o.status !== "pending", deadline);
    if (order.status === "ready") {
      const finalized = await this.post(finalizeUrl, { csr: params.csrDer.toString("base64url") });
      order = (parseJson(finalized.body) ?? {}) as OrderBody;
      if (order.status !== "valid" && order.status !== "invalid") {
        order = await this.poll<OrderBody>(orderUrl, (o) => o.status === "valid" || o.status === "invalid", deadline);
      }
    }
    if (order.status !== "valid") {
      const problem = problemOf(order.error);
      throw errorFor({ ...problem, detail: problem.detail ?? `The order ended as ${String(order.status).slice(0, 20)}` });
    }

    const cert = await this.post(this.caUrl(order.certificate, "certificate"), null, { accept: "application/pem-certificate-chain" });
    if (!/-----BEGIN CERTIFICATE-----/.test(cert.body)) throw new AcmeError("acme_failed", "ACME: the CA sent no certificate");
    return cert.body;
  }
}
