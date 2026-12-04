CREATE TABLE "thread_purge_charges" (
	"account" text NOT NULL,
	"thread" text NOT NULL,
	"reservation" text NOT NULL,
	"checkpoint_frame" text,
	"bytes" bigint NOT NULL,
	CONSTRAINT "thread_purge_charges_account_thread_reservation_pk" PRIMARY KEY("account","thread","reservation"),
	CONSTRAINT "thread_purge_charge_nonnegative" CHECK ("thread_purge_charges"."bytes" >= 0)
);
