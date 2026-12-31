# Shared by install.sh, backup.sh, restore.sh and upgrade.sh. Not run by itself.
# The script that reads this file has already set "set -eu" and changed to the Jotbury folder.

NAME=${0##*/}
NAME=${NAME%.sh}
say() { printf '%s\n' "$*"; }
die() { printf '%s: %s\n' "$NAME" "$*" >&2; exit 1; }

LOCKED=      # this run holds the lock
RESTART_APP= # the app was running and has to be started again
PARTIAL=     # an unfinished backup folder of this run
FAIL_NOTE=   # set while a change is under way: the app stays stopped and this is printed

need_docker() {
	command -v docker >/dev/null 2>&1 || die "Docker is not installed. See https://docs.docker.com/get-docker/"
	docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is not available ('docker compose'). See https://docs.docker.com/compose/install/"
	docker info >/dev/null 2>&1 || die "cannot reach Docker. Is it running, and may your user use it?"
}

cleanup() {
	set +e
	trap '' INT TERM HUP # a second Ctrl-C must not stop the tidying up
	if [ -n "$PARTIAL" ]; then
		rm -rf "$PARTIAL"
		printf '%s: the unfinished backup was removed. Older backups are untouched.\n' "$NAME" >&2
	fi
	if [ -n "$FAIL_NOTE" ]; then
		docker compose stop app >/dev/null 2>&1
		printf '\n%s: %s\n' "$NAME" "$FAIL_NOTE" >&2
	elif [ -n "$RESTART_APP" ]; then
		start_app
	fi
	[ -z "$LOCKED" ] || rm -rf .lock
}

# One run at a time, for every script that changes things.
take_lock() {
	trap cleanup EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM HUP
	if ! mkdir .lock 2>/dev/null; then
		[ -d .lock ] || die "cannot write in $(pwd)"
		pid=$(cat .lock/pid 2>/dev/null || true)
		if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
			die "another Jotbury script is running here (process $pid). Wait for it to finish."
		fi
		die "a lock is left from an earlier run that did not end normally (folder $(pwd)/.lock).
Check that no install, backup, restore or upgrade is running, then remove it: rm -r .lock"
	fi
	LOCKED=1
	echo "$$" >.lock/pid
}

start_app() {
	RESTART_APP=
	if ! docker compose start app >/dev/null 2>&1 </dev/null; then
		printf '%s: WARNING: Jotbury could not be started again. Start it with: docker compose up -d\n' "$NAME" >&2
		return 1
	fi
}

app_running() {
	running=$(docker compose ps -q --status running --status restarting app </dev/null) || die "could not read whether Jotbury is running"
	[ -n "$running" ]
}

# Stops the app and remembers to start it again if it was running.
stop_app() {
	if app_running; then RESTART_APP=1; fi
	docker compose stop app </dev/null || die "could not stop Jotbury"
}

ensure_postgres() {
	if [ -z "$(docker compose ps -q --status running postgres </dev/null)" ] ||
		! docker compose exec -T postgres pg_isready -q -h 127.0.0.1 -U postgres </dev/null; then
		docker compose up -d --wait --wait-timeout 300 postgres </dev/null || die "the database did not start. Look at: docker compose logs postgres"
	fi
}

sql() { docker compose exec -T postgres psql -U postgres -d jotbury -v ON_ERROR_STOP=1 -Atc "$1" </dev/null; }

# "users pages files images" rows in the database. All 0 only when the database says that it has none of these tables:
# an answer that did not come is a failure and never "empty".
db_counts() {
	tables=$(sql "SELECT num_nonnulls(to_regclass('public.users'), to_regclass('public.pages'), to_regclass('public.files'), to_regclass('public.images'))") || return 1
	case $tables in
	4) sql "SELECT (SELECT count(*) FROM users) || ' ' || (SELECT count(*) FROM pages) || ' ' || (SELECT count(*) FROM files) || ' ' || (SELECT count(*) FROM images)" ;;
	0) echo "0 0 0 0" ;;
	*) return 1 ;;
	esac
}

