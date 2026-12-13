/**
 * @module acme/name-holds
 * A device-public name with a certificate from the public CA stays with its holder until the certificate ends (ADR-0044).
 */

import { and, eq, gt, lt, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { devicePublicNameHolds } from "../db/schema.js";

export interface NameHolder {
  tenantId: string;
  userId: string;
  /** Null for a post that does not exist yet. */
  postId: string | null;
}

/** Records that `holder` has a certificate for `name` until `until`. A later certificate moves the end, never back. */
export async function holdName(name: string, holder: NameHolder & { postId: string }, until: Date): Promise<void> {
  const row = { name: name.toLowerCase(), heldUntil: until, tenantId: holder.tenantId, userId: holder.userId, postId: holder.postId };
  await db
    .insert(devicePublicNameHolds)
    .values(row)
    .onConflictDoUpdate({
      target: devicePublicNameHolds.name,
      set: {
        heldUntil: sql`greatest(${devicePublicNameHolds.heldUntil}, excluded.held_until)`,
        tenantId: row.tenantId,
        userId: row.userId,
        postId: row.postId,
      },
    });
}

/**
 * True when a certificate for `name` is still valid in other hands.
 * The same post, and the same author in the same tailnet, can use the name again: they hold the key already.
 */
export async function nameHeldByOther(name: string, asker: NameHolder, now: Date = new Date()): Promise<boolean> {
  const [hold] = await db
    .select()
    .from(devicePublicNameHolds)
    .where(and(eq(devicePublicNameHolds.name, name.toLowerCase()), gt(devicePublicNameHolds.heldUntil, now)));
  if (!hold) return false;
  if (asker.postId !== null && hold.postId === asker.postId) return false;
  return !(hold.tenantId === asker.tenantId && hold.userId === asker.userId);
}

export async function sweepNameHolds(now: Date = new Date()): Promise<void> {
  await db.delete(devicePublicNameHolds).where(lt(devicePublicNameHolds.heldUntil, now));
}
