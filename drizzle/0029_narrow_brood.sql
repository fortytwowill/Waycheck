ALTER TABLE "journey" DROP CONSTRAINT "journey_close_reason_values";--> statement-breakpoint
ALTER TYPE "public"."declaration_step" RENAME VALUE 'arrival' TO 'route';--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "route_offer" jsonb;--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "route_choice" smallint;--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_route_choice_range" CHECK ("journey"."route_choice" is null or "journey"."route_choice" between 1 and 3);--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_close_reason_values" CHECK ("journey"."close_reason" is null or "journey"."close_reason" in ('no_hands_free', 'traveller_cancelled', 'idle_timeout', 'not_started', 'arrived', 'bad_input', 'monitor_closed', 'no_routes'));