# How many uploaded files are stored in the volumes.
stored_count() {
	number=$(docker compose --progress quiet run --rm --no-deps -T app sh -c 'find /data/images /data/files -type f >/tmp/list && wc -l </tmp/list' </dev/null) || return 1
	number=$(printf '%s' "$number" | tr -d ' \r')
	case $number in "" | *[!0-9]*) return 1 ;; esac
	printf '%s' "$number"
}

# The pinned PostgreSQL image, used to check backup files without touching anything.
pg_image() { sed -n 's/^ *image: *\(postgres:[^ ]*\) *$/\1/p' docker-compose.yml | head -n 1; }

with_pg() { # program, arguments; input on stdin
	program=$1
	shift
	docker run --rm -i --network none --entrypoint "$program" "$(pg_image)" "$@"
}

file_sha() {
	line=$(with_pg sha256sum <"$1") || return 1
	printf '%s' "${line%% *}"
}

# Reads both archives from start to end. Sets TAR_FILES to the number of files in the tar.
check_archives() { # folder
	with_pg pg_restore -l <"$1/jotbury.dump" >/dev/null || die "the database dump cannot be listed: $1/jotbury.dump"
	with_pg pg_restore -f /dev/null <"$1/jotbury.dump" || die "the database dump is damaged: $1/jotbury.dump"
	listing=$(with_pg tar -tvf - <"$1/jotbury-files.tar") || die "the archive of uploaded files is damaged: $1/jotbury-files.tar"
	TAR_FILES=$(printf '%s\n' "$listing" | grep -c '^-' || true)
}

# Writes a new backup folder under $1. The app is left stopped: the caller decides when it starts.
# Sets BACKUP_DIR. Older backups are never opened or changed.
do_backup() { # parent folder, name prefix
	[ -f .env ] || die "there is no .env here, so there is no install to back up"
	saved_umask=$(umask)
	umask 077
	mkdir -p "$1" || die "cannot create the backup folder $1"
	final="$1/$2$(date +%Y%m%d-%H%M%S)"
	[ ! -e "$final" ] || final="$final-$$"
	mkdir "$final.partial" || die "cannot write in $1"
	PARTIAL="$final.partial"

	docker image inspect jotbury:local >/dev/null 2>&1 || die "Jotbury is not built yet. Run ./install.sh first."
	ensure_postgres
	stop_app
	counts=$(db_counts) || die "could not read the database"
	stored=$(stored_count) || die "could not read the uploaded files"

	say "Saving the database."
	docker compose exec -T postgres pg_dump -U postgres -d jotbury -Fc </dev/null >"$PARTIAL/jotbury.dump" || die "the database dump failed"
	say "Saving uploaded images and files."
	docker compose --progress quiet run --rm --no-deps -T app tar -C /data -cf - images files </dev/null >"$PARTIAL/jotbury-files.tar" ||
		die "saving the uploaded files failed"
	cp .env "$PARTIAL/env" || die "could not copy .env"

	say "Checking the backup."
	check_archives "$PARTIAL"
	[ "$TAR_FILES" = "$stored" ] || die "the archive holds $TAR_FILES files, but $stored are stored"
	dump_sha=$(file_sha "$PARTIAL/jotbury.dump") || die "could not checksum the dump"
	tar_sha=$(file_sha "$PARTIAL/jotbury-files.tar") || die "could not checksum the archive"
	env_sha=$(file_sha "$PARTIAL/env") || die "could not checksum the copy of .env"
	# shellcheck disable=SC2086
	set -- $counts
	printf 'users=%s\npages=%s\nfiles=%s\nimages=%s\nstored=%s\ndump_sha256=%s\ntar_sha256=%s\nenv_sha256=%s\n' \
		"$1" "$2" "$3" "$4" "$stored" "$dump_sha" "$tar_sha" "$env_sha" >"$PARTIAL/manifest" || die "could not write the manifest"
	: >"$PARTIAL/COMPLETE" || die "could not mark the backup complete"
	mv "$PARTIAL" "$final" || die "could not finish the backup folder"
	PARTIAL=
	BACKUP_DIR=$final
	umask "$saved_umask"
}
