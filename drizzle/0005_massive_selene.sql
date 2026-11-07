CREATE TABLE "tz_baseline" (
	"zone" text PRIMARY KEY NOT NULL,
	"probe_offset_min" integer NOT NULL,
	"tzdata" text NOT NULL,
	"recorded_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
