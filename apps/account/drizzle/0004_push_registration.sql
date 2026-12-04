CREATE TABLE IF NOT EXISTS "push_registrations" (
	"account" text NOT NULL,
	"device" text NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "push_registrations_account_device_pk" PRIMARY KEY("account","device")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "push_token_owners" (
	"token" text PRIMARY KEY NOT NULL,
	"account" text NOT NULL,
	"device" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "push_wake_dedupe" (
	"account" text NOT NULL,
	"writer" text NOT NULL,
	"kind" text NOT NULL,
	"id" text NOT NULL,
	"at" bigint NOT NULL,
	CONSTRAINT "push_wake_dedupe_account_writer_kind_id_pk" PRIMARY KEY("account","writer","kind","id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "push_token_device" ON "push_token_owners" USING btree ("account","device");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "push_wake_expiry" ON "push_wake_dedupe" USING btree ("at");
