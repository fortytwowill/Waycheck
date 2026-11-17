CREATE TYPE "public"."enrolment_state" AS ENUM('invited', 'submitted', 'approved', 'rejected', 'cancelled');--> statement-breakpoint
CREATE TABLE "traveller_enrolment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"invited_phone" text,
	"invited_email" text,
	"token_hash" text NOT NULL,
	"token_expires_at" timestamp with time zone NOT NULL,
	"link_sent_at" timestamp with time zone NOT NULL,
	"invited_by_user_id" text NOT NULL,
	"state" "enrolment_state" DEFAULT 'invited' NOT NULL,
	"name" text,
	"phone" text,
	"email" text,
	"emergency_contact_name" text,
	"emergency_contact_phone" text,
	"emergency_contact_relationship" text,
	"consented_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone,
	"person_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "traveller_enrolment_token_uniq" UNIQUE("token_hash"),
	CONSTRAINT "traveller_enrolment_has_contact" CHECK ("traveller_enrolment"."invited_phone" is not null or "traveller_enrolment"."invited_email" is not null),
	CONSTRAINT "traveller_enrolment_submitted_complete" CHECK ("traveller_enrolment"."state" not in ('submitted', 'approved', 'rejected') or ("traveller_enrolment"."name" is not null and "traveller_enrolment"."phone" is not null and "traveller_enrolment"."email" is not null and "traveller_enrolment"."emergency_contact_name" is not null and "traveller_enrolment"."emergency_contact_phone" is not null and "traveller_enrolment"."emergency_contact_relationship" is not null and "traveller_enrolment"."consented_at" is not null and "traveller_enrolment"."submitted_at" is not null)),
	CONSTRAINT "traveller_enrolment_approved_has_person" CHECK (("traveller_enrolment"."state" = 'approved') = ("traveller_enrolment"."person_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "message_log" ADD COLUMN "to_phone" text;--> statement-breakpoint
ALTER TABLE "person" ADD COLUMN "emergency_contact_name" text;--> statement-breakpoint
ALTER TABLE "person" ADD COLUMN "emergency_contact_phone" text;--> statement-breakpoint
ALTER TABLE "person" ADD COLUMN "emergency_contact_relationship" text;--> statement-breakpoint
ALTER TABLE "traveller_enrolment" ADD CONSTRAINT "traveller_enrolment_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "traveller_enrolment" ADD CONSTRAINT "traveller_enrolment_invited_by_user_id_auth_user_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "traveller_enrolment" ADD CONSTRAINT "traveller_enrolment_decided_by_user_id_auth_user_id_fk" FOREIGN KEY ("decided_by_user_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "traveller_enrolment" ADD CONSTRAINT "traveller_enrolment_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "traveller_enrolment_open_phone_uniq" ON "traveller_enrolment" USING btree ("company_id","invited_phone") WHERE "traveller_enrolment"."state" in ('invited', 'submitted') and "traveller_enrolment"."invited_phone" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "traveller_enrolment_open_email_uniq" ON "traveller_enrolment" USING btree ("company_id","invited_email") WHERE "traveller_enrolment"."state" in ('invited', 'submitted') and "traveller_enrolment"."invited_email" is not null;--> statement-breakpoint
ALTER TABLE "message_log" ADD CONSTRAINT "message_log_outbound_has_recipient" CHECK ("message_log"."direction" = 'inbound' or "message_log"."person_id" is not null or "message_log"."to_phone" is not null);--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_emergency_contact_complete" CHECK (("person"."emergency_contact_name" is null) = ("person"."emergency_contact_phone" is null) and ("person"."emergency_contact_name" is null) = ("person"."emergency_contact_relationship" is null));