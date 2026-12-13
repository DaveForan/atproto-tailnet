/**
 * @module orchestrator/hostnames
 * Public tailnet addresses (`<name>.<BASE_DOMAIN>`): one primary, routed aliases, and retired names.
 * `tenants.slug` is the permanent internal id and never resolves publicly.
 * Security: retired names stay reserved, so nobody takes over a name that devices or links still use.
 */

import { randomInt } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/index.js";
import { tenants, tenantHostnames } from "../db/schema.js";
import { sharedControlUrl, tenantPublicUrl } from "../config.js";
import { reservedDeviceLabel } from "../acme/protected-hosts.js";

/** The db client or an open transaction. */
export type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** One DNS label: lowercase letters, digits, inner hyphens, 1-63 chars. */
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Live (primary + alias) names a tailnet may hold at once. */
export const MAX_LIVE_HOSTNAMES = 5;

/** How long a retired name stays reserved before anyone may claim it. */
export const RETIRED_QUARANTINE_MS = 30 * 24 * 60 * 60 * 1000;

/** Names that would be confusing or impersonate infrastructure. */
export const RESERVED_HOSTNAMES = new Set([
  "www", "api", "app", "admin", "administrator", "root", "mail", "smtp", "imap", "pop",
  "ns", "ns1", "ns2", "dns", "ftp", "ssh", "vpn", "derp", "relay", "stun", "turn",
  "login", "auth", "oauth", "sso", "account", "accounts", "dashboard", "console",
  "status", "health", "metrics", "internal", "localhost", "static", "assets", "cdn",
  "mcp", "operator", "support", "help", "security", "abuse", "postmaster", "hostmaster",
  "webmaster", "noc", "billing", "docs", "blog", "test", "staging", "dev",
  "tailscale", "headscale", "coordinator", "control", "controlplane",
  // Default service domain `svc.<BASE_DOMAIN>` (ADR-0038)
  "svc",
]);

export type HostnameError =
  | "invalid"
  | "reserved"
  | "taken"
  | "too_many";

/** Normalises and validates a requested name. */
export function validateHostname(input: unknown): { ok: true; name: string } | { ok: false; error: HostnameError } {
  if (typeof input !== "string") return { ok: false, error: "invalid" };
  const name = input.trim().toLowerCase();
  if (!LABEL_RE.test(name) || name.includes("--")) return { ok: false, error: "invalid" };
  // `<label>.<BASE_DOMAIN>` is the domain of device-public services (ADR-0044)
  if (RESERVED_HOSTNAMES.has(name) || name === reservedDeviceLabel()) return { ok: false, error: "reserved" };
  return { ok: true, name };
}

/** Falls back to the internal slug when no primary exists. */
export async function primaryHostname(tenantId: string, fallbackSlug?: string): Promise<string> {
  const [row] = await db
    .select({ slug: tenantHostnames.slug })
    .from(tenantHostnames)
    .where(
      and(
        eq(tenantHostnames.tenantId, tenantId),
        eq(tenantHostnames.isPrimary, true),
        isNull(tenantHostnames.retiredAt),
      ),
    )
    .limit(1);
  if (row) return row.slug;
  if (fallbackSlug) return fallbackSlug;
  const [t] = await db.select({ slug: tenants.slug }).from(tenants).where(eq(tenants.id, tenantId));
  return t?.slug ?? "";
}

/** True when every tailnet's devices use one shared control URL (`CONTROL_DOMAIN` is set). */
export function usesSharedControlUrl(): boolean {
  return sharedControlUrl() !== null;
}

/**
 * Login server URL for new devices. The pre-auth key or the sign-in selects the tailnet.
 * Without `CONTROL_DOMAIN` each tailnet has its own control name, so this is the primary address.
 */
export async function tenantLoginServerFor(tenant: { id: string; slug: string }): Promise<string> {
  if (usesSharedControlUrl()) return sharedControlUrl()!;
  return tenantPublicUrl(await primaryHostname(tenant.id, tenant.slug));
}

