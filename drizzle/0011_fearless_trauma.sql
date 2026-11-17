CREATE TYPE "public"."fallback_ladder" AS ENUM('monitor', 'approver');--> statement-breakpoint
ALTER TYPE "public"."person_role" ADD VALUE 'approver';--> statement-breakpoint
ALTER TABLE "fallback" DROP CONSTRAINT "fallback_company_position_uniq";--> statement-breakpoint
ALTER TABLE "fallback" DROP CONSTRAINT "fallback_company_person_uniq";--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "monitor_person_id" uuid;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "approver_person_id" uuid;--> statement-breakpoint
ALTER TABLE "fallback" ADD COLUMN "ladder" "fallback_ladder" DEFAULT 'monitor' NOT NULL;--> statement-breakpoint
ALTER TABLE "person" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_monitor_person_id_person_id_fk" FOREIGN KEY ("monitor_person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_approver_person_id_person_id_fk" FOREIGN KEY ("approver_person_id") REFERENCES "public"."person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fallback" ADD CONSTRAINT "fallback_company_ladder_position_uniq" UNIQUE("company_id","ladder","position");--> statement-breakpoint
ALTER TABLE "fallback" ADD CONSTRAINT "fallback_company_ladder_person_uniq" UNIQUE("company_id","ladder","person_id");--> statement-breakpoint
UPDATE "company" c SET "monitor_person_id" = m.id
FROM (
  SELECT p.company_id, min(p.id::text)::uuid AS id, count(*) AS n
  FROM "person" p
  WHERE p.role = 'monitor'
    AND NOT EXISTS (SELECT 1 FROM "fallback" f WHERE f.person_id = p.id)
  GROUP BY p.company_id
) m
WHERE m.company_id = c.id AND m.n = 1;
