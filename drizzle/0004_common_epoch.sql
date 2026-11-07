CREATE TABLE "fallback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fallback_company_position_uniq" UNIQUE("company_id","position"),
	CONSTRAINT "fallback_company_person_uniq" UNIQUE("company_id","person_id"),
	CONSTRAINT "fallback_position_positive" CHECK ("fallback"."position" > 0)
);
--> statement-breakpoint
ALTER TABLE "fallback" ADD CONSTRAINT "fallback_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fallback" ADD CONSTRAINT "fallback_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;