/**
 * @module routes/service-ca
 * A member's own service CA certificate (ADR-0044): stored so that each viewing device can fetch and install it.
 * Dashboard sessions only. The CA's private key never comes here.
 */

import { Router } from "express";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { serviceCas } from "../db/schema.js";
import { requireSession } from "./helpers.js";
import { parseBody } from "./validation.js";
import { stepUpForSession } from "../auth/step-up.js";
import { logAudit } from "../audit/log.js";
import { privateServiceDomain } from "../orchestrator/gateway.js";
import { validateServiceCa } from "../identity/x509-constraints.js";

export const serviceCaRouter = Router({ caseSensitive: true });

async function mine(userId: string) {
  const [row] = await db.select().from(serviceCas).where(eq(serviceCas.userId, userId));
  return row ?? null;
}

const summary = (row: typeof serviceCas.$inferSelect) => ({
  fingerprint: row.fingerprint,
  notAfter: row.notAfter,
  subject: row.subject,
  createdAt: row.createdAt,
});

serviceCaRouter.get("/api/service-ca/mine", requireSession, async (req, res) => {
  const row = await mine(req.session.userId!);
  res.json({ ca: row ? summary(row) : null });
});

serviceCaRouter.put("/api/service-ca/mine", requireSession, stepUpForSession, async (req, res) => {
  const userId = req.session.userId!;
  const parsed = parseBody(z.object({ pem: z.string() }), req, res);
  if (!parsed) return;
  const domain = await privateServiceDomain();
  if (!domain) {
    res.status(400).json({ error: "This instance has no private service domain, so device mode is not available", code: "device_mode_unavailable" });
    return;
  }
  const checked = validateServiceCa(parsed.data.pem, domain);
  if (!checked.ok) {
    res.status(400).json({
      error: `This is not a CA certificate limited to ${domain}. Make one with scripts/service-ca init`,
      code: "invalid_ca",
      reason: checked.reason,
    });
    return;
  }
  const values = { pem: checked.pem, fingerprint: checked.fingerprint, notAfter: checked.notAfter, subject: checked.subject, createdAt: new Date() };
  const [row] = await db
    .insert(serviceCas)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: serviceCas.userId, set: values })
    .returning();
  logAudit({ tenantId: null, actorUserId: userId, action: "service_ca_updated", metadata: { fingerprint: checked.fingerprint } });
  res.json({ ca: summary(row) });
});

serviceCaRouter.delete("/api/service-ca/mine", requireSession, stepUpForSession, async (req, res) => {
  const userId = req.session.userId!;
  const removed = await db.delete(serviceCas).where(eq(serviceCas.userId, userId)).returning({ fingerprint: serviceCas.fingerprint });
  if (removed.length > 0) {
    logAudit({ tenantId: null, actorUserId: userId, action: "service_ca_removed", metadata: { fingerprint: removed[0].fingerprint } });
  }
  res.json({ ca: null });
});

serviceCaRouter.get("/api/service-ca/mine/ca.crt", requireSession, async (req, res) => {
  const row = await mine(req.session.userId!);
  if (!row) {
    res.status(404).json({ error: "No service CA is stored" });
    return;
  }
  res
    .set("Content-Type", "application/x-x509-ca-cert")
    .set("Content-Disposition", 'attachment; filename="tailnet-service-ca.crt"')
    .set("Cache-Control", "no-store")
    .send(row.pem);
});
