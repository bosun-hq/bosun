CREATE TABLE "thread_purge_objects" (
	"account" text NOT NULL,
	"thread" text NOT NULL,
	"blob" text NOT NULL,
	"object_key" text NOT NULL,
	"retry_at" bigint NOT NULL,
	CONSTRAINT "thread_purge_objects_account_thread_object_key_pk" PRIMARY KEY("account","thread","object_key")
);
--> statement-breakpoint
ALTER TABLE "relay_blobs" ADD COLUMN "thread" text;--> statement-breakpoint
ALTER TABLE "relay_blobs" ADD COLUMN "purge_thread" text;--> statement-breakpoint
ALTER TABLE "relay_blobs" ADD COLUMN "checkpoint_owner" text;--> statement-breakpoint
ALTER TABLE "thread_deletion_journal" ADD COLUMN "purge_phase" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "relay_blobs_thread" ON "relay_blobs" USING btree ("account","thread") WHERE "relay_blobs"."thread" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "relay_blobs_purge" ON "relay_blobs" USING btree ("account","purge_thread") WHERE "relay_blobs"."purge_thread" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "thread_deletion_pending" ON "thread_deletion_journal" USING btree ("account","position") WHERE "thread_deletion_journal"."state" = 'pending';--> statement-breakpoint
ALTER TABLE "thread_deletion_journal" ADD CONSTRAINT "thread_deletion_purge_phase" CHECK ("thread_deletion_journal"."purge_phase" BETWEEN 0 AND 2);