# Pharma Logbook

An electronic logbook for equipment, instruments and areas in pharmaceutical plants (tablets,
capsules, injectables), built to the minimum rules of US FDA (21 CFR 211, Part 11), EU GMP
(Vol 4, Annex 11, Annex 1) and India's Revised Schedule M.

- What it does: `docs/02-functional-requirements.md`
- Compliance rules (LB-xx / CP-xx) and their clauses: `docs/03-compliance-register.md`
- Architecture and slice plan: `docs/05-architecture-and-slices.md`
- Owner decisions: `docs/decisions.md` · Current state: `docs/handover.md`

## Develop
Needs Node 22 and PostgreSQL 16.

```sh
npm install
export DATABASE_URL=postgres://logbook_owner:dev@localhost:5432/logbook_dev DB_APP_ROLE=logbook_app
# Medhanta core (D-29): people, passwords and Logbook permissions (D-30), and master data (items, products), are managed there
export MASTER_DATA_DATABASE_URL=postgres://logbook_app:...@<core db>:5432/master_data   # read through its report views
export OIDC_ISSUER=https://<core domain>/oidc OIDC_CLIENT_SECRET=... OIDC_REDIRECT_URI=http://localhost:3000/cb
npm run migrate
npm run dev        # API on :3000
npm run dev:web    # UI on :5173 (proxies /api)
npm run ci         # typecheck, tests, build — run before pushing
npm run test:e2e   # browser tests of the main flows (Playwright; once: npx playwright install chromium)
```

Demo data (D-28): the shared investigation scenario of the Deviations system (FBD-01, PRESS-01, HT-01, rooms GRAN-1 and COMP-1, product RAB-GR-20, batches RAB26002/RAB26004),
created through the API on a separate, migrated database whose name contains `demo` or `test`; it refuses a database with approved
settings, with users other than one initial admin, or (unless `--force`) with entries:
`DEMO_DATABASE_URL=postgres://logbook_owner:dev@localhost:5432/logbook_demo npm run demo:seed` (prints the demo users and password;
`DEMO_PASSWORD` overrides it). Never run it against a production database.

Tests use `TEST_DATABASE_URL` (default `postgres://logbook_owner:dev@localhost:5432/logbook_test`);
each test file gets its own schema.

## Run (single site)
```sh
DB_PASSWORD=... docker compose -f ops/docker-compose.yml up -d --build
```
First time only, create the admin account (prints a temporary password):
`docker compose -f ops/docker-compose.yml exec app node dist/db/create-admin.js admin "Site Admin"`

**Database roles.** Migrations run as the database owner (`MIGRATION_DATABASE_URL`). The app runs as the
restricted role `logbook_app`, which cannot update or delete entries, signatures or the audit trail (LB-18).
Either give it its own login (`ALTER ROLE logbook_app LOGIN PASSWORD '...'`) and point `DATABASE_URL` at it,
or, on a single box, let the owner login switch to it with `DB_APP_ROLE=logbook_app` (compose default).

