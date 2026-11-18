CREATE TYPE "public"."approval_state" AS ENUM('pending', 'approved', 'denied', 'withdrawn');--> statement-breakpoint
CREATE TABLE "approval" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"journey_id" uuid NOT NULL,
	"arrival_extension_id" uuid NOT NULL,
	"state" "approval_state" DEFAULT 'pending' NOT NULL,
	"asked_person_id" uuid,
	"asked_position" integer,
	"asked_at" timestamp with time zone,
	"decided_by_person_id" uuid,
	"decided_at" timestamp with time zone,
	"denial_cause" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_extension_uniq" UNIQUE("arrival_extension_id"),
	CONSTRAINT "approval_denial_cause_values" CHECK ("approval"."denial_cause" is null or "approval"."denial_cause" in ('approver_no', 'timeout', 'no_approver')),
	CONSTRAINT "approval_denied_has_cause" CHECK (("approval"."state" = 'denied') = ("approval"."denial_cause" is not null))
);
--> statement-breakpoint
CREATE TABLE "arrival_extension" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"journey_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"requested_by_user_id" text NOT NULL,
	"previous_arrival" timestamp with time zone NOT NULL,
	"new_arrival" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"risk_score_before" integer,
	"risk_score_after" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "arrival_extension_journey_seq_uniq" UNIQUE("journey_id","seq"),
	CONSTRAINT "arrival_extension_later" CHECK ("arrival_extension"."new_arrival" > "arrival_extension"."previous_arrival"),
	CONSTRAINT "arrival_extension_reason_length" CHECK (char_length("arrival_extension"."reason") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "journey" DROP CONSTRAINT "journey_close_reason_values";--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "closed_by_user_id" text;--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "close_note" text;--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "arrival_extended_to" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "journey" ADD COLUMN "extension_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "approval" ADD CONSTRAINT "approval_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval" ADD CONSTRAINT "approval_journey_id_journey_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."journey"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval" ADD CONSTRAINT "approval_arrival_extension_id_arrival_extension_id_fk" FOREIGN KEY ("arrival_extension_id") REFERENCES "public"."arrival_extension"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval" ADD CONSTRAINT "approval_asked_person_id_person_id_fk" FOREIGN KEY ("asked_person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval" ADD CONSTRAINT "approval_decided_by_person_id_person_id_fk" FOREIGN KEY ("decided_by_person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "arrival_extension" ADD CONSTRAINT "arrival_extension_journey_id_journey_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."journey"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "arrival_extension" ADD CONSTRAINT "arrival_extension_requested_by_user_id_auth_user_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_pending_journey_idx" ON "approval" USING btree ("journey_id") WHERE "approval"."state" = 'pending';--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_closed_by_user_id_auth_user_id_fk" FOREIGN KEY ("closed_by_user_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_monitor_close_recorded" CHECK ("journey"."close_reason" is distinct from 'monitor_closed' or ("journey"."closed_by_user_id" is not null and "journey"."close_note" is not null));--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_closed_by_only_monitor_close" CHECK ("journey"."closed_by_user_id" is null or "journey"."close_reason" = 'monitor_closed');--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_close_note_length" CHECK ("journey"."close_note" is null or char_length("journey"."close_note") between 1 and 500);--> statement-breakpoint
ALTER TABLE "journey" ADD CONSTRAINT "journey_close_reason_values" CHECK ("journey"."close_reason" is null or "journey"."close_reason" in ('no_hands_free', 'traveller_cancelled', 'idle_timeout', 'not_started', 'arrived', 'bad_input', 'monitor_closed'));