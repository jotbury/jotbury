# Jotbury

**Notes, documents and databases for your whole team, on your own server.**

Jotbury is a self-hosted workspace in the spirit of Notion. Write pages together, keep your data in tables, boards and
calendars, and connect your own AI tools. There is one edition with everything in it: no seat limit, no paid tier
and no license key.

![A page in Jotbury](docs/images/page.png)

| Table | Board |
|---|---|
| ![A database as a table](docs/images/table.png) | ![The same database as a board](docs/images/board.png) |
| **Calendar** | **Sharing** |
| ![The same database as a calendar](docs/images/calendar.png) | ![Sharing a page](docs/images/sharing.png) |

## Why Jotbury

- **Real databases.** Table, board, calendar and timeline views of the same data, with relations, rollups and
  formulas.
- **Yours.** It runs on your computer or server and installs with one script. It sends no usage data, and no page text
  goes to an AI model unless you connect one.
- **Open to your AI tools.** An MCP server is built in, so an AI assistant can search, read and write pages and
  databases, within the rights of the access key you give it.
- **Made for teams.** Live editing, comments, page history, teamspaces, and a clear choice of who sees what.

New here? [Install it](#quick-start), then read [Getting started](docs/GETTING-STARTED.md).

## Everything in it

- Pages with a block editor: headings, lists, tables, code, maths, callouts, images, files, audio, video and embeds.
- Workspaces, teamspaces, members with roles, invitations and page sharing, including public links.
- Search, page history, comments and live editing by several people.
- Import of Markdown, text and zip files, and of CSV into a database. Export of pages (Markdown or HTML), of a whole
  workspace (zip: pages, images and one CSV file per database) and of a single database (CSV).
- A REST API ([docs/API.md](docs/API.md)), an MCP server ([docs/MCP.md](docs/MCP.md)) and webhooks.
- Optional AI actions, if you run your own language model server.

Jotbury is source-available: free for personal use and for internal use in organisations of any size
(see [License](#license)). It is not affiliated with, endorsed by or sponsored by Notion Labs, Inc.

## Requirements

- Docker Engine 28 or newer with the compose and buildx plugins, or a current Docker Desktop or Colima.
  `install.sh` checks the version.
- Linux or macOS, on 64-bit x86 or ARM.
- About 4 GB of memory and 5 GB of free disk for the first build, plus room for your data.
- An internet connection for the first build.

## Quick start

```sh
git clone https://github.com/jotbury/jotbury jotbury
cd jotbury
./install.sh
```

The script asks for your e-mail address, writes `.env` with random secrets, builds the images, starts everything and
prints a one-time password. It takes a few minutes, mostly the first build.

Without a terminal: `JOTBURY_ADMIN_EMAIL=you@example.com ./install.sh`. The one-time password is then written to the
script's output, so do not send that output to a shared log.

To use another port: `JOTBURY_PORT=8080 ./install.sh` (first install), or change `JOTBURY_PORT` in `.env` and run
`docker compose up -d`.

## First sign-in

Open <http://localhost:3000> on the same computer, sign in with your e-mail address and the one-time password, and
choose your own password. Invite others from the workspace menu at the top left, under Members.

Public sign-up is closed. Without e-mail set up, you hand an invitation link to the person yourself.

Jotbury answers only on the computer it runs on until you change that. Plain `http` is meant for `localhost` only: the
server tells browsers to use `https`, and parts of the app need a secure page. To reach it from anywhere else, use
HTTPS. If a browser shows an empty page on `http://localhost`, try Chrome or Firefox, or set up HTTPS.

## Forgotten password

Without e-mail, whoever runs the server can give an account a new one-time password:

```sh
./reset-password.sh you@example.com
```

It asks for the password without showing it (or reads it from standard input). The person signs in with it and has to
choose a new one. The password needs at least 8 characters. All their sign-ins, API tokens and earlier reset links
end, and connections they set up are switched off. Pages open for live editing are disconnected within about 15
seconds. A disabled account is refused. An account locked after ten failed sign-ins stays locked for 15 minutes,
also after this.

## Putting it behind HTTPS

Run a reverse proxy on the same machine that handles the certificate and forwards to `127.0.0.1:3000`. Keep
`JOTBURY_BIND=127.0.0.1`, so that nobody can go around the proxy.

Caddy (it gets the certificate itself):

```
jotbury.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

nginx, inside your `server { listen 443 ssl; ... }` block:

```
client_max_body_size 110m;
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 1h;
}
```

Then set the address in `.env` and restart:

```sh
PUBLIC_BASE_URL=https://jotbury.example.com
JOTBURY_PROXY_HOPS=1
```

```sh
docker compose up -d
```

What matters:

- **The proxy must pass the `Host` header and WebSocket upgrades**, or live editing does not connect.
- **With `PUBLIC_BASE_URL` set, live editing works on that address only**, not on `localhost` as well. It must match
  the address in the browser exactly. Signing in does not depend on it.
- You do not need `CORS_ORIGIN`: the web app and the API share one address. Jotbury uses no cookies.
- Jotbury sends an HSTS header that covers subdomains. Give it its own host name (`jotbury.example.com`, not
  `example.com`) unless every subdomain has HTTPS.
- **`JOTBURY_PROXY_HOPS`** (1 to 5) is the number of reverse proxies in front of Jotbury: 1 with the examples above. Jotbury
  then takes each visitor's address from the `X-Forwarded-For` header, for the limits per address and the audit log.
  Set it only when every visitor comes through the proxy, because otherwise anyone can fake their address. Without
  it, everyone behind a proxy counts as one address.

## E-mail

E-mail is optional. It is used for things such as invitations, password reset and notices. Set `PUBLIC_BASE_URL` and,
in `.env`, `MAIL_HOST`, `MAIL_PORT`, `MAIL_USER`, `MAIL_PASSWORD` and `MAIL_FROM` (your own address). The mail
server must offer TLS. Without e-mail there is no "forgot password" mail: use
`./reset-password.sh` (above).

## Connections to the outside

After the build, the app connects out only for these:

| What | When |
|---|---|
| Link previews and images by address | A signed-in user adds a bookmark, or an image from a web address. There is no switch to turn this off. Private and local addresses are refused. |
| E-mail | Only if `MAIL_HOST` is set. |
| Webhooks | Only if `WEBHOOK_SECRET_KEY` is set and someone creates one. |
| Notion | Only when an owner or admin of a workspace uses **Import > From Notion**, or you run the command line importer. |
| AI | Only if `HELIX_URL` is set. It is unset by default, so no page text goes to any model. |

Embedded videos and similar are loaded by the reader's browser from the site that hosts them. The build downloads
base images, Debian packages, npm packages and Prisma's engine files.

## Importing from Notion

Owners and admins of a workspace choose **Import > From Notion** in the left bar. The window says how to get a Notion key, lets
you tick pages and tables, and shows what will be different before anything is made. The key is used for that one import and
is never saved. What you import is private to you until you share it, and importing a page again makes a second copy.

It has not been tried with every kind of Notion content. Try a few pages first and check the result. One import takes at most
20,000 pages and rows and 2 GB of files. The files wait in the `import` volume meanwhile and are removed afterwards. An import
that runs while the app restarts stops there; what was copied stays.

### From the command line

For larger moves there is a command line importer. It was written for the maintainer's own move. Import into a fresh workspace
first and check the result. Everything it imports is private to the account you run it as until you move it.

1. In Notion, create an internal integration, copy its secret, and connect it to the pages you want to move.
2. Export (this is the step that talks to Notion):

   ```sh
   printf 'Notion key: '; read -rs NOTION_TOKEN; export NOTION_TOKEN; echo
   docker compose exec -e NOTION_TOKEN app node scripts/notion-migrate-cli.ts export --out /data/import/notion
   unset NOTION_TOKEN
   ```

3. Find the ids of your account and workspace:

   ```sh
   docker compose exec postgres psql -U postgres -d jotbury -c \
     "select u.id as user_id, w.id as workspace_id, w.name from users u join workspace_members m on m.user_id = u.id join workspaces w on w.id = m.workspace_id where u.email = 'you@example.com'"
   ```

4. Run `./backup.sh`, try it, then import:

   ```sh
   docker compose exec app node scripts/notion-migrate-cli.ts import --bundle /data/import/notion \
     --workspace WORKSPACE_ID --as-user USER_ID --dry-run
   ```

   Run it again without `--dry-run`. People columns are matched by e-mail address, so invite those people first.

The exported copy stays in the `import` volume and may hold personal data. Delete it when you are done:
`docker compose exec app rm -r /data/import/notion`.

## Backup

```sh
./backup.sh                  # into backup/<date-time>/
./backup.sh /mnt/usb/jotbury    # or somewhere else
```

Each run makes a new folder with the database, the uploaded images and files, and `.env`. The app is stopped while
it runs and started again afterwards, also when something goes wrong. Only a folder with a `COMPLETE` file is a
finished backup. Old backups are never changed or removed, so delete the ones you no longer want. Copy them to
another machine and keep them private: they hold your data and your secrets.

## Restore

```sh
./restore.sh backup/20260101-120000
```

On a new machine, clone the repository (the same version as the backup, or a newer one), copy the backup folder over
and run `restore.sh`. Do not run `install.sh` first. It takes `.env` from the backup when there is none, and never
overwrites one that is there.

Everything is checked before anything changes. If the install already has accounts or files, you have to type
`replace` (without a terminal: add `--replace-existing`), and they are saved to `backup/before-restore-...` first.
If a restore fails, Jotbury stays stopped and the script says what to do.

`docker compose down -v` removes the containers **and deletes all Jotbury data**. Do that only with a backup you trust.

## Upgrading

```sh
./upgrade.sh
```

It gets the new version (`git pull`), builds it while the old one keeps running, makes a backup in
`backup/before-upgrade-...` and switches over. If getting or building fails, the running app is not touched. Without
git, put the new files in place and run `./upgrade.sh --no-pull`. Going back to an older version is not supported:
restore the backup made before the upgrade.

`docker compose down` stops Jotbury and keeps your data.

## Upkeep (optional)

Two jobs remove old data. Nothing runs them by itself. Run them now and then, or from your own scheduler. Add
`--dry-run` to see how much would be removed.

```sh
docker compose run --rm maintenance prune-versions          # thin out page history older than 30 days
docker compose run --rm maintenance cleanup-reset-tokens    # old password-reset links
```

After 30 days, page history keeps one version per page and day, and after a year none. Back up first. These jobs run
in their own short-lived container with the database superuser password, which the app itself never gets.

## Development

You need Node.js 22.18 or newer, pnpm 9.15.0 (`corepack enable`) and PostgreSQL 17 on `127.0.0.1:5432` where your own
operating system user is a superuser and local connections need no password. Use a machine meant for development.

```sh
createuser notion_test_user && createuser notion_auth_user && createuser notion_worker_user
pnpm install
pnpm --filter @jotbury/api generate
pnpm db:test:setup      # creates and migrates the notion_test database
pnpm dev                # API on :3000, web on :5173
```

To make a first account in the development database:

```sh
cd apps/api
APP_DATABASE_URL=postgresql://notion_test_user@127.0.0.1:5432/notion_test \
AUTH_DATABASE_URL=postgresql://notion_auth_user@127.0.0.1:5432/notion_test \
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=change-me-now node scripts/create-admin.ts
```

Checks that need no database: `pnpm typecheck`, `pnpm lint`, `pnpm --filter @jotbury/shared test` and
`pnpm --filter @jotbury/web test`.

`pnpm check` runs everything, with the API tests, which write to the `notion_test` database. They also need a
superuser role named `postgres` (`createuser -s postgres` if there is none) and PostgreSQL's socket in `/tmp`. That is
the default with Homebrew. On Debian and Ubuntu, add `/tmp` to `unix_socket_directories` in `postgresql.conf` and
restart PostgreSQL.

The files used by the Docker install are `Dockerfile`, `docker-compose.yml`, `docker/` and the `.sh` scripts.

## License

Jotbury is source-available, under the Sustainable Use License in [LICENSE.md](LICENSE.md). In short:

- Free for personal use, and for internal use in organisations of any size.
- Selling it, or hosting it for customers, needs a commercial license: sales@oaktreeuni.com

The license text is what counts. The name and logo are covered by [TRADEMARK.md](TRADEMARK.md), third-party software
by [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Support

No support is promised. Bug reports are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems
privately, as described in [SECURITY.md](SECURITY.md).
