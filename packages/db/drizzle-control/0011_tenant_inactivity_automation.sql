ALTER TABLE "tenants" ADD COLUMN "last_activity_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "inactive_reminder_claimed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "inactive_reminder_sent_at" timestamp with time zone;
--> statement-breakpoint
-- Start the inactivity clock at deployment: session history may have been pruned, so
-- deriving it would wrongly mark active organizations idle and email their owners.
UPDATE "tenants" SET "last_activity_at" = now();
--> statement-breakpoint
ALTER TABLE "tenants" ALTER COLUMN "last_activity_at" SET DEFAULT now();
--> statement-breakpoint
-- migration-lint-allow set-not-null: all existing rows are backfilled; DEFAULT now() handles inserts from older app versions
ALTER TABLE "tenants" ALTER COLUMN "last_activity_at" SET NOT NULL;
--> statement-breakpoint
-- migration-lint-allow index-existing-table: required control-plane lookup index for inactivity scheduling; accept the write lock during this deployment migration
CREATE INDEX "tenants_inactivity_idx" ON "tenants" USING btree ("status", "last_activity_at");
