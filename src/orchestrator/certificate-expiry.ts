/**
 * @module orchestrator/certificate-expiry
 * Tells the author of a device-mode service that the certificate on the device expires soon (ADR-0044).
 */

import { and, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import { db } from "../db/index.js";
import { servicePosts } from "../db/schema.js";
import { notifyUser } from "../notifications/service.js";

export const CERT_WARN_DAYS = 21;
export const CERT_REPEAT_DAYS = 7;
const DAY_MS = 24 * 3_600_000;

export interface CertRow {
  id: string;
  certNotAfter: Date | null;
  certWarnedAt: Date | null;
}

/** The posts whose author gets a warning now: the certificate ends within 21 days, and the last warning is a week old. Pure. */
export function planCertWarnings<R extends CertRow>(rows: R[], now: Date): R[] {
  return rows.filter((row) => {
    if (!row.certNotAfter || row.certNotAfter.getTime() - now.getTime() > CERT_WARN_DAYS * DAY_MS) return false;
    return !row.certWarnedAt || now.getTime() - row.certWarnedAt.getTime() >= CERT_REPEAT_DAYS * DAY_MS;
  });
}

/** One round for every device-mode post. Returns the number of warnings sent. */
export async function sweepCertificateExpiry(now: Date = new Date()): Promise<number> {
  const rows = await db
    .select({
      id: servicePosts.id,
      tenantId: servicePosts.tenantId,
      authorId: servicePosts.authorId,
      title: servicePosts.title,
      certNotAfter: servicePosts.certNotAfter,
      certWarnedAt: servicePosts.certWarnedAt,
    })
    .from(servicePosts)
    .where(
      and(
        isNotNull(servicePosts.certNotAfter),
        lte(servicePosts.certNotAfter, new Date(now.getTime() + CERT_WARN_DAYS * DAY_MS)),
        inArray(servicePosts.tlsMode, ["device", "device-public"]),
        inArray(servicePosts.status, ["approved", "pending"]),
      ),
    )
    .orderBy(servicePosts.certNotAfter)
    .limit(500);
  let sent = 0;
  for (const row of planCertWarnings(rows, now)) {
    // The write decides: a second sweep at the same time sends nothing
    const claimed = await db
      .update(servicePosts)
      .set({ certWarnedAt: now })
      .where(
        and(
          eq(servicePosts.id, row.id),
          row.certWarnedAt ? eq(servicePosts.certWarnedAt, row.certWarnedAt) : isNull(servicePosts.certWarnedAt),
        ),
      )
      .returning({ id: servicePosts.id });
    if (claimed.length === 0) continue;
    const expired = row.certNotAfter!.getTime() <= now.getTime();
    const day = row.certNotAfter!.toISOString().slice(0, 10);
    notifyUser(row.tenantId, row.authorId, "service_certificate_expiring", {
      title: expired ? "A service certificate has expired" : "A service certificate expires soon",
      body: expired
        ? `The certificate of "${row.title}" expired on ${day}. Browsers refuse the service until the device has a new one.`
        : `The certificate of "${row.title}" expires on ${day}. Put a new certificate on the device before that day.`,
      link: "/#board/mine",
    });
    sent++;
  }
  return sent;
}
