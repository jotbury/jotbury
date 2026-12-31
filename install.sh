#!/bin/sh
# Installs Jotbury with Docker Compose. Run it from anywhere: ./install.sh
# Safe to run again: an existing .env is never changed.
#
# Without a terminal, set JOTBURY_ADMIN_EMAIL (and optionally JOTBURY_ADMIN_NAME, JOTBURY_PORT, JOTBURY_BIND).
set -eu

cd "$(dirname "$0")"
. ./lib.sh
need_docker

# Before version 28, Docker Engine on Linux let others on the same network reach a port published on 127.0.0.1.
# Docker Desktop, Colima and other Docker-in-a-VM setups on a Mac are not on your network, so they only get a note.
check_engine() {
	version=$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)
	major=${version%%.*}
	case $major in
	"" | *[!0-9]*) say "Note: could not read the Docker Engine version. Version 28 or newer is needed."; return 0 ;;
	esac
	[ "$major" -lt 28 ] || return 0
	if [ "$(uname -s)" != Linux ] || [ "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" = "Docker Desktop" ]; then
		say "Note: Docker Engine $version is old. Please update Docker."
		return 0
	fi
	die "Docker Engine $version is too old: version 28 or newer is needed, or other computers on your network
could reach Jotbury although it is bound to 127.0.0.1. Update Docker and run ./install.sh again."
}
check_engine
take_lock

# 32 or N random bytes as hex.
random_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

# The same rule the app uses at sign-in (zod's e-mail rule).
valid_email() {
	case $1 in *[[:cntrl:]]*) return 1 ;; esac
	printf '%s\n' "$1" | LC_ALL=C grep -Eq "^([A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}\$"
}

valid_port() {
	case $1 in "" | *[!0-9]* | 0* | ??????*) return 1 ;; esac
	[ "$1" -le 65535 ]
}

# An IPv4 or IPv6 address.
valid_bind() {
	case $1 in
	*[!0-9A-Fa-f:.]*) return 1 ;;
	*:*) return 0 ;;
	esac
	printf '%s\n' "$1" | LC_ALL=C grep -Eqx '((25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])'
}

valid_name() {
	case $1 in *[[:cntrl:]]*) return 1 ;; esac
	case $1 in *[![:space:]]*) [ "${#1}" -le 200 ] ;; *) return 1 ;; esac
}

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# The value of a line NAME=value in .env (empty when there is none). The file is not executed.
env_value() {
	sed -n "s/^$1=//p" .env | tail -n 1 | sed -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/'
}

# Asks for the administrator's e-mail unless it is known already. Sets $email.
ask_email() {
	email=$(lower "${JOTBURY_ADMIN_EMAIL:-}")
	if [ -z "$email" ]; then
		if [ -t 0 ]; then
			printf 'E-mail address of the first administrator: '
			read -r email || die "no e-mail address given"
			email=$(lower "$email")
		else
			die "no terminal: set JOTBURY_ADMIN_EMAIL to the first administrator's e-mail address"
		fi
	fi
	valid_email "$email" || die "that does not look like an e-mail address: $email"
}

if [ -n "${JOTBURY_ADMIN_NAME:-}" ]; then
	valid_name "$JOTBURY_ADMIN_NAME" || die "JOTBURY_ADMIN_NAME must be one line of at most 200 characters"
fi

email=
if [ -e .env ] || [ -L .env ]; then
	[ -f .env ] && [ ! -L .env ] && [ -O .env ] || die ".env must be a regular file that belongs to you"
	if [ "$(ls -ld .env | cut -c5-10)" != "------" ]; then
		chmod 600 .env || die "could not make .env private"
		say "Others could read .env: it is now readable by you only (mode 600)."
	fi
	say "Using the .env that is already here (its content is not changed)."
	for name in POSTGRES_PASSWORD APP_DB_PASSWORD AUTH_DB_PASSWORD WORKER_DB_PASSWORD JWT_SECRET; do
		[ -n "$(env_value "$name")" ] || die ".env has no $name. Compare it with .env.example."
	done
