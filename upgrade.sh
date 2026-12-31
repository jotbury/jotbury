#!/bin/sh
# Gets the new version, builds it, makes a backup and switches over. It stops at the first error.
#
#   ./upgrade.sh             with a git clone
#   ./upgrade.sh --no-pull   after you put the new files here yourself
set -eu

# All in one function, so that the shell has read the whole script before "git pull" replaces it.
main() {
	pull=1
	case ${1:-} in
	"") ;;
	--no-pull) pull= ;;
	*) echo "usage: ./upgrade.sh [--no-pull]" >&2; exit 2 ;;
	esac
	cd "$(dirname "$0")"
	. ./lib.sh
	need_docker
	take_lock
	[ -f .env ] || die "there is no .env here. Run ./install.sh first."
	if [ -n "$pull" ]; then
		git pull --ff-only </dev/null || die "could not get the new version. Jotbury was not touched."
	fi
	say "Building the new version. Jotbury keeps running meanwhile."
	docker compose build </dev/null || die "the build failed. Jotbury was not touched and keeps running the old version."
	say "Making a backup."
	do_backup "$(pwd)/backup" before-upgrade-
	say "Backup: $BACKUP_DIR"
	# After a failed switch the database may already be the new version's: the way back stays the backup of the first try.
	from=$(cat .upgrade-from 2>/dev/null || true)
	if [ -z "$from" ] || [ ! -f "$from/COMPLETE" ]; then
		from=$BACKUP_DIR
		printf '%s\n' "$from" >.upgrade-from || die "cannot write in $(pwd). Jotbury keeps running the old version."
	fi
	RESTART_APP=
	FAIL_NOTE="THE UPGRADE DID NOT FINISH and Jotbury is stopped. Look at: docker compose logs
To try again: ./upgrade.sh --no-pull
To go back: check out the old version, run: docker compose build
and then: ./restore.sh $from"
	docker compose up -d --wait --wait-timeout 300 </dev/null || die "the new version did not become healthy"
	FAIL_NOTE=
	rm -f .upgrade-from
	say "Upgraded. Jotbury is running."
}

main "$@"
exit
