#!/usr/bin/env bash
# Replaces the public schema of a Rail402 database with a pg_dump custom-format dump (backup.sh's), in
# one transaction: anything but a complete restore rolls back and leaves the database as it was.
#
#   deploy/postgres/restore-dump.sh [--owner ROLE --app ROLE] <dump file>
#
#   --owner, --app  the roles of a split setup (roles.sql). The dump's objects are then created as the
#                   owner role, so the owner keeps owning the schema and every table, the owner's default
#                   privileges are set again on the new schema, and grants.sql gives the runtime role
#                   its privileges. Without them every object belongs to the connecting superuser, as
#                   in a one-role setup.
#   PG_EXEC         the command that runs pg_restore and psql next to the database, word-split, e.g.
#                   "docker compose exec -T postgres" (default: run them here)
#   PGUSER          a superuser (default postgres)        PGDATABASE  default rail402
#
# Tables a newer migration added are dropped with the schema, so a dump from before an upgrade leaves a
# database the newer release migrates again.
#
# The same transaction records the restore in settlement_rewinds, creating the table as its migration
# does when the dump is older than it: settlements recorded after the dump are gone, and an upto zero
# settled off-chain among them spent no nonce, so the facilitator holds on-chain upto settlement until
# every authorization from before the restore has expired.
#
# The access keys issued to signed-in accounts are kept as the replaced database has them, so a key
# revoked or replaced after the dump stays dead. When that database has none (a new server, migrated or not), every
# restored issued key expires instead, and its account signs in for a new one.
set -euo pipefail

owner="" app="" dump=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --owner) owner="$2"; shift 2 ;;
    --app) app="$2"; shift 2 ;;
    -*) printf 'error: unknown option %s\n' "$1" >&2; exit 2 ;;
    *) dump="$1"; shift ;;
  esac
done
[[ -n "$dump" && -r "$dump" ]] || { printf 'usage: restore-dump.sh [--owner ROLE --app ROLE] <dump file>\n' >&2; exit 2; }
[[ -z "$owner" && -z "$app" ]] || [[ "$owner" =~ ^[a-z_][a-z0-9_]{0,62}$ && "$app" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] ||
  { printf 'error: give both --owner and --app, as role names\n' >&2; exit 2; }
grants="$(dirname "$(readlink -f "$0")")/grants.sql"
[[ -z "$owner" || -f "$grants" ]] || { printf 'error: grants.sql is missing next to this script\n' >&2; exit 1; }
read -r -a pg_exec <<<"${PG_EXEC:-}"
run() { "${pg_exec[@]}" "$@"; }
run pg_restore --list <"$dump" >/dev/null || { printf 'error: %s is not a pg_dump custom-format dump\n' "$dump" >&2; exit 1; }

# pg_restore renders the dump as SQL; psql applies it in one transaction and stops at the first error.
# Only a complete rendering ends with COMMIT.
{
  printf 'SET client_min_messages = warning;\nBEGIN;\n'
  cat <<'SQL'
DO $$
DECLARE kept jsonb;
BEGIN
  IF to_regclass('public.issued_access_keys') IS NOT NULL THEN
    -- NULL without a row: an empty table says nothing about what was revoked.
    EXECUTE 'SELECT jsonb_agg(to_jsonb(k)) FROM public.issued_access_keys k' INTO kept;
  END IF;
  PERFORM set_config('rail402.issued_keys', coalesce(kept::text, ''), true);
END $$;
SQL
  printf 'DROP SCHEMA public CASCADE;\n'
  if [[ -n "$owner" ]]; then
    printf '\\set owner %s\n\\set app %s\n' "$owner" "$app"
    printf 'CREATE SCHEMA public AUTHORIZATION :"owner";\nREVOKE ALL ON SCHEMA public FROM PUBLIC;\n'
    printf 'SET ROLE :"owner";\n'
  else
    printf 'CREATE SCHEMA public;\n'
  fi
  if run pg_restore --no-owner --no-privileges --file - <"$dump"; then
    # The dump names the schema of the settlements it restored; it need not be public. A dump without any
    # is not a Rail402 database, and nothing would hold what the restore lost.
    cat <<'SQL'
DO $$
DECLARE
  restored text;
  kept text := current_setting('rail402.issued_keys', true);
  found_any boolean := false;
BEGIN
  FOR restored IN
    SELECT n.nspname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'settlements' AND c.relkind IN ('r', 'p')
  LOOP
    found_any := true;
    PERFORM set_config('search_path', quote_ident(restored), true);
CREATE TABLE IF NOT EXISTS settlement_rewinds (
  id         bigserial   PRIMARY KEY,
  rewound_at timestamptz NOT NULL DEFAULT now(),
  reason     text        NOT NULL
);
INSERT INTO settlement_rewinds (reason) VALUES ('restore');
    IF to_regclass(quote_ident(restored) || '.issued_access_keys') IS NOT NULL THEN
      IF kept <> '' THEN
        DELETE FROM issued_access_keys;
        INSERT INTO issued_access_keys
          SELECT * FROM jsonb_populate_recordset(NULL::issued_access_keys, kept::jsonb);
      ELSE
        UPDATE issued_access_keys
          SET expires_at = greatest(created_at + interval '1 microsecond', least(expires_at, now()));
        IF FOUND THEN
          RAISE WARNING 'every restored issued access key has expired: this database had none to compare with';
        END IF;
      END IF;
    END IF;
  END LOOP;
  IF NOT found_any THEN
    RAISE EXCEPTION 'the dump holds no settlements table: it is not a Rail402 database';
  END IF;
  PERFORM set_config('search_path', '', true);
END $$;
SQL
    if [[ -n "$owner" ]]; then
      printf 'RESET ROLE;\n'
      cat "$grants"
    fi
    printf 'COMMIT;\n'
  else
    printf 'ROLLBACK;\n'
    exit 1
  fi
} | run psql --username "${PGUSER:-postgres}" --dbname "${PGDATABASE:-rail402}" --quiet --no-psqlrc --set ON_ERROR_STOP=1 >/dev/null