**Report views on the Medhanta platform (D-29).** Names and locations are master data now; `report.equipment_v1` keeps
showing the name and location each item had when it was moved or first seen by the Logbook. Read current names from
master_data's own views.
Every equipment-keyed view (`equipment_v1`, `entry_v1`, `calibration_v1`, `overdue_v1`, `equipment_status_v1`,
`reliability_v1`, `work_order_v1`) ends with `equipment_master_id`, the master-data item id of the item (D-98), so readers
join on the id instead of the code; null for an item without a master id (a Logbook not yet moved to the platform).
`entry_v1` also gives each entry's coded `subtype`, `result`, `check_point`, the area-cleaning agent / sporicidal / lot, and who
performed, verified and released it (names, core employee ids, times); `work_order_v1` gives its breakdown entry, who closed it
and the QA return to use (D-99).
`report.maintenance_recommendation_v1` (D-101) publishes LEAD's predictive-maintenance recommendations with the Historian's
column names (plus `equipment_code`, `source` sensor / history, `rule`, `confidence`, `work_order_number`, `superseded_by`).
**Predictive maintenance (D-101).** `ML_URL` (the Historian's ML worker image) and `EDGE_SHARE` (folder shared with the
Historian's collector image) switch on LEAD's own machine data when no Historian is linked; the platform runs both as
`logbook-ml` and `logbook-edge`. `MD_COLLECTOR_NAME` (default plant-edge), `MACHINE_DATA_DEMO=1` (the collector's simulated
machines). Recommendations need the approved site setting "Predictive maintenance"; they are advice only. Shown on each machine's page (Predictive maintenance tab; D-104); set-up on the Machine data page.
**Predictive calibration (D-102).** Calibration entries take the as-found and as-left error; the tolerance and its unit
come from the item's details. Per instrument: drift, predicted out-of-tolerance date, an interval proposal QA approves
with an e-signature (the interval itself stays in master data), and the batches to check after an as-found out of
tolerance. With machine data (the Historian's published `tag_v1`, `tag_hourly_v1`, `excursion_v1`, `batch_v1`, or LEAD's
own collector): calibration watches on a redundant sensor pair, a transmitter's status tag, and a slow shift.
**Breakdown snapshot (D-103).** A new breakdown entry keeps the readings of its machine's tags of the 30 minutes before it
occurred and the alarms in that window (frozen copy with sha256; `GET /api/entries/:id/snapshot`), also given to the
breakdown suggestion.
**Open exceptions and abnormalities (D-105).** Home's third part reads the linked TrueBatch products' `reading_v1`,
`deviation_note_v1`, `line_check_v1`, `inspection_v1`, `filter_integrity_v1`, `steriliser_cycle_v1` and the Historian's `excursion_v1`,
`cpv_parameter_v1`, `finding_v1` (`GET /api/dashboard/exceptions`; read only; the same event once, with both sources). Each row is explained in plain words
(D-107); a batch opens a drawer (`GET /api/dashboard/batches/:number`: its problems, deviations and Logbook entries).
**ERP maintenance orders (D-108).** With the ERP Connector linked (`ERP_DATABASE_URL`), a machine's Work orders tab lists
its open orders from the ERP Connector's `report.erp_pm_order_v1` (system `erp` only; matched on master data's `erp_code` on
`equipment_v1`) and raises the work order from one with everything pulled (`GET /api/workorders/erp`,
`POST /api/workorders/erp/:order`; source_ref `erp:<order>`, once per order). `work_order_v1` ends with `erp_order`, which the
Connector confirms in the ERP when the work order is done. Without the link nothing is shown.
`report.reliability_v1` (D-77) publishes MTBF and MTTR per item per calendar month (plant time, last 24 months), the same
numbers as the breakdown register: MTBF = in-service hours (minus downtime) / breakdowns, MTTR = downtime hours / breakdowns; a breakdown whose repair is not finished counts once its repair ends (D-95).
`report.equipment_status_v1` (D-45) publishes each item's status as the Logbook works it out (for TrueBatch Tablets), refreshed
every minute and after each entry; `checked_at` says when. Sterile items (D-50, D-51, for TrueBatch Injectables): a steriliser is fit only
with a verified passed steriliser test today, an isolator or RABS only with a verified passed VHP decontamination and every
glove port tested within the days its qualification set in master data (platform D-38); the view's last columns are
`last_decontamination`, `sterile_valid_until`, `last_glove_test`. Batches come from TrueBatch
(`TRUEBATCH_DATABASE_URL`) and the other TrueBatch products, through their platform links (Batchwright is retired, D-68). With TrueBatch linked, its machine and room uses
(`equipment_use_v1`, read live) count in the status as Logbook uses do (D-46): in use until the batch is done with the item in TrueBatch (its last
stage using it closes, or the batch is approved or terminated; D-49), dirty after.
TrueBatch Tablets Packing's uses (its `equipment_use_v1`, `TRUEBATCH_PACKING_DATABASE_URL`) count the same way, merged with
TrueBatch's (D-47), TrueBatch Injectables' with its batches (D-52) and TrueBatch Injectables Packing's (D-54); so do TrueBatch Capsules,
Oral Liquids and API (as Injectables) and Capsules Packing and Oral Liquids Packing (as Packing), D-75. The TrueBatch products are one list,
`server/truebatch-providers.ts`: each is read while its link sets `<PROVIDER>_DATABASE_URL`. Medhanta LIMS' lab instrument uses
(its `instrument_use_v1`, `LIMS_DATABASE_URL`; the batch is the analysis number) count the same way, without a batch filter (D-76). Each link off is named in its own warning. Steps are named by the view's `step_name` ("Stage › Step")
when it has one, else by the step key (D-48). A use ends with *Why the use ends* (D-49), required when its batch is from linked batch
records. Days and times are shown as "30 Jan 2027, 3:05 pm IST" in plant time, never ISO (D-49).
Sterilisation cycles run for a TrueBatch Injectables batch are recorded in its batch record (its `steriliser_cycle_v1`, read through
the same `TRUEBATCH_INJECTABLES_DATABASE_URL`): the history card shows them read only, and the Logbook's cycle form is then only
for cycles not made for a batch (a batch named in it is refused). Without that link every cycle is recorded in the Logbook (D-78).

