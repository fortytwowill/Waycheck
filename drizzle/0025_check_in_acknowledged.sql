ALTER TYPE "public"."check_in_state" ADD VALUE 'acknowledged';--> statement-breakpoint
ALTER TABLE "check_in" ADD COLUMN "acknowledged_at" timestamp with time zone;