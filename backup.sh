#!/bin/sh
# Makes a new backup of the database, the uploaded images and files, and .env.
#
#   ./backup.sh              into backup/<date-time>/
#   ./backup.sh /some/disk   into /some/disk/<date-time>/
#
# The app is stopped while it runs and started again afterwards. Older backups are never touched.
set -eu

[ "$#" -le 1 ] || { echo "usage: ./backup.sh [folder]" >&2; exit 2; }
target=${1:-}
case $target in "" | /*) ;; *) target="$(pwd)/$target" ;; esac
cd "$(dirname "$0")"
. ./lib.sh
[ -n "$target" ] || target="$(pwd)/backup"

need_docker
take_lock
do_backup "$target" ""
[ -z "$RESTART_APP" ] || start_app || exit 1
say ""
say "Backup complete: $BACKUP_DIR"
say "It holds your data and your secrets. Keep a copy on another machine, and keep it private."
