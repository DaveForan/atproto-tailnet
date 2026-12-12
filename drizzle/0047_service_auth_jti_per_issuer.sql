-- A token id (jti) is unique only for its issuer. With a key on jti alone, one issuer
-- could use up the jti of another issuer's token before that token arrived.
ALTER TABLE "service_auth_jti_cache" DROP CONSTRAINT IF EXISTS "service_auth_jti_cache_pkey";--> statement-breakpoint
ALTER TABLE "service_auth_jti_cache" ADD CONSTRAINT "service_auth_jti_cache_issuer_did_jti_pk" PRIMARY KEY ("issuer_did","jti");
