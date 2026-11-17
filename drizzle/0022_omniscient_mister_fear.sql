ALTER TABLE "traveller_enrolment" RENAME TO "enrolment";--> statement-breakpoint
ALTER TABLE "enrolment" ADD COLUMN "role" "person_role" DEFAULT 'traveller' NOT NULL;--> statement-breakpoint
ALTER TABLE "enrolment" ADD COLUMN "duties_accepted_at" timestamp with time zone;--> statement-breakpoint
DROP INDEX "traveller_enrolment_open_phone_uniq";--> statement-breakpoint
DROP INDEX "traveller_enrolment_open_email_uniq";--> statement-breakpoint
ALTER TABLE "enrolment" DROP CONSTRAINT "traveller_enrolment_company_id_company_id_fk";--> statement-breakpoint
ALTER TABLE "enrolment" DROP CONSTRAINT "traveller_enrolment_invited_by_user_id_auth_user_id_fk";--> statement-breakpoint
ALTER TABLE "enrolment" DROP CONSTRAINT "traveller_enrolment_decided_by_user_id_auth_user_id_fk";--> statement-breakpoint
ALTER TABLE "enrolment" DROP CONSTRAINT "traveller_enrolment_person_id_person_id_fk";--> statement-breakpoint
ALTER TABLE "enrolment" DROP CONSTRAINT "traveller_enrolment_token_uniq";--> statement-breakpoint
ALTER TABLE "enrolment" DROP CONSTRAINT "traveller_enrolment_has_contact";--> statement-breakpoint
ALTER TABLE "enrolment" DROP CONSTRAINT "traveller_enrolment_submitted_complete";--> statement-breakpoint
ALTER TABLE "enrolment" DROP CONSTRAINT "traveller_enrolment_approved_has_person";--> statement-breakpoint
ALTER TABLE "enrolment" ADD CONSTRAINT "enrolment_token_uniq" UNIQUE("token_hash");--> statement-breakpoint
ALTER TABLE "enrolment" ADD CONSTRAINT "enrolment_has_contact" CHECK ("enrolment"."invited_phone" is not null or "enrolment"."invited_email" is not null);--> statement-breakpoint
ALTER TABLE "enrolment" ADD CONSTRAINT "enrolment_submitted_complete" CHECK ("enrolment"."state" not in ('submitted', 'approved', 'rejected') or ("enrolment"."name" is not null and "enrolment"."phone" is not null and "enrolment"."email" is not null and "enrolment"."consented_at" is not null and "enrolment"."submitted_at" is not null and ("enrolment"."role" <> 'traveller' or ("enrolment"."emergency_contact_name" is not null and "enrolment"."emergency_contact_phone" is not null and "enrolment"."emergency_contact_relationship" is not null)) and ("enrolment"."role" = 'traveller' or "enrolment"."duties_accepted_at" is not null)));--> statement-breakpoint
ALTER TABLE "enrolment" ADD CONSTRAINT "enrolment_approved_has_person" CHECK (("enrolment"."state" = 'approved') = ("enrolment"."person_id" is not null));--> statement-breakpoint
ALTER TABLE "enrolment" ADD CONSTRAINT "enrolment_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrolment" ADD CONSTRAINT "enrolment_invited_by_user_id_auth_user_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrolment" ADD CONSTRAINT "enrolment_decided_by_user_id_auth_user_id_fk" FOREIGN KEY ("decided_by_user_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrolment" ADD CONSTRAINT "enrolment_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "enrolment_open_phone_uniq" ON "enrolment" USING btree ("company_id","invited_phone") WHERE "enrolment"."state" in ('invited', 'submitted') and "enrolment"."invited_phone" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "enrolment_open_email_uniq" ON "enrolment" USING btree ("company_id","invited_email") WHERE "enrolment"."state" in ('invited', 'submitted') and "enrolment"."invited_email" is not null;
