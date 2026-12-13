/**
 * @module routes/service-certificates
 * Certificates of device-mode services (ADR-0044): issuance from a public CA for a CSR of the device,
 * the HTTP-01 answer for the CA, and the expiry record of a certificate the member made.
 */

import express, { Router, type Request, type Response, type NextFunction } from "express";
import { X509Certificate } from "node:crypto";
import { z } from "zod";
import { and, eq, ne } from "drizzle-orm";
import { db } from "../db/index.js";
import { servicePosts } from "../db/schema.js";
import { requireAuth, param, authUserId } from "./helpers.js";
import { tenantGuard, tenantCtx } from "./guard.js";
import { parseBody } from "./validation.js";
import { loadPost, certificateOf, deviceLabelProblem } from "./boards.js";
import { logAudit } from "../audit/log.js";
import { notifyUser } from "../notifications/service.js";
import { logger } from "../logger.js";
import { deviceServiceDomain, privateServiceDomain } from "../orchestrator/gateway.js";
import { servedOnDevice } from "../access/compiler.js";
import { deviceServiceHost } from "../shared/service-url.js";
import { MAX_PEM_BYTES, singlePemBlock } from "../identity/pem.js";
import { AcmeError } from "../acme/client.js";
import { challengeAnswer, claimAttempt, finishAttempt, issueCertificate, takeIssuanceSlot } from "../acme/issuance.js";
import { holdName } from "../acme/name-holds.js";
import { isInstanceHost } from "../acme/protected-hosts.js";

export const serviceCertificatesRouter = Router({ caseSensitive: true });
/** Mounted before sessions and CSRF: the CA is an anonymous caller with the Host of a service. */
export const acmeChallengeRouter = Router({ caseSensitive: true });

const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PEM_TYPE = "application/x-pem-file";
const CSR_TYPE = "application/pkcs10";

/**
 * HTTP-01 answer (RFC 8555 §8.3).
 * Security: it answers only for the host of the order, so a token is useless under any other name.
 */
acmeChallengeRouter.get("/.well-known/acme-challenge/:token", async (req, res) => {
  const host = (req.hostname ?? "").toLowerCase();
  // The dashboard and the control plane never prove a name to the CA, whatever the database has
  const answer = isInstanceHost(host) ? null : await challengeAnswer(param(req, "token"), host).catch(() => null);
  res.set("Cache-Control", "no-store").set("X-Content-Type-Options", "nosniff").type("text/plain");
  if (answer === null) {
    res.status(404).send("Not found");
    return;
  }
  res.send(answer);
});

/** The prefix in any letter case: the proxy in front matches the path without case, and the routes of the app do not. */
export const ACME_CHALLENGE_PREFIX = /^\/\.well-known\/acme-challenge(?=\/|$)/i;

/** Mounted on {@link ACME_CHALLENGE_PREFIX} after the router: any other method or path under it is 404 here. */
export function acmeChallengeEnd(_req: Request, res: Response): void {
  res.status(404).set("Cache-Control", "no-store").set("X-Content-Type-Options", "nosniff").type("text/plain").send("Not found");
}

const rawCsr = express.text({ type: CSR_TYPE, limit: MAX_PEM_BYTES });

/** Reads a raw `application/pkcs10` body. A body over the limit gets the JSON answer of an invalid CSR. */
function csrBody(req: Request, res: Response, next: NextFunction): void {
  rawCsr(req, res, (err?: unknown) => {
    if (err) {
      res.status(400).json({ error: "The CSR must be one PEM CERTIFICATE REQUEST of at most 8 KiB", code: "invalid_csr" });
      return;
    }
    next();
  });
}

type Post = NonNullable<Awaited<ReturnType<typeof loadPost>>>;

/** The post when the caller is its author, else null. Other members get the answer of an unknown post. */
async function ownPost(req: Request, res: Response): Promise<Post | null> {
  const post = await loadPost(tenantCtx(res).tenant.id, param(req, "postId"));
  if (!post || post.authorId !== authUserId(req)) {
    res.status(404).json({ error: "Post not found" });
    return null;
  }
  return post;
}

/** Lets only the author of the post pass, and keeps the post for the handler. Runs before the body of the request is read. */
async function authorOnly(req: Request, res: Response, next: NextFunction): Promise<void> {
  const post = await ownPost(req, res);
  if (!post) return;
  res.locals.ownPost = post;
  next();
}

