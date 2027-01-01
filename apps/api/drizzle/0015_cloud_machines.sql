CREATE TABLE "cloud_machines" (
	"id" text PRIMARY KEY NOT NULL,
	"account" text NOT NULL,
	"agent" text NOT NULL,
	"connection" text NOT NULL,
	"sandbox" text,
	"phase" text NOT NULL,
	"error" text,
	"device" text,
	"asleep" boolean DEFAULT false NOT NULL,
	"ticket" text,
	"ticket_expires" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cloud_machines_account_agent" ON "cloud_machines" USING btree ("account","agent");--> statement-breakpoint
CREATE INDEX "cloud_machines_connection" ON "cloud_machines" USING btree ("connection");