CREATE TABLE "account_key_vaults" (
	"account" text NOT NULL,
	"slot" text NOT NULL,
	"generation" integer NOT NULL,
	"envelope" text NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "account_key_vaults_account_slot_pk" PRIMARY KEY("account","slot")
);
--> statement-breakpoint
CREATE INDEX "account_key_vaults_account" ON "account_key_vaults" USING btree ("account");