ALTER TABLE "users" ADD COLUMN "handle_verified_at" timestamp;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "handle_checked_at" timestamp;--> statement-breakpoint
UPDATE "users" SET "handle_verified_at" = now();--> statement-breakpoint
UPDATE "users" u SET "handle" = u."did", "handle_verified_at" = NULL
WHERE EXISTS (
  SELECT 1 FROM "users" o
  WHERE lower(o."handle") = lower(u."handle") AND o."id" <> u."id"
    AND (o."updated_at", o."id") > (u."updated_at", u."id")
);--> statement-breakpoint
UPDATE "users" SET "handle" = lower("handle") WHERE "handle" <> lower("handle") AND "handle" NOT LIKE 'did:%';--> statement-breakpoint
CREATE UNIQUE INDEX "users_handle_unique" ON "users" (lower("handle"));
