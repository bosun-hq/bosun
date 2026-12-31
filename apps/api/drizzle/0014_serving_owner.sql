CREATE TABLE "relay_serving" (
	"singleton" boolean PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relay_serving_singleton" CHECK ("relay_serving"."singleton")
);
--> statement-breakpoint
CREATE FUNCTION bosun_assert_serving(claimed text) RETURNS boolean LANGUAGE plpgsql VOLATILE SET lock_timeout = '3s' AS $$
  DECLARE serving text;
  BEGIN
    BEGIN
      PERFORM pg_advisory_xact_lock_shared(1819504042, 2);
    EXCEPTION WHEN lock_not_available THEN
      RAISE EXCEPTION 'Another process has this database for itself' USING ERRCODE = 'BS002';
    END;
    -- A new snapshot, so that this sees a takeover that the lock waited for.
    SELECT owner INTO serving FROM relay_serving WHERE singleton;
    IF serving IS DISTINCT FROM claimed THEN
      RAISE EXCEPTION 'Another API serves this database' USING ERRCODE = 'BS001';
    END IF;
    RETURN true;
  END;
  $$
