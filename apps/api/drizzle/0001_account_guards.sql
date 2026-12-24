CREATE FUNCTION bosun_user_registration() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE registration_mode text;
  BEGIN
    PERFORM pg_advisory_xact_lock(11635456, 1);
    SELECT registration INTO registration_mode FROM relay_auth_policy WHERE singleton = 1;
    IF registration_mode IS NULL THEN
      RAISE EXCEPTION 'Registration unavailable';
    END IF;
    IF EXISTS (SELECT 1 FROM relay_admin) THEN
      IF registration_mode = 'closed' OR (registration_mode = 'invite' AND (
        NOT NEW."emailVerified" OR NOT EXISTS (SELECT 1 FROM relay_invites WHERE email = lower(NEW.email))
      )) THEN
        RAISE EXCEPTION 'Registration unavailable';
      END IF;
    ELSIF NOT NEW."emailVerified" THEN
      RAISE EXCEPTION 'Registration unavailable';
    END IF;
    RETURN NEW;
  END;
  $$
--> statement-breakpoint
CREATE TRIGGER relay_user_registration BEFORE INSERT ON "user"
    FOR EACH ROW EXECUTE FUNCTION bosun_user_registration()
--> statement-breakpoint
CREATE FUNCTION bosun_first_admin() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    INSERT INTO relay_admin VALUES (1, NEW.id) ON CONFLICT DO NOTHING;
    RETURN NEW;
  END;
  $$
--> statement-breakpoint
CREATE TRIGGER relay_first_admin AFTER INSERT ON "user"
    FOR EACH ROW EXECUTE FUNCTION bosun_first_admin()
--> statement-breakpoint
CREATE FUNCTION bosun_disabled_session() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    PERFORM pg_advisory_xact_lock(11635456, 2);
    IF EXISTS (SELECT 1 FROM relay_accounts WHERE "userId" = NEW."userId" AND disabled = 1) THEN
      RAISE EXCEPTION 'Account disabled';
    END IF;
    RETURN NEW;
  END;
  $$
--> statement-breakpoint
CREATE TRIGGER relay_disabled_session BEFORE INSERT ON "session"
    FOR EACH ROW EXECUTE FUNCTION bosun_disabled_session()
