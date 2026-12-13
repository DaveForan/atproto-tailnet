/** ACME account and challenges, issuance attempts, name holds and the members' service CAs (ADR-0044). */

import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants, users } from "./tenancy.js";
import { servicePosts } from "./sharing.js";

/** The account of this instance at one ACME directory. */
export const acmeAccounts = pgTable("acme_accounts", {
  directoryUrl: text("directory_url").primaryKey(),
  accountUrl: text("account_url").notNull(),
  /** PEM private key, encrypted with a key derived from SESSION_SECRET. */
  privateKey: text("private_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** HTTP-01 answers of the orders in progress. */
export const acmeChallenges = pgTable("acme_challenges", {
  token: text("token").primaryKey(),
  host: text("host").notNull(),
  keyAuthorization: text("key_authorization").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * One row per issuance attempt, for the limits and for the claim of a post: a row without `finishedAt` is an order in progress.
 * The rows outlive their post, author and tailnet, so that removing one of them does not give the budget back.
 */
export const certificateAttempts = pgTable(
  "certificate_attempts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    postId: uuid("post_id").references(() => servicePosts.id, { onDelete: "set null" }),
    /** The author who asked. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
    /** True when the CA issued. */
    ok: boolean("ok").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("certificate_attempts_post_idx").on(t.postId, t.createdAt),
    index("certificate_attempts_user_idx").on(t.userId, t.createdAt),
    index("certificate_attempts_tenant_idx").on(t.tenantId, t.createdAt),
    index("certificate_attempts_created_idx").on(t.createdAt),
    // One order at a time for a post
    uniqueIndex("certificate_attempts_in_progress_idx").on(t.postId).where(sql`${t.finishedAt} IS NULL`),
  ],
);

/**
 * The names of device-public services that have a certificate from the public CA, until that certificate ends.
 * Security: the holder of the key can show the certificate until then, so nobody else gets the name before.
 * No foreign keys: a hold outlives its post, author and tailnet.
 */
export const devicePublicNameHolds = pgTable("device_public_name_holds", {
  /** Lower case. */
  name: text("name").primaryKey(),
  heldUntil: timestamp("held_until", { withTimezone: true }).notNull(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  postId: uuid("post_id").notNull(),
});

/** The CA certificate a member signs their device-mode certificates with. Public data only. */
export const serviceCas = pgTable("service_cas", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  pem: text("pem").notNull(),
  fingerprint: text("fingerprint").notNull(),
  notAfter: timestamp("not_after", { withTimezone: true }).notNull(),
  subject: text("subject").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