**Read-only role for the Deviations system (D-28).** Migration 0013 creates the role `logbook_report` without a login. (On the Medhanta platform, D-29, it is not created: other products read the views through platform links.)
It can read the four views in the schema `report` (`equipment_v1`, `entry_v1`, `calibration_v1`, `logbook_sop_v1`) and
nothing else. Only if the site's Deviations & CAPA system is to read the logbook, give it a login, as the database owner:
```sql
ALTER ROLE logbook_report LOGIN PASSWORD '...' CONNECTION LIMIT 4;   -- a long random password, kept by the Deviations system
-- to withdraw access later: ALTER ROLE logbook_report NOLOGIN;
```
What the compose setup does: the `db` container (image `postgres:16`) publishes no port, so only containers on the
compose network can reach it; SSL is off; and the image's `pg_hba.conf` ends with `host all all all scram-sha-256`, which
admits any role with a password from any address that can reach it. To let the Deviations server in, and only it:
1. Make the database reachable: publish the port on an internal interface only (e.g. `ports: ["10.0.0.5:5432:5432"]`
   under `db`), or run the Deviations system on the same Docker network.
2. If the connection crosses a network you do not fully trust, switch SSL on: put a server certificate and key in the data
   volume (owned by the postgres user, key mode 0600) and add `command: ["postgres", "-c", "ssl=on", "-c",
   "ssl_cert_file=/var/lib/postgresql/data/server.crt", "-c", "ssl_key_file=/var/lib/postgresql/data/server.key"]` under `db`.
3. In `pg_hba.conf` (in the data volume, `/var/lib/postgresql/data/pg_hba.conf`), **above** the final catch-all line, add
   ```
   hostssl logbook logbook_report <deviations-server-ip>/32 scram-sha-256   # with SSL on (step 2)
   # host  logbook logbook_report <deviations-server-ip>/32 scram-sha-256   # instead, without SSL, trusted private network only
   host    all     logbook_report all                         reject
   ```
   The first matching line wins: without the `reject` line the catch-all would still let the role in from anywhere.
   A `hostssl` line never matches while SSL is off. With Docker port publishing the address PostgreSQL sees may be the
   Docker gateway rather than the Deviations server; check `select client_addr from pg_stat_activity` after a first connection.
4. Reload: `docker compose -f ops/docker-compose.yml exec db psql -U logbook_owner -d logbook -c "select pg_reload_conf()"`.

The migration also takes the right to create temporary objects in the database from PUBLIC (and gives it to `logbook_app`),
so the report role cannot define functions of its own. That right belongs to the database, not to a backup: after
restoring a backup into a new database, run, as the owner,
`REVOKE TEMPORARY ON DATABASE <name> FROM PUBLIC; GRANT TEMPORARY ON DATABASE <name> TO logbook_app;`.
List the role in the periodic access review (CP-03). Nothing changes for logbook users.

## Operating the system