else
	project=${COMPOSE_PROJECT_NAME:-jotbury}
	if docker volume inspect "${project}_pgdata" >/dev/null 2>&1; then
		die "a Jotbury database from an earlier install exists (volume ${project}_pgdata) but .env is gone.
Put your old .env back. New passwords cannot open the old database."
	fi
	ask_email
	port=${JOTBURY_PORT:-3000}
	bind=${JOTBURY_BIND:-127.0.0.1}
	valid_port "$port" || die "JOTBURY_PORT must be a number from 1 to 65535"
	valid_bind "$bind" || die "JOTBURY_BIND must be an IP address, for example 127.0.0.1"
	old_umask=$(umask)
	umask 077
	tmp=".env.new.$$"
	trap 'rm -f "$tmp"; cleanup' EXIT
	{
		say "# Written by install.sh. Keep it private and keep a copy with your backups."
		say "# Every setting is explained in .env.example."
		say "POSTGRES_PASSWORD=$(random_hex 24)"
		say "APP_DB_PASSWORD=$(random_hex 24)"
		say "AUTH_DB_PASSWORD=$(random_hex 24)"
		say "WORKER_DB_PASSWORD=$(random_hex 24)"
		say "JWT_SECRET=$(random_hex 32)"
		say "JOTBURY_INSTANCE_ADMINS=$email"
		say "JOTBURY_BIND=$bind"
		say "JOTBURY_PORT=$port"
	} >"$tmp"
	chmod 600 "$tmp"
	docker compose --env-file "$tmp" config -q || die "Docker does not accept these settings (see above). Check JOTBURY_BIND and the e-mail address. Nothing was written."
	mv "$tmp" .env
	trap cleanup EXIT
	umask "$old_umask"
	say "Wrote .env with new random secrets."
fi

say "Building Jotbury. The first build downloads images and packages and takes a few minutes."
docker compose build
say "Starting."
if ! docker compose up -d --wait --wait-timeout 300; then
	docker compose ps -a >&2 || true
	die "Jotbury did not become healthy. Look at: docker compose logs"
fi

users=$(docker compose exec -T postgres psql -U postgres -d jotbury -Atc 'SELECT count(*) FROM users') ||
	die "could not read the database"

port=$(env_value JOTBURY_PORT)
url="http://localhost:${port:-3000}"

if [ "$users" != 0 ]; then
	say ""
	say "Jotbury is running at $url. An account already exists, so none was created."
	exit 0
fi

if [ -z "$email" ]; then
	# A run that stopped before the account was made: the address is in .env.
	saved=$(env_value JOTBURY_INSTANCE_ADMINS)
	JOTBURY_ADMIN_EMAIL=${JOTBURY_ADMIN_EMAIL:-${saved%%,*}}
	ask_email
fi

password=$(random_hex 12)
# The password goes in on standard input, never on a command line.
result=$(printf '%s' "$password" | docker compose exec -T \
	-e "ADMIN_EMAIL=$email" -e "ADMIN_NAME=${JOTBURY_ADMIN_NAME:-${email%%@*}}" \
	app sh -c 'ADMIN_PASSWORD=$(cat); export ADMIN_PASSWORD; exec node scripts/create-admin.ts') ||
	die "could not create the administrator account. Run ./install.sh again."
# It also succeeds when the account is already there, and then the password above was not used.
case $result in
*"created $email "*) ;;
*)
	say ""
	say "Jotbury is running at $url. The account $email already exists, so no password was set."
	say "To give it a new one: ./reset-password.sh $email"
	exit 0
	;;
esac

say ""
say "Jotbury is running at $url"
say ""
say "  E-mail:             $email"
say "  One-time password:  $password"
say ""
say "This password is shown only now. You choose your own at the first sign-in."
case ",$(env_value JOTBURY_INSTANCE_ADMINS)," in
*",$email,"*) ;;
*) say "Note: to make this account an instance administrator, add it to JOTBURY_INSTANCE_ADMINS in .env and run: docker compose up -d" ;;
esac