export async function liveHostnamesByTenant(tenantIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (tenantIds.length === 0) return out;
  const rows = await db
    .select({ slug: tenantHostnames.slug, tenantId: tenantHostnames.tenantId, isPrimary: tenantHostnames.isPrimary })
    .from(tenantHostnames)
    .where(and(inArray(tenantHostnames.tenantId, tenantIds), isNull(tenantHostnames.retiredAt)));
  // Primary first, then alphabetical (stable Caddy config)
  rows.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.slug.localeCompare(b.slug));
  for (const r of rows) {
    const list = out.get(r.tenantId) ?? [];
    list.push(r.slug);
    out.set(r.tenantId, list);
  }
  return out;
}

/** Resolves live names (primary or alias) only. */
export async function tenantIdForHostname(name: string): Promise<string | null> {
  const v = validateHostname(name);
  // Reserved names were never assignable, but an internal slug may predate the list
  const lookup = v.ok ? v.name : typeof name === "string" ? name.toLowerCase() : "";
  if (!lookup) return null;
  const [row] = await db
    .select({ tenantId: tenantHostnames.tenantId })
    .from(tenantHostnames)
    .where(and(eq(tenantHostnames.slug, lookup), isNull(tenantHostnames.retiredAt)))
    .limit(1);
  return row?.tenantId ?? null;
}

/** Security: public links resolve live names only, never the internal slug. */
export async function tenantIdForPublicLink(name: string): Promise<string | null> {
  return tenantIdForHostname(name);
}


const ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"; // no 0/o/1/l
const ADJECTIVES = [
  "amber", "ancient", "autumn", "bold", "brave", "bright", "calm", "clever", "cool", "copper",
  "crimson", "crisp", "dawn", "deep", "eager", "early", "fair", "fancy", "fast", "fresh",
  "gentle", "golden", "grand", "green", "happy", "hidden", "humble", "icy", "jolly", "keen",
  "kind", "late", "lively", "lucky", "lunar", "mellow", "misty", "noble", "north", "olive",
  "patient", "plain", "polar", "proud", "quick", "quiet", "rapid", "rare", "rosy", "royal",
  "rustic", "silent", "silver", "sly", "solar", "spring", "steady", "still", "sunny", "swift",
  "tidy", "velvet", "warm", "wild",
];
const NOUNS = [
  "anchor", "aspen", "badger", "beacon", "birch", "bison", "breeze", "brook", "canyon", "cedar",
  "cliff", "cloud", "comet", "coral", "cove", "crane", "creek", "delta", "dune", "falcon",
  "fern", "fjord", "forest", "fox", "garden", "glade", "grove", "harbor", "hawk", "heron",
  "hill", "island", "lagoon", "lake", "lark", "maple", "meadow", "mesa", "moon", "moss",
  "oak", "orbit", "otter", "owl", "peak", "pine", "planet", "pond", "prairie", "raven",
  "reef", "ridge", "river", "robin", "shore", "sparrow", "spruce", "star", "stone", "summit",
  "tide", "trail", "valley", "willow",
];

/** Opaque internal id (`t-` + 10 chars, ~50 bits). Never shown publicly. */
export function generateInternalSlug(): string {
  let s = "t-";
  for (let i = 0; i < 10; i++) s += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return s;
}

/** Random public name, e.g. `quiet-harbor-4821`. It reveals nothing about the owner. */
export function generateFriendlyName(): string {
  const a = ADJECTIVES[randomInt(ADJECTIVES.length)];
  const n = NOUNS[randomInt(NOUNS.length)];
  return `${a}-${n}-${randomInt(1000, 10000)}`;
}

export async function generateAvailableFriendlyName(): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const candidate = generateFriendlyName();
    if (await hostnameAvailableFor(candidate, "")) return candidate;
  }
  throw new Error("Could not generate a free tailnet address");
}

