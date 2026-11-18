-- The Monitor and the Approver stop being pointers on "company" and become
-- position 1 of their ladder in "fallback". Move every existing Fallback down one
-- place (through a high band, so the unique position index never rejects a
-- shift), then put the pointed-at person on top. Runs before the columns drop.
UPDATE "fallback" SET "position" = "position" + 1000000
WHERE ("ladder" = 'monitor' AND "company_id" IN (SELECT "id" FROM "company" WHERE "monitor_person_id" IS NOT NULL))
   OR ("ladder" = 'approver' AND "company_id" IN (SELECT "id" FROM "company" WHERE "approver_person_id" IS NOT NULL));--> statement-breakpoint
UPDATE "fallback" SET "position" = "position" - 1000000 + 1 WHERE "position" > 1000000;--> statement-breakpoint
INSERT INTO "fallback" ("company_id", "person_id", "position", "ladder")
  SELECT "id", "monitor_person_id", 1, 'monitor' FROM "company" WHERE "monitor_person_id" IS NOT NULL
  ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "fallback" ("company_id", "person_id", "position", "ladder")
  SELECT "id", "approver_person_id", 1, 'approver' FROM "company" WHERE "approver_person_id" IS NOT NULL
  ON CONFLICT DO NOTHING;--> statement-breakpoint
ALTER TABLE "company" DROP CONSTRAINT "company_monitor_person_id_person_id_fk";
--> statement-breakpoint
ALTER TABLE "company" DROP CONSTRAINT "company_approver_person_id_person_id_fk";
--> statement-breakpoint
ALTER TABLE "company" DROP COLUMN "monitor_person_id";--> statement-breakpoint
ALTER TABLE "company" DROP COLUMN "approver_person_id";
