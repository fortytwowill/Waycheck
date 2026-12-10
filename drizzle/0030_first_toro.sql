ALTER TABLE "journey" DROP CONSTRAINT "journey_close_reason_values";--> statement-breakpoint
ALTER TABLE "approval" ALTER COLUMN "arrival_extension_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "approval" ADD COLUMN "departure_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "approval" ADD COLUMN "arrival_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "approval" ADD COLUMN "reasons" text;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_departure_uniq" ON "approval" USING btree ("journey_id") WHERE "approval"."arrival_extension_id" is null;--> statement-breakpoint
ALTER TABLE "approval" ADD CONSTRAINT "approval_subject" CHECK (("approval"."arrival_extension_id" is null) = ("approval"."departure_at" is not null)
        and ("approval"."departure_at" is null) = ("approval"."arrival_at" is null)
        and ("approval"."arrival_at" is null) = ("approval"."reasons" is null));--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_close_reason_values" CHECK ("journey"."close_reason" is null or "journey"."close_reason" in ('no_hands_free', 'traveller_cancelled', 'idle_timeout', 'not_started', 'arrived', 'bad_input', 'monitor_closed', 'no_routes', 'approval_denied'));