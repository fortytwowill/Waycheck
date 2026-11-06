CREATE TYPE "public"."check_in_state" AS ENUM('scheduled', 'prompted', 'confirmed', 'flagged');--> statement-breakpoint
CREATE TYPE "public"."consent_status" AS ENUM('pending', 'granted', 'revoked');--> statement-breakpoint
CREATE TYPE "public"."declaration_step" AS ENUM('start_point', 'destination', 'departure', 'arrival', 'hands_free');--> statement-breakpoint
CREATE TYPE "public"."journey_state" AS ENUM('declaring', 'ready', 'underway', 'arrived', 'cancelled', 'expired');--> statement-breakpoint
CREATE TYPE "public"."message_direction" AS ENUM('inbound', 'outbound');--> statement-breakpoint
CREATE TYPE "public"."message_status" AS ENUM('pending', 'sending', 'sent', 'delivered', 'undelivered', 'failed', 'received');--> statement-breakpoint
CREATE TYPE "public"."person_role" AS ENUM('traveller', 'monitor');--> statement-breakpoint
CREATE TABLE "check_in" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"journey_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"total" integer NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"state" "check_in_state" DEFAULT 'scheduled' NOT NULL,
	"reprompted" boolean DEFAULT false NOT NULL,
	"prompt_sent_at" timestamp with time zone,
	"replied_at" timestamp with time zone,
	"flag_alerted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_in_journey_seq_uniq" UNIQUE("journey_id","seq")
);
--> statement-breakpoint
CREATE TABLE "company" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"time_zone" text NOT NULL,
	"sms_number" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_sms_number_unique" UNIQUE("sms_number")
);
--> statement-breakpoint
CREATE TABLE "journey" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"traveller_id" uuid NOT NULL,
	"monitor_id" uuid NOT NULL,
	"state" "journey_state" DEFAULT 'declaring' NOT NULL,
	"declaration_step" "declaration_step",
	"bad_input_count" integer DEFAULT 0 NOT NULL,
	"start_point" text,
	"destination" text,
	"planned_departure" timestamp with time zone,
	"expected_arrival" timestamp with time zone,
	"hands_free" boolean,
	"started_at" timestamp with time zone,
	"arrival_prompt_sent_at" timestamp with time zone,
	"arrival_alert_sent_at" timestamp with time zone,
	"arrived_at" timestamp with time zone,
	"close_reason" text,
	"last_inbound_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "journey_declaring_has_step" CHECK (("journey"."state" = 'declaring') = ("journey"."declaration_step" is not null)),
	CONSTRAINT "journey_arrival_after_departure" CHECK ("journey"."expected_arrival" is null or "journey"."planned_departure" is null or "journey"."expected_arrival" > "journey"."planned_departure"),
	CONSTRAINT "journey_close_reason_values" CHECK ("journey"."close_reason" is null or "journey"."close_reason" in ('no_hands_free', 'traveller_cancelled', 'idle_timeout', 'not_started', 'arrived', 'bad_input'))
);
--> statement-breakpoint
CREATE TABLE "message_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"person_id" uuid,
	"journey_id" uuid,
	"direction" "message_direction" NOT NULL,
	"purpose" text NOT NULL,
	"body" text NOT NULL,
	"status" "message_status" NOT NULL,
	"provider_sid" text,
	"dedupe_key" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "person" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"role" "person_role" NOT NULL,
	"consent" "consent_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "person_company_phone_uniq" UNIQUE("company_id","phone")
);
--> statement-breakpoint
ALTER TABLE "check_in" ADD CONSTRAINT "check_in_journey_id_journey_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."journey"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_traveller_id_person_id_fk" FOREIGN KEY ("traveller_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_monitor_id_person_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_log" ADD CONSTRAINT "message_log_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_log" ADD CONSTRAINT "message_log_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_log" ADD CONSTRAINT "message_log_journey_id_journey_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."journey"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "journey_one_active_per_traveller" ON "journey" USING btree ("traveller_id") WHERE "journey"."state" in ('declaring', 'ready', 'underway');--> statement-breakpoint
CREATE INDEX "journey_company_state_idx" ON "journey" USING btree ("company_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "message_log_provider_sid_uniq" ON "message_log" USING btree ("provider_sid") WHERE "message_log"."provider_sid" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "message_log_dedupe_key_uniq" ON "message_log" USING btree ("dedupe_key") WHERE "message_log"."dedupe_key" is not null;--> statement-breakpoint
CREATE INDEX "message_log_pending_idx" ON "message_log" USING btree ("created_at") WHERE "message_log"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "message_log_sending_idx" ON "message_log" USING btree ("updated_at") WHERE "message_log"."status" = 'sending';--> statement-breakpoint
CREATE INDEX "person_company_role_idx" ON "person" USING btree ("company_id","role");