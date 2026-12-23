ALTER TYPE "public"."recurring_run_status" ADD VALUE 'skipped_inactive';--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "last_activity_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "automation_paused_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "automation_resumed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "inactive_reminder_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "inactive_reminder_next_at" timestamp with time zone;