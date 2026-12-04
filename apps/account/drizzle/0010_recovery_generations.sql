ALTER TABLE "grants" DROP CONSTRAINT "grants_scope_key_recipient_author_unique";--> statement-breakpoint
ALTER TABLE "devlist" ADD COLUMN "recovery_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "recovery_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "devlist_recovery_generation" ON "devlist" USING btree ("account","recovery_generation") WHERE "devlist"."recovery_generation" > 0;--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_recovery_slot" UNIQUE("scope","key","recipient","author","recovery_generation");--> statement-breakpoint
ALTER TABLE "devlist" ADD CONSTRAINT "devlist_recovery_generation_range" CHECK ("devlist"."recovery_generation" BETWEEN 0 AND 64);--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_recovery_generation_range" CHECK ("grants"."recovery_generation" BETWEEN 0 AND 64);--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_recovery_generation_recipient" CHECK ("grants"."recovery_generation" = 0 OR "grants"."recipient" = "grants"."account");