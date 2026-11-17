CREATE TABLE "platform_setting" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"watchdog_interval_sec" integer NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "platform_setting_single_row" CHECK ("platform_setting"."id" = 1),
	CONSTRAINT "platform_setting_watchdog_interval_range" CHECK ("platform_setting"."watchdog_interval_sec" between 15 and 300)
);
