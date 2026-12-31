# @jotbury/e2e

Playwright end-to-end tests for Jotbury's core browser journeys.

## Running locally

Ensure Postgres is running with the `notion_test` database and `apps/web/dist` is built (`pnpm --filter @jotbury/web build`), then run:

```bash
pnpm e2e
```

When `E2E_BASE_URL` is unset, `playwright.config.ts` starts `apps/api/src/server.ts` on `http://127.0.0.1:3107` with `NODE_ENV=test`, `AUTH_ALLOW_REGISTRATION=true`, and `WEB_DIST` pointing to `apps/web/dist`. Its database is `127.0.0.1:${E2E_DB_PORT:-5432}/${E2E_DB:-jotbury_e2e}`. `E2E_GUESTS=1` starts it with `JOTBURY_GUESTS=1`.

## Guests on or off

The guests tests never skip: they learn the mode from the server under test (`serverHasGuests` in `helpers.ts`) and check that mode's behaviour. Two independent signals must agree: `/auth/me` answers `guests: true` only while `JOTBURY_GUESTS` is on (the key the web app reads), and the guest route `GET /api/me/shared-pages` answers 200 when on and 404 when off. When `E2E_GUESTS` is set (`1` or `0`) the server must also be in that mode. Run the suite once each way to cover both.

With guests on, four tests need a real guest, and the invite link is only ever mailed, so they read the token from the server's database with `psql` (`readGuestInviteToken`): `E2E_DB_URL` when set (required when `E2E_BASE_URL` is a remote server, for example staging through a tunnel), else `127.0.0.1:${E2E_DB_PORT:-5432}/${E2E_DB:-jotbury_e2e}`. An unreachable database, or one without the invite, fails the test with one line saying so. `tests/invite-notifications.spec.ts` reads a workspace invite's token the same way (`readGuestInviteToken` with `kind: 'workspace'`): an ordinary inviter never gets the link for any address (review of gap 9), and other specs add an existing account as a member through its Inbox (`acceptWorkspaceInviteFromInbox`).

## An hour in the page history

`tests/history-five-minutes.spec.ts` does not wait for an hour: it moves the history of its own page into the past with `psql` (`ageHistory` in `helpers.ts`), in the same database as above. On staging the tests only read the invites (`E2E_INVITES_CMD`) and cannot write the database; there the page gets a new title instead, which begins a new version as well, and the rest of the test is the same.

## Running against staging

Set `E2E_BASE_URL` to the target deployment URL (requires `AUTH_ALLOW_REGISTRATION=true` on the target if registering fresh test users):

```bash
E2E_BASE_URL=https://staging.example.com pnpm e2e
```

## Coverage

- `tests/auth.spec.ts` — invalid login error, valid login, session persistence on reload, sign out.
- `tests/editor-persistence.spec.ts` — page creation, typing in Tiptap editor, persistence across reload.
- `tests/page-tree.spec.ts` — sidebar rename, sub-page creation, tree persistence across reload.
- `tests/search.spec.ts` — Quick Switcher (`Search pages (Cmd+K)`) search and navigation.
- `tests/trash.spec.ts` — page deletion, Trash view, restore back to sidebar; the same after the access token has expired (renewed through `/auth/refresh`).
- `tests/session-tabs.spec.ts` — two tabs share one session: signing out or a refused refresh in one tab signs the other out; a session stored under the old two keys migrates and stays signed in.
- `tests/session-expiry.spec.ts` — with an expired access token, a cover image upload and a file block upload renew the session once and succeed; a refused refresh token signs the tab out with a single `/auth/refresh` call.
- `tests/share.spec.ts` — Publish tab -> Share to web -> anonymous browser context read-only view without edit chrome.
- `tests/comments.spec.ts` — adding a comment and verifying persistence across reload.
- `tests/share-popover.spec.ts` — Share card: permission picker and Invite always shown, typed member email shares (click and Enter); a non-member email shows the Members message when the server has guests off, and needs a chosen role then shares as a guest when guests are on.
- `tests/guests-ui.spec.ts` — guests web behaviour when the server has guests on; with guests off the same tests check that guest routes 404 and no guest UI appears.
- `tests/tenancy.spec.ts` — cross-tenant isolation: User B receives `404` on `/api/pages/:id`, never sees User A's page title in the sidebar or Quick Switcher search, and gets "Link not found" on `/p/:id` (Jotbury tracks the active page in React state, not `/pages/:id` URLs).

## Prerequisite

The Prisma client in `node_modules` must be generated from the current schema (`pnpm --filter @jotbury/api generate`); a stale client makes `PATCH /api/pages/:id` return 500 and title renames fail.

No `test.fixme` tests.
