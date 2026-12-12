/**
 * @module identity/stored-handle
 * The handle kept in `users.handle`: unique, and checked again on a schedule.
 * A handle can move to another account. Applications and approvers read this name as identity.
 */

import { and, asc, eq, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { logger } from "../logger.js";
import { lookupVerifiedHandle } from "./handles.js";

const RECHECK_AFTER_MS = 24 * 60 * 60 * 1000;
/** A handle that fails to verify for this long is replaced by the DID. Lookups can fail for a time. */
const DROP_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH = 5;

type Executor = Pick<typeof db, "update">;

/** Takes `handle` away from every other account. Call it in the transaction that stores the handle for `did`. */
export async function releaseHandleFromOthers(tx: Executor, did: string, handle: string): Promise<void> {
  await tx
    .update(users)
    .set({ handle: users.did, handleVerifiedAt: null, updatedAt: new Date() })
    .where(and(eq(sql`lower(${users.handle})`, handle.toLowerCase()), ne(users.did, did)));
}

/** Stores a handle that verified just now for `userId`. */
export async function storeVerifiedHandle(userId: string, did: string, handle: string, now: Date = new Date()): Promise<void> {
  const clean = handle.toLowerCase();
  await db.transaction(async (tx) => {
    await releaseHandleFromOthers(tx, did, clean);
    await tx.update(users).set({ handle: clean, handleVerifiedAt: now, handleCheckedAt: now }).where(eq(users.id, userId));
  });
}

/** Checks the stored handles that were not checked for the longest time. Returns true when one changed. */
export async function recheckStoredHandles(now: Date = new Date()): Promise<boolean> {
  const due = await db
    .select({ id: users.id, did: users.did, handle: users.handle, verifiedAt: users.handleVerifiedAt })
    .from(users)
    .where(or(isNull(users.handleCheckedAt), lt(users.handleCheckedAt, new Date(now.getTime() - RECHECK_AFTER_MS))))
    .orderBy(sql`${users.handleCheckedAt} asc nulls first`, asc(users.id))
    .limit(BATCH);

  let changed = false;
  for (const user of due) {
    const verified = await lookupVerifiedHandle(user.did);
    if (verified) {
      if (verified.toLowerCase() !== user.handle) changed = true;
      await storeVerifiedHandle(user.id, user.did, verified, now);
      continue;
    }
    const expired = !user.verifiedAt || user.verifiedAt.getTime() < now.getTime() - DROP_AFTER_MS;
    if (user.handle === user.did || !expired) {
      await db.update(users).set({ handleCheckedAt: now }).where(eq(users.id, user.id));
      continue;
    }
    logger.warn({ did: user.did, handle: user.handle }, "stored handle no longer verifies; replaced by the DID");
    await db.update(users).set({ handle: user.did, handleCheckedAt: now, updatedAt: now }).where(eq(users.id, user.id));
    changed = true;
  }
  return changed;
}
