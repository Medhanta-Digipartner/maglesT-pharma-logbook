-- D-91 (owner, 2 Dec 2026): a QR code per item that opens its logbook when scanned. Each equipment row carries an
-- opaque, un-guessable token (not derivable from its id): the QR encodes the public URL <base>/e/<token>. The token is
-- looked up, never decoded; the page it opens always needs sign-in (/e/:token sends a signed-out scanner through the
-- normal login and back). qr_url is a convenience copy the app keeps current from the configured public base URL
-- (never a copy the database trusts); the token is the source of truth.

-- A URL-safe random token: 32 random bytes from two UUIDs, base64url with no padding (A-Za-z0-9_-). gen_random_uuid is
-- built in (0001), so no extension is needed. The unique constraint indexes the token; a new equipment row gets one
-- from the default, so every insert path (the app, the demo seed, the platform move) fills it with nothing to type.
alter table equipment
  add column qr_token text unique
    default rtrim(translate(encode(decode(replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '+/', '-_'), '='),
  add column qr_url text;

-- Backfill a token for every existing row (the default only fills rows inserted from now on), then require it.
update equipment set qr_token = rtrim(translate(encode(decode(replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '+/', '-_'), '=')
  where qr_token is null;
alter table equipment alter column qr_token set not null;

-- The app keeps qr_url current from the configured public base URL (as careByLocalId keeps needs_calibration); it may
-- write only this column. The token is never changed from the app.
grant update (qr_url) on equipment to logbook_app;
