CREATE TABLE "meta_blob_credits" (
	"account" text NOT NULL,
	"blob" text NOT NULL,
	CONSTRAINT "meta_blob_credits_account_blob_pk" PRIMARY KEY("account","blob")
);
--> statement-breakpoint
CREATE TABLE "meta_blob_holds" (
	"account" text NOT NULL,
	"blob" text NOT NULL,
	CONSTRAINT "meta_blob_holds_account_blob_pk" PRIMARY KEY("account","blob")
);
--> statement-breakpoint
CREATE TABLE "meta_blob_reservations" (
	"account" text PRIMARY KEY NOT NULL,
	"frame" text NOT NULL,
	"expires" bigint NOT NULL,
	"charge" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meta_checkpoint_pins" (
	"account" text NOT NULL,
	"thread" text NOT NULL,
	"blob" text NOT NULL,
	CONSTRAINT "meta_checkpoint_pins_account_blob_thread_pk" PRIMARY KEY("account","blob","thread")
);
--> statement-breakpoint
CREATE TABLE "meta_checkpoints" (
	"account" text NOT NULL,
	"thread" text NOT NULL,
	"seq" bigint NOT NULL,
	"hash" text NOT NULL,
	"bytes" bigint NOT NULL,
	"frame" text NOT NULL,
	CONSTRAINT "meta_checkpoints_account_thread_pk" PRIMARY KEY("account","thread")
);
--> statement-breakpoint
CREATE TABLE "meta_usage" (
	"account" text NOT NULL,
	"thread" text NOT NULL,
	"rows" bigint NOT NULL,
	"bytes" bigint NOT NULL,
	CONSTRAINT "meta_usage_account_thread_pk" PRIMARY KEY("account","thread")
);
--> statement-breakpoint
ALTER TABLE "relay_blobs" ADD COLUMN "checkpoint_only" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_blobs" ADD COLUMN "checkpoint_stage" text;--> statement-breakpoint
ALTER TABLE "relay_blobs" ADD COLUMN "quota_released" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
INSERT INTO meta_usage (account, thread, rows, bytes)
SELECT s.account, s.thread, count(*), sum(octet_length(m.envelope))
FROM meta_stream s JOIN meta m ON m.n = s.row_id GROUP BY s.account, s.thread;
--> statement-breakpoint
INSERT INTO meta_usage (account, thread, rows, bytes)
SELECT s.account, '', count(*), sum(octet_length(m.envelope))
FROM meta_stream s JOIN meta m ON m.n = s.row_id GROUP BY s.account;
