CREATE TABLE "company_credential" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"twilio_account_sid" text NOT NULL,
	"twilio_auth_token_encrypted" text NOT NULL,
	"twilio_from_number" text NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "company_credential" ADD CONSTRAINT "company_credential_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE cascade ON UPDATE no action;