**First setup**
1. Start the stack (see *Run*) and create the first admin. It gets a temporary password, valid for 24 hours, which must be changed at first login.
2. As Admin:
   - set the site name and code (Master data → Site);
   - add equipment, instruments and rooms (flags: sterile, classified room, needs calibration, clean-hold hours) and products;
   - create user accounts with their roles. Hand each temporary password directly to its user (D-15).
3. As Admin, draft the settings for each logbook type the site uses. As QA, approve each version with an e-signature (Logbook settings). A type cannot be used until its settings are approved and in force.
4. Clean and verify each item once before its first use: new equipment counts as dirty (D-18). Sterilisers need a verified passed leak or air-removal test before steam cycles (D-22).

**Voice notes (D-26, optional).** Voice notes send the speaker's audio to Sarvam AI for transcription and translation.
Before switching them on, the site must assess the supplier and have a service agreement (Annex 11 section 3, CP-06), and
must have the consent of the staff who record (CP-10). Then:
1. Put the key in `ops/.env` as `SARVAM_API_KEY=...` (never in the repository; the browser never receives it) and restart the app.
   Optional: `SARVAM_MODEL` (default `saaras:v3`), `SARVAM_TIMEOUT_MS` (default 30000).
2. As Admin, draft the *Voice notes (site setting)* with the allowed languages; as QA, approve it.
The microphone works only over HTTPS (or on localhost). Clips are up to 30 seconds; each user may send 20 an hour.
The audio and both texts are stored in the database, so they are in every backup. Without a key, or when the service is
down, entries are typed as before.

**Backups (LB-23).** Run `ops/backup.sh` daily, e.g. from cron on the host:
`15 1 * * * DATABASE_URL=postgres://logbook_owner:...@localhost/logbook BACKUP_DIR=/srv/backups /opt/logbook/ops/backup.sh`.
Backups are kept for 365 days (`KEEP_DAYS`). Copy them to storage outside the server.

**Restore check (CP-03).** Periodically, e.g. monthly, run
`ADMIN_URL=postgres://owner:...@localhost/postgres ops/restore-check.sh /srv/backups/<file>.dump` and file the output.
It restores into a scratch database, checks the schema and runs the integrity check. CI runs the same check on every change.

**Integrity check (LB-23).** The server runs it once a day and writes the result to the audit trail (`integrity.passed` or
`integrity.failed`). QA or Admin can also run it on demand (`POST /api/integrity/run`), or run `npm run integrity` from the command line.
Investigate any failure as a data-integrity incident (CP-07).

**Traceability (CP-01).** `npm run traceability` regenerates `docs/traceability.md`, the rule-to-test list. CI fails if a
rule in force has no test. Together with the CI test report it supports the site's validation.

**Moving a standalone Logbook onto the Medhanta platform (D-29, B1-5).** `db/move-to-platform.ts` copies the records
into the platform's freshly migrated `logbook` database and creates the people (same logins and passwords) and
permissions in core and the items and products in master data, then checks every table's count and checksum, the
mappings and the integrity check (PL-13). Always run it with `--dry-run` first:

```sh
SOURCE_DATABASE_URL=postgres://<owner>@<old db>/logbook PLATFORM_DATABASE_URL=postgres://<superuser>@<platform db>:5432 \
  node dist/db/move-to-platform.js --by <core login> --verified-by "<who verified identities>" \
  --verified-how "<how, e.g. ID card at hiring, SOP-HR-003>" --report move.csv --dry-run
```

The report lists each user, item and product with its new id, logins renamed for core (a `u` before a login that does not start with a letter), refused logins and locations that match no room. A platform
demo: seed a demo database (`npm run demo:seed`), then move it with `--demo-password <password>`.

## Conventions
- One app: `server/` (Fastify), `web/` (React), `db/migrations/` (plain SQL), `test/`, `e2e/` (browser tests), `ops/`, `docs/`.
- A test that proves a register rule starts its name with the rule ID, e.g. `LB-17: correction keeps the original visible`.
- Paraphrase regulations; never paste more than a short phrase.
- Work on a branch, CI green, one review pass, then squash-merge.
