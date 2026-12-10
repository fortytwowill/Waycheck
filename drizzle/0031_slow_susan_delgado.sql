CREATE TYPE "public"."incident_state" AS ENUM('open', 'resolved');--> statement-breakpoint
ALTER TYPE "public"."check_in_state" ADD VALUE 'skipped';--> statement-breakpoint
CREATE TABLE "incident" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"journey_id" uuid NOT NULL,
	"state" "incident_state" DEFAULT 'open' NOT NULL,
	"type" text,
	"reported_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" text,
	"resolved_by_user_id" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_type_values" CHECK ("incident"."type" is null or "incident"."type" in ('breakdown', 'road_closure', 'accident', 'weather_change', 'other')),
	CONSTRAINT "incident_resolution_values" CHECK ("incident"."resolution" is null or "incident"."resolution" in ('resumed', 'closed', 'arrived')),
	CONSTRAINT "incident_resolved_recorded" CHECK (("incident"."state" = 'resolved') = ("incident"."resolved_at" is not null and "incident"."resolution" is not null)),
	CONSTRAINT "incident_resolver_and_note" CHECK ("incident"."resolution" is null or "incident"."resolution" = 'arrived' or ("incident"."resolved_by_user_id" is not null and char_length("incident"."note") between 1 and 500))
);
--> statement-breakpoint
ALTER TABLE "incident" ADD CONSTRAINT "incident_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident" ADD CONSTRAINT "incident_journey_id_journey_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."journey"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident" ADD CONSTRAINT "incident_resolved_by_user_id_auth_user_id_fk" FOREIGN KEY ("resolved_by_user_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_one_open_per_journey" ON "incident" USING btree ("journey_id") WHERE "incident"."state" = 'open';