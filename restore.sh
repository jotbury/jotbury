#!/bin/sh
# Puts a backup made by ./backup.sh back.
#
#   ./restore.sh backup/20260101-120000
#
# Everything is checked before anything changes. If this install already has accounts or files, you are asked to
# type "replace" (without a terminal: ./restore.sh --replace-existing <folder>), and they are backed up first.
set -eu

replace=
src=
for arg in "$@"; do
	case $arg in
	--replace-existing) replace=1 ;;
	-*) echo "usage: ./restore.sh [--replace-existing] <backup folder>" >&2; exit 2 ;;
	*)
		[ -z "$src" ] || { echo "usage: ./restore.sh [--replace-existing] <backup folder>" >&2; exit 2; }
		src=$arg
		;;
	esac
done
[ -n "$src" ] || { echo "usage: ./restore.sh [--replace-existing] <backup folder>" >&2; exit 2; }
[ -d "$src" ] || { echo "restore: no such folder: $src" >&2; exit 1; }
src=$(cd "$src" && pwd)

cd "$(dirname "$0")"
. ./lib.sh
need_docker
take_lock

# ---- 1. Check the backup. Nothing is changed. ----
for part in COMPLETE manifest jotbury.dump jotbury-files.tar env; do
	[ -f "$src/$part" ] || die "not a complete backup (no $part): $src. Nothing was changed."
done
saved() { sed -n "s/^$1=//p" "$src/manifest" | head -n 1; }
for name in users pages files images stored; do
	case $(saved "$name") in "" | *[!0-9]*) die "the manifest is damaged ($name). Nothing was changed." ;; esac
done
say "Checking the backup."
for pair in jotbury.dump:dump_sha256 jotbury-files.tar:tar_sha256 env:env_sha256; do
	sum=$(file_sha "$src/${pair%:*}") || die "cannot read $src/${pair%:*}. Nothing was changed."
	[ "$sum" = "$(saved "${pair#*:}")" ] || die "${pair%:*} has changed or is damaged since the backup was made. Nothing was changed."
done
check_archives "$src"
[ "$TAR_FILES" = "$(saved stored)" ] || die "the archive holds $TAR_FILES files, the manifest says $(saved stored). Nothing was changed."

# ---- 2. Settings. An existing .env is never overwritten. ----
new_env=
if [ -e .env ] || [ -L .env ]; then
	[ -f .env ] && [ ! -L .env ] || die ".env is not a regular file. Nothing was changed."
	if [ "$(file_sha .env)" != "$(saved env_sha256)" ]; then
		differ=
		for name in $(sed -n 's/^\([A-Z_][A-Z0-9_]*\)=.*/\1/p' "$src/env" .env | sort -u); do
			[ "$(grep "^$name=" .env || true)" = "$(grep "^$name=" "$src/env" || true)" ] || differ="$differ $name"
		done
		say "Your .env is kept. It differs from the backup's in:$differ"
		say "(The backup's copy is $src/env. Without the old WEBHOOK_SECRET_KEY, saved webhook secrets cannot be read.)"
	fi
else
	(umask 077 && cp "$src/env" .env) || die "could not write .env"
	new_env=1
	say "Took .env from the backup."
fi

docker image inspect jotbury:local >/dev/null 2>&1 || docker compose build </dev/null || die "the build failed. Your data was not changed."
ensure_postgres
# A new container gets the password from .env as it is now, and has to log in over the network like the app does.
if ! docker compose --progress quiet run --rm --no-deps -T --entrypoint sh postgres -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h postgres -U postgres -d postgres -Atc "SELECT 1"' </dev/null >/dev/null 2>&1; then
	[ -z "$new_env" ] || rm -f .env
	die "the database volume here was made with other passwords than the ones in .env, so it cannot be used.
Your data was not changed. Use the .env that belongs to this database."
fi
sql 'SELECT 1' >/dev/null 2>&1 || docker compose exec -T postgres createdb -U postgres jotbury </dev/null || die "cannot open the database"

# ---- 3. Never destroy data without being told to, and save it first. ----
counts=$(db_counts) || die "could not read the database. Nothing was changed."
accounts=${counts%% *}
stored=$(stored_count) || die "could not read the uploaded files. Nothing was changed."
safety=
if [ "$accounts" != 0 ] || [ "$stored" != 0 ]; then
	say ""
	say "This install already has $accounts account(s) and $stored uploaded file(s). Restoring REPLACES all of it."
	say "A safety backup is made first."
	if [ -z "$replace" ]; then
		[ -t 0 ] || die "refused: this install has data. To replace it, run: ./restore.sh --replace-existing $src"
		printf 'Type replace to go on: '
		read -r answer || answer=
		[ "$answer" = replace ] || die "not confirmed. Nothing was changed."
	fi
	do_backup "$(pwd)/backup" before-restore-
	safety=$BACKUP_DIR
	say "Safety backup: $safety"
else
	stop_app
	# Somebody may have signed up between the look and the stop.
	[ "$(db_counts)" = "$counts" ] && [ "$(stored_count)" = 0 ] || die "this install is in use or cannot be read. Nothing was changed. Run it again."
fi

# ---- 4. Replace. From here on a failure leaves the app stopped. ----
RESTART_APP=
FAIL_NOTE="THE RESTORE DID NOT FINISH. Jotbury is stopped, so that nobody works on half restored data.
Do not start it. Fix the cause shown above and run again: ./restore.sh $src"
[ -z "$safety" ] || FAIL_NOTE="$FAIL_NOTE
What was here before is in: $safety"

empty_database() {
	docker compose exec -T postgres dropdb -U postgres --if-exists --force jotbury </dev/null &&
		docker compose exec -T postgres createdb -U postgres jotbury </dev/null
}
say "Restoring the database."
empty_database || die "could not recreate the database"
docker compose run --rm -T migrate </dev/null || die "could not set up the database accounts"
empty_database || die "could not recreate the database"
docker compose exec -T postgres pg_restore -U postgres -d jotbury --exit-on-error <"$src/jotbury.dump" || die "loading the database failed"
say "Restoring uploaded images and files."
docker compose --progress quiet run --rm --no-deps -T app find /data/images /data/files -mindepth 1 -delete </dev/null ||
	die "could not clear the old uploaded files"
docker compose --progress quiet run --rm --no-deps -T app tar -C /data -xf - <"$src/jotbury-files.tar" || die "unpacking the uploaded files failed"

counts=$(db_counts) || die "could not read the restored database"
stored=$(stored_count) || die "could not count the restored files"
# shellcheck disable=SC2086
set -- $counts
for pair in "users:$1" "pages:$2" "files:$3" "images:$4" "stored:$stored"; do
	[ "${pair#*:}" = "$(saved "${pair%:*}")" ] ||
		die "after restoring there are ${pair#*:} ${pair%:*}, the backup has $(saved "${pair%:*}")"
done
say "Restored: $1 users, $2 pages, $3 files, $4 images, the same as in the backup."

docker compose up -d --wait --wait-timeout 300 </dev/null || die "Jotbury did not become healthy. Look at: docker compose logs"
FAIL_NOTE=
rm -f .upgrade-from
say "Jotbury is running again."
