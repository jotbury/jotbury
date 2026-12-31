#!/bin/sh
# Gives an account a new one-time password, for example when it is forgotten and there is no e-mail.
#
#   ./reset-password.sh you@example.com
#
# It asks for the password without showing it. Without a terminal it reads one line from standard input.
# The password is never a command-line argument.
set -eu

cd "$(dirname "$0")"

[ "$#" -eq 1 ] || { echo "usage: ./reset-password.sh <email>   (do not put the password on the command line)" >&2; exit 2; }
email=$1

password=
if [ -t 0 ]; then
	printf 'New one-time password for %s: ' "$email" >&2
	trap 'stty echo' EXIT
	trap 'exit 130' INT TERM
	stty -echo
	IFS= read -r password || true
	stty echo
	trap - EXIT INT TERM
	echo >&2
else
	IFS= read -r password || true
fi
[ -n "$password" ] || { echo "no password given" >&2; exit 1; }

printf '%s\n' "$password" |
	docker compose --progress quiet run --rm --no-deps -T app node /app/docker/reset-password.mjs "$email"