/**
 * False for another tailnet's live name, internal slug, or quarantined retired name.
 * A tailnet can always re-claim its own names.
 */
export async function hostnameAvailableFor(name: string, tenantId: string, now = new Date()): Promise<boolean> {
  const [row] = await db
    .select({ tenantId: tenantHostnames.tenantId, retiredAt: tenantHostnames.retiredAt })
    .from(tenantHostnames)
    .where(eq(tenantHostnames.slug, name))
    .limit(1);
  if (row && row.tenantId !== tenantId) {
    if (!row.retiredAt) return false;
    if (now.getTime() - row.retiredAt.getTime() < RETIRED_QUARANTINE_MS) return false;
  }
  const [internal] = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.slug, name))
    .limit(1);
  return !internal || internal.id === tenantId;
}

export async function registerInitialHostname(
  tenantId: string,
  name: string,
  executor: DbExecutor = db,
): Promise<void> {
  await executor
    .insert(tenantHostnames)
    .values({ slug: name, tenantId, isPrimary: true })
    .onConflictDoNothing();
}

/** The previous primary stays as a live alias. */
export async function setPrimaryHostname(
  tenantId: string,
  requested: unknown,
  now = new Date(),
): Promise<{ ok: true; name: string } | { ok: false; error: HostnameError }> {
  const v = validateHostname(requested);
  if (!v.ok) return v;
  const name = v.name;

  return db.transaction(async (tx) => {
    const own = await tx
      .select()
      .from(tenantHostnames)
      .where(eq(tenantHostnames.tenantId, tenantId));
    const existing = own.find((h) => h.slug === name);
    if (existing && existing.isPrimary && !existing.retiredAt) return { ok: true as const, name };

    if (!existing) {
      if (!(await hostnameAvailableFor(name, tenantId, now))) return { ok: false as const, error: "taken" as const };
      const live = own.filter((h) => !h.retiredAt).length;
      if (live >= MAX_LIVE_HOSTNAMES) return { ok: false as const, error: "too_many" as const };
    } else if (existing.retiredAt) {
      const live = own.filter((h) => !h.retiredAt).length;
      if (live >= MAX_LIVE_HOSTNAMES) return { ok: false as const, error: "too_many" as const };
    }

    await tx
      .update(tenantHostnames)
      .set({ isPrimary: false })
      .where(and(eq(tenantHostnames.tenantId, tenantId), eq(tenantHostnames.isPrimary, true)));

    if (existing) {
      await tx
        .update(tenantHostnames)
        .set({ isPrimary: true, retiredAt: null })
        .where(eq(tenantHostnames.slug, name));
    } else {
      // A long-retired name from another tailnet is released first
      await tx.delete(tenantHostnames).where(eq(tenantHostnames.slug, name));
      await tx.insert(tenantHostnames).values({ slug: name, tenantId, isPrimary: true });
    }
    return { ok: true as const, name };
  });
}

/** Stops routing an alias. Returns false for the primary or a name that is not a live alias. */
export async function retireHostname(tenantId: string, name: string, now = new Date()): Promise<boolean> {
  const updated = await db
    .update(tenantHostnames)
    .set({ retiredAt: now })
    .where(
      and(
        eq(tenantHostnames.tenantId, tenantId),
        eq(tenantHostnames.slug, name),
        eq(tenantHostnames.isPrimary, false),
        isNull(tenantHostnames.retiredAt),
      ),
    )
    .returning({ slug: tenantHostnames.slug });
  return updated.length > 0;
}

/** All of a tailnet's names, for the settings UI. */
export async function listHostnames(tenantId: string) {
  return db
    .select({
      name: tenantHostnames.slug,
      primary: tenantHostnames.isPrimary,
      createdAt: tenantHostnames.createdAt,
      retiredAt: tenantHostnames.retiredAt,
    })
    .from(tenantHostnames)
    .where(eq(tenantHostnames.tenantId, tenantId))
    .orderBy(tenantHostnames.createdAt);
}