/** The host name in the certificate of a device-mode post, or null after the refusal was sent. */
async function certificateHost(post: Post, res: Response): Promise<string | null> {
  const isPublic = post.tlsMode === "device-public";
  const domains = {
    serviceDomain: null,
    privateServiceDomain: isPublic ? null : await privateServiceDomain(),
    deviceServiceDomain: isPublic ? await deviceServiceDomain() : null,
  };
  const host = deviceServiceHost(post, domains)?.toLowerCase() ?? null;
  if (!host) {
    res
      .status(400)
      .json(
        isPublic
          ? { error: "This instance has no device service domain, so public certificates are not available", code: "device_public_unavailable" }
          : { error: "This instance has no private service domain, so device mode is not available", code: "device_mode_unavailable" },
      );
    return null;
  }
  if (!HOST_RE.test(host)) {
    res.status(400).json({ error: "The service name does not make a valid host name", code: "invalid_host" });
    return null;
  }
  const labelProblem = isPublic ? await deviceLabelProblem(tenantCtx(res).tenant, domains.deviceServiceDomain) : null;
  if (labelProblem) {
    res.status(labelProblem.status).json({ error: labelProblem.error, code: labelProblem.code });
    return null;
  }
  return host;
}

/**
 * Issues a certificate from the public CA for the CSR of the device. Lockdown does not stop it: it changes no access.
 * Security: the server takes the CSR as it is and never has the private key. The CA refuses a CSR for another name.
 */
serviceCertificatesRouter.post(
  "/api/tenants/:tenantId/boards/posts/:postId/certificate",
  requireAuth,
  tenantGuard(),
  authorOnly,
  csrBody,
  async (req, res) => {
    const { tenant, userId } = tenantCtx(res);
    const post = res.locals.ownPost as Post;
    if (post.tlsMode !== "device-public" || !servedOnDevice(post)) {
      res.status(400).json({ error: "Only a device-public web service gets a certificate from the public CA", code: "not_device_public" });
      return;
    }
    const pem = req.is(CSR_TYPE) ? req.body : (req.body as { csr?: unknown } | undefined)?.csr;
    const csr = singlePemBlock(pem, "CERTIFICATE REQUEST");
    if ("reason" in csr || csr.der[0] !== 0x30) {
      res.status(400).json({ error: "The CSR must be one PEM CERTIFICATE REQUEST of at most 8 KiB", code: "invalid_csr" });
      return;
    }
    const host = await certificateHost(post, res);
    if (!host) return;

    const audit = (action: "service_certificate_issued" | "service_certificate_failed", metadata: Record<string, unknown>) =>
      logAudit({ tenantId: tenant.id, actorUserId: userId, action, targetType: "service_post", targetId: post.id, metadata: { host, ...metadata } });

    // The slot is taken first: a busy process uses none of the member's attempts
    const freeSlot = takeIssuanceSlot();
    if (!freeSlot) {
      res
        .status(503)
        .set("Retry-After", "30")
        .json({ error: "The server is issuing other certificates. Try again in a moment", code: "certificate_busy" });
      return;
    }
    let issued: Awaited<ReturnType<typeof issueCertificate>>;
    try {
      const claim = await claimAttempt({ postId: post.id, userId, tenantId: tenant.id });
      if (claim === "in_progress") {
        res.status(409).json({ error: "A certificate for this service is being issued", code: "certificate_in_progress" });
        return;
      }
      if (claim === "limited") {
        res.status(429).json({ error: "Too many certificate requests. Try again later", code: "certificate_rate_limited" });
        return;
      }
      let ok = false;
      try {
        issued = await issueCertificate(host, csr.der);
        ok = true;
      } catch (err) {
        const known = err instanceof AcmeError ? err : null;
        if (!known) logger.error({ err, postId: post.id }, "certificate issuance failed");
        audit("service_certificate_failed", { code: known?.code ?? "acme_failed", type: known?.type ?? null });
        res
          .status(502)
          .json({ error: "The certificate authority did not issue the certificate", code: known?.code ?? "acme_failed", detail: known?.detail ?? null });
        return;
      } finally {
        // A claim that stays open is ignored after five minutes
        await finishAttempt(claim.id, ok).catch((err) => logger.error({ err, postId: post.id }, "could not end the certificate attempt"));
      }
      // The certificate exists for this name whatever the post is now, so the hold is written first and without conditions
      await holdName(post.name!, { tenantId: tenant.id, userId, postId: post.id }, issued.notAfter);
      // The post can change while the order runs: the record is for this name in this mode only
      await db
        .update(servicePosts)
        .set({ certNotAfter: issued.notAfter, certFingerprint: issued.fingerprint, certIssuer: "public", certWarnedAt: null })
        .where(
          and(
            eq(servicePosts.id, post.id),
            eq(servicePosts.tlsMode, "device-public"),
            eq(servicePosts.name, post.name!),
            ne(servicePosts.status, "removed"),
          ),
        );
    } finally {
      freeSlot();
    }
    audit("service_certificate_issued", { fingerprint: issued.fingerprint, notAfter: issued.notAfter.toISOString() });
    // Security: the author sees every issuance, so one made with a stolen token does not stay hidden
    notifyUser(tenant.id, post.authorId, "service_certificate_issued", {
      title: "A certificate was issued for your service",
      body: `A public certificate for ${host} ("${post.title}") was issued. It ends on ${issued.notAfter.toISOString().slice(0, 10)}. If you did not ask for it, revoke your agent tokens.`,
      link: "/#board/mine",
    });
    if (req.accepts(["application/json", PEM_TYPE]) === PEM_TYPE) {
      res.set("X-Certificate-Not-After", issued.notAfter.toISOString()).type(PEM_TYPE).send(issued.chain);
      return;
    }
    res.json({ certificate: issued.chain, notAfter: issued.notAfter.toISOString(), fingerprint: issued.fingerprint });
  },
);

