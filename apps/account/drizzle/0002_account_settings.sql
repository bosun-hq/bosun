CREATE TABLE "account_settings" (
	"account" text NOT NULL,
	"key" text NOT NULL,
	"slot" text NOT NULL,
	"author" text NOT NULL,
	"rev" bigint NOT NULL,
	"cursor" bigint NOT NULL,
	"envelope" text NOT NULL,
	CONSTRAINT "account_settings_account_key_slot_author_pk" PRIMARY KEY("account","key","slot","author"),
	CONSTRAINT "account_settings_account_cursor_unique" UNIQUE("account","cursor")
);
--> statement-breakpoint
CREATE TABLE "account_settings_heads" (
	"account" text PRIMARY KEY NOT NULL,
	"cursor" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "account_settings_by_slot" ON "account_settings" USING btree ("account","slot","author");