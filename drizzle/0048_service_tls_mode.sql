-- Where TLS ends for a web service post: the gateway (default) or the member's device (ADR-0041).
ALTER TABLE "service_posts" ADD COLUMN IF NOT EXISTS "tls_mode" text DEFAULT 'gateway' NOT NULL;--> statement-breakpoint
ALTER TABLE "service_posts" DROP CONSTRAINT IF EXISTS "service_posts_tls_mode_check";--> statement-breakpoint
ALTER TABLE "service_posts" ADD CONSTRAINT "service_posts_tls_mode_check" CHECK ("tls_mode" IN ('gateway', 'device'));
