CREATE TYPE "public"."phone_coverage" AS ENUM('yes', 'no', 'unsure');--> statement-breakpoint
CREATE TYPE "public"."weather_condition" AS ENUM('clear', 'rain', 'snow', 'fog_or_smoke', 'ice', 'wind', 'other');--> statement-breakpoint
ALTER TYPE "public"."declaration_step" ADD VALUE 'hours_slept' BEFORE 'hands_free';--> statement-breakpoint
ALTER TYPE "public"."declaration_step" ADD VALUE 'physical_condition' BEFORE 'hands_free';--> statement-breakpoint
ALTER TYPE "public"."declaration_step" ADD VALUE 'mental_condition' BEFORE 'hands_free';--> statement-breakpoint
ALTER TYPE "public"."declaration_step" ADD VALUE 'weather' BEFORE 'hands_free';--> statement-breakpoint
ALTER TYPE "public"."declaration_step" ADD VALUE 'phone_coverage' BEFORE 'hands_free';--> statement-breakpoint
CREATE TABLE "declared_condition" (
	"journey_id" uuid PRIMARY KEY NOT NULL,
	"minutes_slept" integer,
	"physical_condition" integer,
	"mental_condition" integer,
	"retain_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "declared_condition_minutes_range" CHECK ("declared_condition"."minutes_slept" is null or "declared_condition"."minutes_slept" between 0 and 1440),
	CONSTRAINT "declared_condition_physical_range" CHECK ("declared_condition"."physical_condition" is null or "declared_condition"."physical_condition" between 1 and 3),
	CONSTRAINT "declared_condition_mental_range" CHECK ("declared_condition"."mental_condition" is null or "declared_condition"."mental_condition" between 1 and 3)
);
--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "declared_weather" "weather_condition";--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "fetched_weather" "weather_condition";--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "weather_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "phone_coverage" "phone_coverage";--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "risk_score" integer;--> statement-breakpoint
ALTER TABLE "declared_condition" ADD CONSTRAINT "declared_condition_journey_id_journey_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."journey"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_risk_score_range" CHECK ("journey"."risk_score" is null or "journey"."risk_score" between 0 and 8);