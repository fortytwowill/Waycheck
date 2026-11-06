CREATE TYPE "public"."message_channel" AS ENUM('sms', 'voice');--> statement-breakpoint
ALTER TABLE "message_log" ADD COLUMN "channel" "message_channel" DEFAULT 'sms' NOT NULL;