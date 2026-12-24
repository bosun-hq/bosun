CREATE TABLE "thread_deletion_journal" (
	"account" text NOT NULL,
	"position" bigint NOT NULL,
	"thread" text NOT NULL,
	"digest" text NOT NULL,
	"marker" text NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "thread_deletion_journal_account_position_pk" PRIMARY KEY("account","position"),
	CONSTRAINT "thread_deletion_journal_account_thread_unique" UNIQUE("account","thread"),
	CONSTRAINT "thread_deletion_position" CHECK ("thread_deletion_journal"."position" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "thread_deletion_marker_bytes" CHECK (octet_length("thread_deletion_journal"."marker") <= 1024),
	CONSTRAINT "thread_deletion_state" CHECK ("thread_deletion_journal"."state" IN ('pending', 'purged'))
);
