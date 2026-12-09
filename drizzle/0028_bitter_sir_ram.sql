CREATE TABLE "messaging_health" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"ok" boolean NOT NULL,
	"detail" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"failing_since" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_health_failing_since" CHECK (("messaging_health"."ok") = ("messaging_health"."failing_since" is null))
);
--> statement-breakpoint
ALTER TABLE "messaging_health" ADD CONSTRAINT "messaging_health_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE cascade ON UPDATE no action;