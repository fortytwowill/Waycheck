CREATE TYPE "public"."night_travel_answer" AS ENUM('yes', 'no', 'unsure');--> statement-breakpoint
CREATE TYPE "public"."road_condition" AS ENUM('dry', 'wet', 'snow', 'ice', 'closure', 'other');--> statement-breakpoint
ALTER TYPE "public"."declaration_step" ADD VALUE 'road_conditions' BEFORE 'phone_coverage';--> statement-breakpoint
ALTER TYPE "public"."declaration_step" ADD VALUE 'night_travel' BEFORE 'phone_coverage';--> statement-breakpoint
ALTER TABLE "journey" DROP CONSTRAINT "journey_risk_score_range";--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "declared_weather_note" text;--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "declared_road" "road_condition";--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "declared_road_note" text;--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "night_travel" "night_travel_answer";--> statement-breakpoint
ALTER TABLE "journey" DROP COLUMN "fetched_weather";--> statement-breakpoint
ALTER TABLE "journey" DROP COLUMN "weather_verified";--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_risk_score_range" CHECK ("journey"."risk_score" is null or "journey"."risk_score" between 0 and 16);--> statement-breakpoint
-- Scores computed under the old rules lack the two new answers and counted
-- unverified sources; they now show as "—" rather than as a wrong number.
UPDATE "journey" SET "risk_score" = NULL WHERE "risk_score" IS NOT NULL;