/** The DNS names of a certificate, lower case. A quoted (escaped) entry never equals a host name. */
function dnsNames(cert: X509Certificate): string[] {
  return (cert.subjectAltName ?? "")
    .split(", ")
    .filter((entry) => entry.startsWith("DNS:"))
    .map((entry) => entry.slice(4).toLowerCase());
}

/**
 * Records the expiry of the certificate that the member put on the device, for the expiry warning.
 * Only public data of the leaf is read; nothing here is evidence of what the device serves.
 */
serviceCertificatesRouter.put(
  "/api/tenants/:tenantId/boards/posts/:postId/certificate-info",
  requireAuth,
  tenantGuard(),
  async (req, res) => {
    const post = await ownPost(req, res);
    if (!post) return;
    if (!servedOnDevice(post)) {
      res.status(400).json({ error: "Only a device-mode web service has a certificate on the device", code: "not_device_mode" });
      return;
    }
    const parsed = parseBody(z.object({ pem: z.string() }), req, res);
    if (!parsed) return;
    const host = await certificateHost(post, res);
    if (!host) return;
    const refuse = (reason: string) => res.status(400).json({ error: "That is not the certificate of this service", code: "invalid_certificate", reason });
    const block = singlePemBlock(parsed.data.pem, "CERTIFICATE");
    if ("reason" in block) return void refuse(block.reason === "too_large" ? "too_large" : "not_one_certificate");
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(block.der);
    } catch {
      return void refuse("unparseable");
    }
    if (cert.ca) return void refuse("is_a_ca");
    if (!dnsNames(cert).includes(host)) return void refuse("name_mismatch");
    const notAfter = new Date(cert.validTo);
    if (Number.isNaN(notAfter.getTime())) return void refuse("unparseable");

    const [updated] = await db
      .update(servicePosts)
      .set({
        certNotAfter: notAfter,
        certFingerprint: cert.fingerprint256,
        certIssuer: post.tlsMode === "device-public" ? "public" : "own",
        certWarnedAt: null,
      })
      .where(eq(servicePosts.id, post.id))
      .returning();
    res.json({ certificate: certificateOf(updated) });
  },
);

serviceCertificatesRouter.delete(
  "/api/tenants/:tenantId/boards/posts/:postId/certificate-info",
  requireAuth,
  tenantGuard(),
  async (req, res) => {
    const post = await ownPost(req, res);
    if (!post) return;
    await db
      .update(servicePosts)
      .set({ certNotAfter: null, certFingerprint: null, certIssuer: null, certWarnedAt: null })
      .where(eq(servicePosts.id, post.id));
    res.json({ certificate: null });
  },
);
