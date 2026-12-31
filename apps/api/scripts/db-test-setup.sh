#!/usr/bin/env bash
# Bring the local test database (default: notion_test) up to the current schema.
# Safe to run any number of times: creates the DB only if missing, applies pending
# migrations (never resets or drops), and re-applies rls.sql (idempotent), then stamps the schema with its sha256.
# Needs a local Postgres where the current OS user is a superuser and the roles
# notion_test_user, notion_auth_user and notion_worker_user already exist.
set -euo pipefail

# Every test file and the app under test use notion_test unless DATABASE_URL overrides it.
DBS="${TEST_DB_NAMES:-notion_test}"
HOST="${TEST_DB_HOST:-127.0.0.1}"
PORT="${TEST_DB_PORT:-5432}"
ADMIN_URL="postgresql://$(whoami)@${HOST}:${PORT}"

cd "$(dirname "$0")/.."

for role in notion_test_user notion_auth_user notion_worker_user; do
	if [ "$(psql "$ADMIN_URL/postgres" -Atc "select 1 from pg_roles where rolname='$role'")" != "1" ]; then
		echo "db-test-setup: missing Postgres role $role on ${HOST}:${PORT}; create it first (see docs)." >&2
		exit 1
	fi
done

for DB in $DBS; do
	if [ "$(psql "$ADMIN_URL/postgres" -Atc "select 1 from pg_database where datname='$DB'")" != "1" ]; then
		echo "db-test-setup: creating database $DB"
		psql "$ADMIN_URL/postgres" -v ON_ERROR_STOP=1 -c "create database \"$DB\""
	fi
	DATABASE_URL="$ADMIN_URL/$DB" pnpm exec prisma migrate deploy
	psql "$ADMIN_URL/$DB" -v ON_ERROR_STOP=1 -q -f prisma/rls.sql
	# Stamp the database with this exact rls.sql (sha256). The tests' ensureRls (test/helpers/rls.ts) reads the stamp and does not
	# re-apply the file when it matches: re-applying rls.sql DDL while the app under test and its workers hold locks deadlocks (40P01).
	# The sha256 must be the same one the helper computes (hex of the file bytes); sha256sum on Linux, shasum on macOS.
	RLS_SHA="$( (sha256sum prisma/rls.sql 2>/dev/null || shasum -a 256 prisma/rls.sql) | cut -d' ' -f1 )"
	psql "$ADMIN_URL/$DB" -v ON_ERROR_STOP=1 -q -c "COMMENT ON SCHEMA public IS 'jotbury-rls:${RLS_SHA}'"
	# Test databases only: several test files re-run rls.sql (DDL needing ACCESS EXCLUSIVE locks) in their setup, and an
	# autovacuum/auto-analyze worker on the same tables deadlocked with it (40P01, staging gate 2026-11-26). Throwaway
	# test data never needs autovacuum, so switch it off per table here. Never run this script against a real database.
	psql "$ADMIN_URL/$DB" -v ON_ERROR_STOP=1 -q -c "DO \$\$ DECLARE t record; BEGIN FOR t IN SELECT format('%I.%I', schemaname, tablename) AS n FROM pg_tables WHERE schemaname = 'public' LOOP EXECUTE 'ALTER TABLE ' || t.n || ' SET (autovacuum_enabled = false, toast.autovacuum_enabled = false)'; END LOOP; END \$\$;"
	echo "db-test-setup: $DB is current"
done
