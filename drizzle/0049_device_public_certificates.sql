-- Device mode with a public certificate, the member's service CA and certificate expiry (ADR-0044).
ALTER TABLE "service_posts" DROP CONSTRAINT IF EXISTS "service_posts_tls_mode_check";--> statement-breakpoint
ALTER TABLE "service_posts" ADD CONSTRAINT "service_posts_tls_mode_check" CHECK ("tls_mode" IN ('gateway', 'device', 'device-public'));--> statement-breakpoint
ALTER TABLE "service_posts" ADD COLUMN IF NOT EXISTS "cert_not_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "service_posts" ADD COLUMN IF NOT EXISTS "cert_fingerprint" text;--> statement-breakpoint
ALTER TABLE "service_posts" ADD COLUMN IF NOT EXISTS "cert_issuer" text;--> statement-breakpoint
ALTER TABLE "service_posts" ADD COLUMN IF NOT EXISTS "cert_warned_at" timestamp with time zone;--> statement-breakpoint
-- A public CA issues for the name, so it is unique in the whole instance.
CREATE UNIQUE INDEX IF NOT EXISTS "service_posts_device_public_name_idx" ON "service_posts" (lower("name")) WHERE "tls_mode" = 'device-public' AND "status" <> 'removed';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_posts_cert_not_after_idx" ON "service_posts" ("cert_not_after") WHERE "cert_not_after" IS NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "acme_accounts" (
	"directory_url" text PRIMARY KEY NOT NULL,
	"account_url" text NOT NULL,
	"private_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "acme_challenges" (
	"token" text PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"key_authorization" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "certificate_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid REFERENCES "service_posts"("id") ON DELETE set null,
	"user_id" uuid REFERENCES "users"("id") ON DELETE set null,
	"tenant_id" uuid REFERENCES "tenants"("id") ON DELETE set null,
	"ok" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "certificate_attempts_post_idx" ON "certificate_attempts" ("post_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "certificate_attempts_user_idx" ON "certificate_attempts" ("user_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "certificate_attempts_tenant_idx" ON "certificate_attempts" ("tenant_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "certificate_attempts_created_idx" ON "certificate_attempts" ("created_at");--> statement-breakpoint
-- One order at a time for a post: a row without finished_at is the claim.
CREATE UNIQUE INDEX IF NOT EXISTS "certificate_attempts_in_progress_idx" ON "certificate_attempts" ("post_id") WHERE "finished_at" IS NULL;--> statement-breakpoint
-- A name with a certificate from the public CA stays with its holder until the certificate ends.
CREATE TABLE IF NOT EXISTS "device_public_name_holds" (
	"name" text PRIMARY KEY NOT NULL,
	"held_until" timestamp with time zone NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"post_id" uuid NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "service_cas" (
	"user_id" uuid PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"pem" text NOT NULL,
	"fingerprint" text NOT NULL,
	"not_after" timestamp with time zone NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE IF NOT EXISTS 'service_certificate_issued';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE IF NOT EXISTS 'service_certificate_failed';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE IF NOT EXISTS 'service_ca_updated';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE IF NOT EXISTS 'service_ca_removed';
