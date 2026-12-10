UPDATE "company" c SET "sms_number" = cc."twilio_from_number"
FROM "company_credential" cc
WHERE cc."company_id" = c."id" AND cc."twilio_from_number" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "company" o WHERE o."sms_number" = cc."twilio_from_number");
--> statement-breakpoint
ALTER TABLE "company_credential" DROP COLUMN "twilio_from_number";