CREATE TABLE "recovery_rotation_aborts" (
	"account" text NOT NULL,
	"seq" bigint NOT NULL,
	"hash" "bytea" NOT NULL,
	"aborted_at" bigint NOT NULL,
	CONSTRAINT "recovery_rotation_aborts_account_seq_hash_pk" PRIMARY KEY("account","seq","hash"),
	CONSTRAINT "recovery_rotation_aborts_seq" CHECK ("recovery_rotation_aborts"."seq" > 1),
	CONSTRAINT "recovery_rotation_aborts_hash_len" CHECK (octet_length("recovery_rotation_aborts"."hash") = 32)
);
