/**
 * @module acme/issuance
 * The instance's ACME account, the HTTP-01 answers and the issuance limits (ADR-0044), all in the database
 * so that every replica agrees. No database connection is held while a request to the CA runs.
 */

import { generateKeyPairSync, hkdfSync, X509Certificate } from "node:crypto";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { acmeAccounts, acmeChallenges, certificateAttempts } from "../db/schema.js";
import { LOCK_CERTIFICATE_ATTEMPTS } from "../db/locks.js";
import { encryptPrivateKey, loadPrivateKey } from "../identity/keys.js";
import { pemBlocks } from "../identity/pem.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { sweepNameHolds } from "./name-holds.js";
import { AcmeClient, AcmeError, nodeAcmeTransport, type AcmeTransport } from "./client.js";

/** Issuance attempts in 24 hours for one post, for one author (all their posts) and for one tailnet. */
export const MAX_ATTEMPTS_PER_POST = 3;
export const MAX_ATTEMPTS_PER_USER = 6;
export const MAX_ATTEMPTS_PER_TENANT = 10;
/** Issuance attempts of the instance in one hour. */
export const MAX_ATTEMPTS_PER_INSTANCE = 20;
/** Certificates of the instance in 7 days. Let's Encrypt gives a registered domain 50 in a week. */
export const MAX_ISSUED_PER_WEEK = 35;
/** Orders that one process runs at the same time. */
export const MAX_CONCURRENT_ISSUANCES = 2;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** An order ends well before this. An older claim is from a process that stopped. */
export const STALE_CLAIM_MS = 5 * 60_000;
/** An order polls for about a minute; the answer stays a little longer for the CA's last requests. */
const CHALLENGE_TTL_MS = 10 * 60_000;

const keys = new Map<string, string>();

/** AES-256 key (hex) for the account key at rest. It is not in the database. */
export function accountEncryptionKey(secret: string = config.sessionSecret): string {
  let key = keys.get(secret);
  if (!key) {
    key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "acme-account-key-v1", 32)).toString("hex");
    keys.set(secret, key);
  }
  return key;
}

const aadFor = (directoryUrl: string) => `acme-account:${directoryUrl}`;

type ClientBase = Omit<ConstructorParameters<typeof AcmeClient>[0], "accountKey" | "accountUrl">;

function storedClient(base: ClientBase, row: typeof acmeAccounts.$inferSelect): AcmeClient | null {
  try {
    const accountKey = loadPrivateKey(row.privateKey, accountEncryptionKey(), { aad: aadFor(base.directoryUrl) });
    return new AcmeClient({ ...base, accountKey, accountUrl: row.accountUrl });
  } catch {
    return null;
  }
}

async function storedAccount(directoryUrl: string) {
  const [row] = await db.select().from(acmeAccounts).where(eq(acmeAccounts.directoryUrl, directoryUrl));
  return row ?? null;
}

/**
 * The ACME client of this instance. The first use makes the account at the CA, with no database connection held;
 * then the first stored account wins, so replicas share one.
 * A stored key that no longer decrypts (new SESSION_SECRET) is replaced by a new account.
 */
export async function loadAcmeClient(transport?: AcmeTransport): Promise<AcmeClient> {
  const directoryUrl = config.acmeDirectoryUrl;
  const base: ClientBase = {
    directoryUrl,
    contactEmail: config.acmeContactEmail,
    allowInsecure: config.acmeAllowInsecure,
    transport: transport ?? nodeAcmeTransport({ allowInsecure: config.acmeAllowInsecure }),
  };
  const row = await storedAccount(directoryUrl);
  if (row) {
    const client = storedClient(base, row);
    if (client) return client;
    logger.warn({ directoryUrl }, "the stored ACME account key does not decrypt; making a new account");
  }
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const client = new AcmeClient({ ...base, accountKey: privateKey });
  const accountUrl = await client.ensureAccount();
  const stored = encryptPrivateKey(
    privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    accountEncryptionKey(),
    aadFor(directoryUrl),
  );
  // Only the row that did not decrypt goes: an account that another replica stored in the meantime stays
  if (row) {
    await db.delete(acmeAccounts).where(and(eq(acmeAccounts.directoryUrl, directoryUrl), eq(acmeAccounts.privateKey, row.privateKey)));
  }
  await db.insert(acmeAccounts).values({ directoryUrl, accountUrl, privateKey: stored }).onConflictDoNothing();
  const winner = await storedAccount(directoryUrl);
  if (!winner || winner.privateKey === stored) return client;
  const shared = storedClient(base, winner);
  if (!shared) throw new AcmeError("acme_failed", "ACME: the stored account key does not decrypt");
  return shared;
}

/** Forgets the stored account, after the CA said that it does not exist. */
async function forgetAccount(): Promise<void> {
  await db.delete(acmeAccounts).where(eq(acmeAccounts.directoryUrl, config.acmeDirectoryUrl));
}

let running = 0;

/** Takes one of the order slots of this process. Returns the function that gives it back, or null when all are in use. */
export function takeIssuanceSlot(): (() => void) | null {
  if (running >= MAX_CONCURRENT_ISSUANCES) return null;
  running++;
  let held = true;
  return () => {
    if (held) running--;
    held = false;
  };
}

export interface AttemptOwner {
  postId: string;
  userId: string;
  tenantId: string;
}

