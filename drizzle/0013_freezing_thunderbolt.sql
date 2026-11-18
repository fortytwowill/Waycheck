ALTER TABLE "company_credential" ALTER COLUMN "twilio_account_sid" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "company_credential" ALTER COLUMN "twilio_auth_token_encrypted" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "company_credential" ALTER COLUMN "twilio_from_number" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "company_credential" ADD COLUMN "google_maps_key_encrypted" text;--> statement-breakpoint
ALTER TABLE "company_credential" ADD COLUMN "road_alberta_key_encrypted" text;--> statement-breakpoint
ALTER TABLE "company_credential" ADD COLUMN "road_saskatchewan_key_encrypted" text;--> statement-breakpoint
ALTER TABLE "company_credential" ADD COLUMN "road_manitoba_key_encrypted" text;--> statement-breakpoint
ALTER TABLE "company_credential" ADD COLUMN "road_bc_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "company_credential" ADD COLUMN "resend_api_key_encrypted" text;--> statement-breakpoint
ALTER TABLE "company_credential" ADD COLUMN "resend_from" text;