/**
 * Claims the post for one order and records the attempt, unless an order runs for the post or a limit is reached.
 * All of it is one short transaction under one lock, so parallel requests cannot pass a limit together, and
 * no connection stays in use while the order runs.
 * Security: the limits per author and per tailnet stop one member, or one tailnet, from using the budget of the whole instance.
 */
export async function claimAttempt(owner: AttemptOwner, now: Date = new Date()): Promise<{ id: string } | "in_progress" | "limited"> {
  const a = certificateAttempts;
  const since = (ms: number) => new Date(now.getTime() - ms).toISOString();
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_CERTIFICATE_ATTEMPTS})`);
    await tx
      .update(a)
      .set({ finishedAt: now })
      .where(and(isNull(a.finishedAt), lt(a.createdAt, new Date(now.getTime() - STALE_CLAIM_MS))));
    const open = await tx.select({ id: a.id }).from(a).where(and(eq(a.postId, owner.postId), isNull(a.finishedAt)));
    if (open.length > 0) return "in_progress" as const;
    const day = since(DAY_MS);
    const [n] = await tx
      .select({
        post: sql<number>`count(*) FILTER (WHERE ${a.postId} = ${owner.postId} AND ${a.createdAt} > ${day})::int`,
        user: sql<number>`count(*) FILTER (WHERE ${a.userId} = ${owner.userId} AND ${a.createdAt} > ${day})::int`,
        tenant: sql<number>`count(*) FILTER (WHERE ${a.tenantId} = ${owner.tenantId} AND ${a.createdAt} > ${day})::int`,
        hour: sql<number>`count(*) FILTER (WHERE ${a.createdAt} > ${since(HOUR_MS)})::int`,
        // An order in progress can still become a certificate
        issued: sql<number>`count(*) FILTER (WHERE ${a.ok} OR ${a.finishedAt} IS NULL)::int`,
      })
      .from(a)
      .where(gt(a.createdAt, new Date(now.getTime() - WEEK_MS)));
    if (
      n.post >= MAX_ATTEMPTS_PER_POST ||
      n.user >= MAX_ATTEMPTS_PER_USER ||
      n.tenant >= MAX_ATTEMPTS_PER_TENANT ||
      n.hour >= MAX_ATTEMPTS_PER_INSTANCE ||
      n.issued >= MAX_ISSUED_PER_WEEK
    ) {
      return "limited" as const;
    }
    const [row] = await tx.insert(a).values({ ...owner, createdAt: now }).returning({ id: a.id });
    return { id: row.id };
  });
}

/** Ends the claim of an attempt and records the outcome. */
export async function finishAttempt(id: string, ok: boolean, now: Date = new Date()): Promise<void> {
  await db.update(certificateAttempts).set({ ok, finishedAt: now }).where(eq(certificateAttempts.id, id));
}

export interface IssuedCertificate {
  /** PEM chain, leaf first. */
  chain: string;
  notAfter: Date;
  /** SHA-256 of the leaf: upper-case hex with colons. */
  fingerprint: string;
}

/**
 * Gets a certificate for `host` from the configured CA. The HTTP-01 answer is in the database only while the order runs.
 * @throws AcmeError
 */
export async function issueCertificate(host: string, csrDer: Buffer, transport?: AcmeTransport): Promise<IssuedCertificate> {
  const client = await loadAcmeClient(transport);
  const tokens: string[] = [];
  let chain: string;
  try {
    chain = await client.issue({
      host,
      csrDer,
      present: async ({ token, keyAuthorization }) => {
        tokens.push(token);
        const row = { token, host, keyAuthorization, expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) };
        await db
          .insert(acmeChallenges)
          .values(row)
          .onConflictDoUpdate({ target: acmeChallenges.token, set: { host, keyAuthorization, expiresAt: row.expiresAt } });
      },
    });
  } catch (err) {
    if (err instanceof AcmeError && err.type === "urn:ietf:params:acme:error:accountDoesNotExist") {
      await forgetAccount().catch(() => {});
    }
    throw err;
  } finally {
    for (const token of tokens) {
      await db.delete(acmeChallenges).where(eq(acmeChallenges.token, token)).catch(() => {});
    }
  }
  const blocks = pemBlocks(chain, "CERTIFICATE");
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(blocks[0] ?? "");
  } catch {
    throw new AcmeError("acme_failed", "ACME: the certificate does not parse");
  }
  if (!leaf.checkHost(host)) throw new AcmeError("acme_failed", "ACME: the certificate is for another name");
  return { chain: blocks.map((b) => `${b.trim()}\n`).join(""), notAfter: new Date(leaf.validTo), fingerprint: leaf.fingerprint256 };
}

/** The key authorization for `token` when the request came for the host of its order, else null. */
export async function challengeAnswer(token: string, host: string, now: Date = new Date()): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(token)) return null;
  const [row] = await db.select().from(acmeChallenges).where(eq(acmeChallenges.token, token));
  if (!row || row.host !== host.toLowerCase() || row.expiresAt.getTime() <= now.getTime()) return null;
  return row.keyAuthorization;
}

/** Removes expired HTTP-01 answers and name holds, and attempts that no limit counts any more. Called by the monitor. */
export async function sweepAcmeState(now: Date = new Date()): Promise<void> {
  await db.delete(acmeChallenges).where(lt(acmeChallenges.expiresAt, now));
  await db.delete(certificateAttempts).where(lt(certificateAttempts.createdAt, new Date(now.getTime() - WEEK_MS)));
  await sweepNameHolds(now);
}
