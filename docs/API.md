# Jotbury Public REST API (v1)

Jotbury exposes a versioned JSON REST API under `/v1` (also accessible at `/api/v1`) for scripts, n8n workflows, and external integrations.

## Authentication

All `/v1/*` endpoints (except `GET /v1/openapi.json`) require a personal API token in the `Authorization` header:

```text
Authorization: Bearer jotbury_pat_<secret>
```

Key security properties:

- **Workspace-bound:** Every token is bound to a single workspace. Requests referencing resources in another workspace return `404`.
- **Role intersection:** Effective permissions are the intersection of the token’s scopes and its creator’s **current** workspace role. Demoting a member immediately blocks write calls even if the token has write scopes; removing a member or deleting their account immediately invalidates the token (`401 invalid_token`).
- **Hashed at rest:** Only a SHA-256 hash is stored in Postgres. The plaintext secret is returned once at creation and cannot be retrieved again.
- **No management via tokens:** API tokens can only access `/v1/*` endpoints and can never create, list, or revoke API tokens.

## Creating a token

### In the web app

1. Open your workspace in Jotbury.
2. Click **API tokens** in the bottom of the left sidebar.
3. Click **Create token**, enter a name, choose the minimum scopes required, select an expiry (default 90 days, maximum 365 days), and submit.
4. Copy the `jotbury_pat_...` secret from the one-time reveal banner immediately.

### Via management API (JWT session only)

```bash
curl -X POST https://jotbury.example.com/api/workspaces/<WORKSPACE_ID>/tokens \
  -H "Authorization: Bearer <USER_JWT>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "n8n sync",
    "scopes": ["workspace:read", "pages:read", "pages:write"],
    "expiresInDays": 90
  }'
```

Limits: at most 20 active tokens per user per workspace.

## Scopes

| Scope | Access | Minimum workspace role | Endpoints |
| --- | --- | --- | --- |
| `workspace:read` | Read | `viewer` | `GET /v1/me` |
| `pages:read` | Read | `viewer` | `GET /v1/pages`, `GET /v1/pages/:id` |
| `pages:write` | Write | `editor` | `POST /v1/pages`, `PATCH /v1/pages/:id` |
| `blocks:read` | Read | `viewer` | `GET /v1/pages/:id/blocks` |
| `blocks:write` | Write | `editor` | `PUT /v1/pages/:id/content`, `PATCH /v1/pages/:id/content` |
| `databases:read` | Read | `viewer` | `GET /v1/databases`, `GET /v1/databases/:id`, `POST /v1/databases/:id/query`, `GET /v1/rows/:id` |
| `databases:write` | Write | `editor` | `POST /v1/databases`, `POST /v1/databases/:id/rows`, `PATCH /v1/rows/:id`, `DELETE /v1/rows/:id`, `POST /v1/databases/:id/properties`, `PATCH /v1/databases/:id/properties/:propId` |
| `search:read` | Read | `viewer` | `GET /v1/search` |

**A write never hands back more than the key may read** (pen test 2026-12-18). A key that holds a write scope but not
the matching read scope gets identity and version metadata back from a write, never a title, a body, a cell or the
schema: `POST /v1/pages` (also on an idempotent replay) returns `{ "page": { "id", "parentId", "updatedAt" } }` and
`PATCH /v1/pages/:id` returns `{ "page": { "id", "updatedAt" } }` without `pages:read`; `PUT` and `PATCH
/v1/pages/:id/content` return `{ "block": { "id", "pageId", "version", "updatedAt" } }` without `blocks:read`; without
`databases:read`, `POST /v1/databases` (also on a replay) returns `{ "database": { "id", "pageId" } }`, `POST
/v1/databases/:id/properties` returns `{ "property": { "id", "databaseId", "type" } }`, row create and update return
`{ "row": { "id", "databaseId", "version", "updatedAt" } }`, and a cell value sent by property ID that does not fit its
property is 400 `invalid_input` "a value does not fit its property" (a reading key gets the property name and the
reason). Add the read scope to get the full object back.

**Page body text needs `blocks:read`** (security audit run-6, 2026-12-18). A `/v1` page object (`GET /v1/pages`,
`GET /v1/pages/:id`, and the `POST`/`PATCH /v1/pages` responses) carries `searchText`, the page body as plain text, only
when the key holds `blocks:read`; without it the field is left out and the rest of the page is unchanged.

**Nor does WHICH answer it gets tell it anything** (2026-12-18). Such a key could otherwise learn what it may not read by
comparing answers, so for it:

- **Row values keyed by property NAME are never refused.** A name that matches no property is skipped silently, and so
  is a name whose value does not fit its property (wrong type, a computed property such as a formula or rollup, a person
  who is not a member, a file or row that is not there), so "the name exists" and "it exists with another type" look the
  same as "no such name". The cost: **a mistyped name is dropped without an error for a write-only key**; check the row
  with a reading key, or send property IDs, which keep every error (ids cannot be guessed). A key with `databases:read`
  still gets `unknown property` and the detailed value errors. A row update that sent any value writes the row (its
  `version` moves) whether or not a value was kept, and the `Idempotency-Key` fingerprint of a row create uses `values`
  as sent, so a reused key answers the same whether its names exist or not. If a name addresses a property also sent by
  ID, the ID wins and the name is skipped.
- **A property name that is taken is stored numbered.** `POST /v1/databases/:id/properties` with a name (or a relation
  `backName`) already in use stores the first free "Name 2", "Name 3", ... instead of answering 409, and the response
  names no name. Two creates at once get different numbers. A key with `databases:read` still gets 409.
- **A rename and a formula property need `databases:read`.** `PATCH /v1/databases/:id/properties/:propId`, and `POST
  /v1/databases/:id/properties` with `type: "formula"`, answer 403 `read_scope_required` ("Renaming a property needs
  databases:read." / "A formula property needs databases:read.") to every such call, before anything is read: whether a
  rename is refused (a formula reads the property, the name is taken) and whether a formula is accepted describe the
  schema.
- **Page edits can only add at the start or the end.** `PATCH /v1/pages/:id/content` with `insert_after` and no anchor
  (end) or `afterIndex: -1` (start) works; every anchor that depends on the page (`afterHeading`, `afterIndex` 0 or more,
  `replace_section`) answers 403 `read_scope_required` "This edit needs blocks:read." before the page is read, so a page
  that exists or not, with the heading or without it, answers alike.
- **A write that changes nothing still writes.** `PUT /v1/pages/:id/content` with the document already stored, and
  `PATCH /v1/pages/:id` with the stored title or icon, write a version, a history entry and an audit row as a real change
  would, so the key cannot tell that its guess matched the page. Keys with the read scope, and the web app, keep the
  no-op.

## Error format

Every `/v1/*` error uses a stable JSON envelope:

```json
{
  "error": {
    "code": "insufficient_scope",
    "message": "Token requires the 'pages:write' scope.",
    "requestId": "9f8c2a1b-..."
  }
}
```

Common codes: `invalid_token` (401), `insufficient_scope` (403), `forbidden` (403), `read_scope_required` (403, a write that a key without the read scope may not make), `not_found` (404), `invalid_input` (400), `invalid_document` (400), `conflict` (409, includes `currentVersion` and `updatedAt`), `rate_limited` (429, includes `Retry-After` header), `unavailable` (503, includes `Retry-After` header: a query of a database's rows took longer than 5 s, or too many large ones were running; try again, or use fewer or simpler filters), `live_edits_not_saved` (503 with `Retry-After`: people are writing on the page and what they typed could not be saved first, so nothing was changed; send the same request again).

**Text and JSON that cannot be stored** (every route, `/v1` and MCP included). The NUL character (U+0000) is dropped from
what people paste or import: the fields `title`, `text`, `document`, `content` and `csv`. Anywhere else (names, comments,
property values, block `props`, the address, the query) it is a 400. Half an emoji (a lone surrogate, left when a text is
cut in the middle of one) is stored as U+FFFD. JSON nested more than 100 levels deep, or with more than 100000 objects and
arrays, counted from the outside of the request, is a 400; a document has its own limits (64 nodes deep, see below).

## Rate limits

- **Valid tokens:** 120 requests per minute per token (`429` with `Retry-After`).
- **Large pages:** a request of more than 1 MB is taken one at a time for each person, over all their tokens and browsers
  (`429 rate_limited` with `Retry-After`).
- **Invalid tokens:** Stricter per-IP brute-force cap (20 failed attempts per minute per IP).
- **The web app:** 300 requests a minute for each signed-in person, over all their browsers and addresses, and 300 for
  everybody else together who comes from one IPv4 address or IPv6 /64. Sign-in, renewal, codes, public links, uploads, the
  assistant and other heavy routes have tighter limits of their own (`apps/api/src/rate-limit.ts`).

## Renewing a sign-in (web app)

`POST /auth/refresh` takes a refresh token and gives a new pair. A client that got no answer may send the same token once
more within 10 seconds of the first time. A third time, later than that, or after one of the newer tokens has been used, the
token counts as stolen and every session of the account ends. If the newer token was ended on purpose (signed out, new
password, removed from a workspace), the answer is a 401 and nothing else ends. Only requests that reached the server count:
if two did and both answers got lost, the third ends the sessions. The web app repeats after 1 second and after 3 more; the
second repeat is there for requests that never reached the server, as while it restarts.

## Size limits

A page may take 8 MB (8,388,608 bytes) as JSON, and 8 MB as the live document that Jotbury makes of it; one beyond that is a 400
`invalid_document`. The routes that take a page (`PUT` and `PATCH /v1/pages/:id/content`, `POST /v1/databases/:id/rows`,
`POST /v1/pages/:id/suggestions`) read up to 17.7 MB, all others 1 MB; beyond that the answer is a 413.

## OpenAPI specification

Download the live OpenAPI 3.1 document without authentication:

```bash
curl https://jotbury.example.com/v1/openapi.json
```

## curl examples

### Check token and workspace

```bash
curl https://jotbury.example.com/v1/me \
  -H "Authorization: Bearer $JOTBURY_TOKEN"
```

### List top-level pages (with cursor pagination)

```bash
curl "https://jotbury.example.com/v1/pages?limit=25" \
  -H "Authorization: Bearer $JOTBURY_TOKEN"
```

Pass `nextCursor` as `&cursor=<nextCursor>` to fetch the next page of results.
Pages, blocks and rows come in the order the app shows. If somebody reorders the list while you read it, an item can come
twice; use its `id` to tell.

### Create a page

```bash
curl -X POST https://jotbury.example.com/v1/pages \
  -H "Authorization: Bearer $JOTBURY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "Weekly notes", "icon": null}'
```

### Update page document content (with optimistic version check)

```bash
curl -X PUT https://jotbury.example.com/v1/pages/<PAGE_ID>/content \
  -H "Authorization: Bearer $JOTBURY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "baseVersion": 1,
    "document": {
      "type": "doc",
      "content": [
        {
          "type": "paragraph",
          "content": [{ "type": "text", "text": "Updated from automation." }]
        }
      ]
    }
  }'
```

If another edit incremented the block version, Jotbury returns `409` with `error.currentVersion`. That includes text being typed
on the page at that moment: it is saved before your write is checked.

### Search the workspace

```bash
curl "https://jotbury.example.com/v1/search?q=roadmap&limit=10" \
  -H "Authorization: Bearer $JOTBURY_TOKEN"
```

### Query a database (with property name resolution)

```bash
curl -X POST https://jotbury.example.com/v1/databases/<DATABASE_ID>/query \
  -H "Authorization: Bearer $JOTBURY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "filter": { "property": "Last Edited", "op": "after", "value": "2026-12-01T00:00:00Z" },
    "sorts": [{ "property": "Name", "direction": "asc" }],
    "limit": 25
  }'
```

Each returned row includes `values` (keyed by property ID) and `properties` (keyed by property name). A row write by a key
without `databases:read` (`POST /v1/databases/:id/rows`, its idempotent replay, and `PATCH /v1/rows/:id`) returns only
`{ "row": { "id", "databaseId", "version", "updatedAt" } }`, never a title, an icon or a cell, so a write-only key cannot
read a row back through a write; a version conflict tells it `currentVersion` and `currentUpdatedAt` only. Row writes (`POST /v1/databases/:id/rows`, `PATCH /v1/rows/:id`) also accept property IDs or names in `values`, and `POST /v1/databases/:id/rows` honours `Idempotency-Key`. `DELETE /v1/rows/:id` moves the row to trash (soft delete) and cleans up any two-way relation links on linked rows. Row page bodies are read and updated through `/v1/pages/:id/blocks` and `/v1/pages/:id/content`. For page-scoped connections (`scope = "pages"`), writes reject omitted properties as well as `rollup` and `formula` keys (`403 out_of_scope`), `POST /v1/databases/:id/properties` refuses `relation`, `rollup`, and `formula` (`403 out_of_scope`), and databases with any omitted property also omit `formula` values and refuse filtering or sorting on them.

## Jobs: bodies, child pages, partial edits, schema, version checks

Added 2026-12-17 so server jobs can run against Jotbury. Every route below uses the same token, scope, rate limit, audit
and tenancy rules as its neighbours. A read-only key (`*:read` only) never writes. A write-only key (`*:write` only)
writes without reading. Page-scoped connections are held to their pages; `POST /v1/databases` and the property rename
are denied to them.

**Row with its page body, one call.** `POST /v1/databases/:id/rows` takes an optional `document` (Tiptap JSON object or
JSON string). Row and body are saved in one transaction: an invalid document returns 400 and no row is left behind.
With `Idempotency-Key`, a repeat returns the same row and does not write the body twice; the same key with another
title, values or document is a 409. The body is sanitised exactly as on `PUT /v1/pages/:id/content`. Needs
`databases:write` only. An existing row page's body is written with `PUT /v1/pages/:id/content` (the row id is the page id).

**Child pages under a row.** `POST /v1/pages` with `parentId` set to a row id creates a page under the row;
`GET /v1/pages?parentId=<row id>` lists a page's children. `POST /v1/pages` honours `Idempotency-Key` (1 to 64 chars;
same key and body returns the page already created, same key and a different body is 409), so a job can create a
transcript page exactly once. Without the header behaviour is unchanged.

**Edit part of a page body.** `PATCH /v1/pages/:id/content` (scope `blocks:write`), body is one of:

```json
{ "op": "replace_section", "heading": { "text": "Call notes", "level": 2, "occurrence": 0 },
  "until": { "text": "Next steps" }, "content": [ { "type": "paragraph", "content": [ { "type": "text", "text": "..." } ] } ],
  "baseVersion": 7 }
{ "op": "insert_after", "afterHeading": { "text": "Call notes" }, "content": [ ... ], "baseVersion": 7 }
{ "op": "insert_after", "afterIndex": 3, "content": [ ... ] }
```

`replace_section` replaces everything after the heading up to `until`, or up to the next heading of the same or a higher
level, or the end of the page. Both headings stay. `insert_after` inserts after the top-level block at `afterIndex`
(`-1` = first), or right after `afterHeading`; with neither it appends. Headings match by trimmed text (and `level`
when given); if the same text appears more than once, `occurrence` (zero-based) is required (400 `ambiguous_heading`),
a heading that is not found is 404 `heading_not_found`, and an `afterIndex` past the end is 400 `anchor_out_of_range`.
A key without `blocks:read` may only append (no anchor) or insert first (`afterIndex: -1`): every other anchor answers
403 `read_scope_required` before the page is read, so it cannot probe which headings exist or how many blocks the page
has. `content` must hold at least one block (an empty list is 400 `invalid_input`, checked before any anchor is
looked at; to clear a section, replace it with one empty paragraph `{ "type": "paragraph" }`). For a key with
`blocks:read`, an edit that leaves the document exactly as it was writes nothing (no new version). Blocks outside the range, and child pages (separate pages),
are not touched. `baseVersion` is the document block version from `GET /v1/pages/:id/blocks`; a mismatch is 409 with
`currentVersion` and nothing changes (a page with no document counts as version 0). Without it the edit applies to the
latest document. Locked pages follow the usual rule (owners and admins may write; tokens belong to owners and admins).
The response is `{ "block": ... }`: with `blocks:read` the full block (as `PUT` returns it); without it only
`{ "id", "pageId", "version", "updatedAt" }`, so a write-only key cannot read the page back through an edit. If the stored
document cannot be read as a document (not JSON, not a `doc` object) the edit is refused with 400 `invalid_document`
and the page is left as it was; fix it with a whole-document `PUT`. A document may be nested 64 nodes deep; one node
deeper, more than 136 JSON levels, or more than 100000 objects and arrays is 400 `invalid_document` on every route that
takes a document (`PUT` and `PATCH` content, `document` on row create, suggestions). An empty column counts as holding
one paragraph.

**Create a database and rename a property.** `POST /v1/databases` (`databases:write`, optional `Idempotency-Key`) takes
`{ name, icon?, description?, parentId? }` and returns the database with its title property. `PATCH
/v1/databases/:id/properties/:propId` takes `{ "name": "New name" }` only (no type changes). Both are refused with
`423 locked` after "Lock database" for property changes (rename and add property); creating a database is not affected.
A property that a formula reads cannot be renamed (400), a duplicate name is 409. The rename needs `databases:read` as
well as `databases:write` (403 `read_scope_required` otherwise, see the scopes section) and returns the property with
`databaseId`, `name`, `type`, `config`, `position` and `createdAt`.

**Row version check (opt-in).** Every row now carries `version`, a whole number that goes up by one for every committed
change to the row, whatever made it: a write to its values or title, a change made from another database through a
two-way relation, a recomputed formula. `PATCH /v1/rows/:id` takes an optional `expectedVersion` (the `version` you last
read, or the one the previous write returned). If the row changed since, the answer is 409 `conflict` with
`currentVersion` and `currentUpdatedAt`, and nothing is written. Concurrent writers holding the same version: exactly one
succeeds. Prefer this over `expectedUpdatedAt`, which still works as before but compares the clock only (two changes in the
same millisecond, or a write that started before another finished, can leave the time unchanged). Both may be sent; each is
checked. Without either field, the last write wins, as before.

**Over MCP too.** The same features are MCP tools on `/mcp`: `edit_page_section` (start or end of a page only),
`create_database`, `create_row` (`document`, `idempotencyKey`) and `update_row` (`expectedVersion`); there is no MCP
rename, since an MCP write key never holds `databases:read`. They call the same
service functions with the same scopes and connection rules; see `docs/MCP.md`, "Job tools".

**Webhooks carry identifiers only.** A `row.created`, `row.updated` or `row.deleted` payload is `{ event, workspaceId,
timestamp, actorId, targetType: "row", targetId, auditId, databaseId }`. `databaseId` (since 2026-12-18) is the database
the row belongs to, also for a deleted row; it is `null` only if Jotbury cannot tell (a row hard-deleted together with its
database). Events that are not row events have no `databaseId` key. A payload does not say which property changed or
hold any value, old or new; fetch the row with `GET /v1/rows/:id` (or poll `POST /v1/databases/:id/query` with a
`last_edited_time` filter).

**Webhook database filter (optional).** `POST /workspaces/:id/webhooks` and `PATCH /webhooks/:id` (session API, workspace
owners and admins) take `databaseIds`: up to 50 unique database ids. When the list is non-empty, row events are delivered
only for rows of those databases; other events (`page.create`, comments, members, ...) are not affected. An empty list,
or leaving the field out on create, means no filter (every webhook created before this change has none). `PATCH` with
`"databaseIds": []` clears it. Each id must be a database of the webhook's workspace that the caller can read and that is
not in the trash; otherwise the answer is 400 `{ "error": "invalid input", "issues": [{ "path": ["databaseIds"], ... }] }`,
the same for an unknown id, a database in another workspace and one the caller cannot see. Webhook reads (list, PATCH,
rotate-secret answers) return in `databaseIds` only the filter ids the caller can read now, and `hiddenDatabaseCount`, the
number of the others (so a non-empty filter always shows). A `PATCH` that leaves `databaseIds` out keeps every id. While
ids are hidden from the caller, the only `PATCH` allowed is exactly `{ "enabled": false }`; any other (a new filter, url or
events, or `enabled: true`) is refused with the same 400 shape, so an admin can neither drop nor learn a database it
cannot read, nor redirect its row events, but can always switch the webhook off. The same holds for a teamspace: events of a teamspace page are delivered when the webhook's creator (still a workspace member) is in that teamspace, so an owner or admin who is not the creator, while the creator is in any teamspace of the workspace the caller is not in, may also only `PATCH` exactly `{ "enabled": false }` (or delete the webhook); any other `PATCH` gets 400 `{ "error": "invalid input", "issues": [{ "path": [], "message": "... (you may disable it)" }] }`, the same answer however many teamspaces are involved, naming none. Jotbury records who last set a webhook's url
(on create, on a url change and when someone turns the webhook back on). When the creator is later added to a teamspace
that this person is not in, the creator's webhook is disabled, with `disabledReason` saying so (naming no teamspace);
the creator turns it back on with `PATCH { "enabled": true }`, which records them as the url's setter (security audit
run-6). In delivery history
(`GET /webhooks/:id/deliveries`) `payload.targetId`, `payload.auditId` and (row events) `payload.databaseId` are `null`
when the caller cannot read the page, row, database or comment the event is about (page, comment, share and row events
alike). Webhooks are not part of the `/v1` API or MCP, so they are not in the OpenAPI document.

**Ids of content you cannot read are never shown, to anyone, in the delivery history or the audit log** (pen test
L-1, 2026-12-20). In delivery history each id of a payload (`targetId`, `databaseId`) is `null` only if the caller cannot
read what it names, and `auditId` is `null` when any id of the event is hidden. `GET /workspaces/:id/audit` and
`GET /workspaces/:id/audit/export.csv` (workspace owners and admins) list every entry, and redact each id on its own:
`targetId` is `null` when the caller cannot read the page, row, database (or its property or view) or comment it names,
and in `meta` an id of a page or database the caller cannot read (`pageId`, `parentId`, `sourcePageId`, `duplicatedFrom`,
`databaseId`, each element of `pageIds`) is removed, together with the ids that exist only for that content (`blockId`,
`grantId`, `shareId`, `versionId`, `suggestionId`, property ids). Ids the caller can read, and meta that holds no
content id (counts, flags, roles), stay; so do `action`, `actorUserId`, `actorName`, `actorKind`, `targetType`,
`requestId` and `createdAt`. A property, view, file or image target that names no database or page cannot be checked and
is hidden. The audit row's own `id` and the page cursors are not content ids and are always shown. A caller who can read the content gets every id. Readability is decided by the caller's own page rules (private pages,
teamspaces), looked up once per page of results, and an id that no longer resolves (hard-deleted content) is hidden too.

**Known limits, accepted by the owner (2026-12-20).** (1) A workspace owner or admin can add a webhook's creator to a
teamspace, or add themselves to it, so admins can come to see that teamspace's event ids; admins may see them, and the
webhook is still disabled whenever its creator joins a teamspace the url's setter is not in (security audit run-6,
`jotbury.webhooks.creator-teamspace-join-after-foreign-url`). (2) Link-preview images are stored once per instance, named
by the hash of their bytes, so a member who already holds an image's exact bytes can learn whether anyone on the instance
previewed a page with that image; no workspace, page or user is revealed (run-6, `jotbury.linkpreview.image-store-cross-tenant-oracle`).

**Known limits of live editing, accepted by the owner (2026-12-21).** Neither saves forbidden content or shows data to
someone who may not read it. (1) Five edits refused at a size limit within 10 minutes suspend an account from that page's
live editing for 10 minutes (no ban, no audit row). Someone who fills a text run to its limit can therefore cause this
for an honest editor whose client keeps retrying a refused edit. (2) The record of who sent content that is still waiting
for a missing part is capped per page, and records of people who left are dropped first. Several editor accounts working
together can push out one of them, so a later rejection of that content names and bans nobody. The content is still
refused.

**Value encodings** (written value equals read value, proven in `apps/api/test/job-api.test.ts`): text, url, email, phone
are strings; number is a number; checkbox is a boolean; select and status take an option id; multi_select takes an array
of option ids; date is `{ "start": "2026-12-17" }` or `{ "start": "...T09:30:00-05:00", "end": "..." }` (date-only or
date-time; end optional); relation takes an array of row ids of the target database; person takes an array of user ids.
`null` clears a value (lists read back as `[]`).

**A rollup with the function `show_unique` (since 2026-12-26)** reads back as a list: the distinct values of a column in the
linked rows, in the order of the links, without the empty ones. Numbers are numbers, dates and times are
`{ "start": "...", "end": "..." }`, everything else is text: option names, names of people, file names, titles of linked
rows. A cell ends after 10,000 characters, without a sign. A page-scoped connection does not get such a rollup over a
relation or a formula, because these can read a table outside its pages.

**Links to rows you cannot read (since 2026-12-22).** A relation cell lists only the linked rows the key's user can read.
Other links are left out without a sign: rollups, formulas, filters, footers and exports treat them as absent. Writing a
relation replaces the links that user can read; links they cannot read are kept, also when you send `[]` or `null`. So
what you write is what you read back, but not always all that is stored. A row id that does not exist and one the user
cannot read get the same 400. If the user can read a linked row but not its database, changing that link in a two-way
relation is a 400, because the other side could not be updated; sending the list back unchanged is accepted. The same holds
for a linked row that the user can read but not edit (read-only for them, or locked): its two-way link can be neither
added nor removed (`this relation is two-way, and a row whose links would change with it is locked or read-only for you`),
while the other links of the cell can. Deleting such a row's partner works; that one link stays, as links to any row in the
trash do. Deleting a two-way relation property in the app deletes its other side too; where the other database cannot be
read, the property there stays and goes on as a one-way relation, with its links.

Two limits of this, both on purpose. What the user can read is decided when you write, not when you read: a linked row that
was shared with them in between counts as one you left out, and its link is removed (read the row again before you write a
list that you read long ago). And when a row is deleted, a row it was linked to that the user cannot read keeps its link:
to a row in the trash at first, and to nothing once that is deleted for good.

A row in the trash still exists: links to it stay, and restoring it brings them back. A link to a row that was deleted for
good is not shown and counts for nothing in formulas and filters; the next write of that relation drops it.

**Filters and sorts on a formula that reads a relation or a rollup (since 2026-12-22)** use the value the key's user sees
in the cell, worked out when you ask, so a filter returns exactly the rows whose cell matches it. This takes longer than
other filters: about 0.2 s per 1,000 rows of the database, for every page of the answer. In a database of more than 50,000
rows it is a 400 that names the property (`cannot filter or sort by "Total": it is a formula that reads a relation or a
rollup, and this database has more than 50000 rows`), and also when the values of the formula are longer than 16 million
characters taken together. Other filters and sorts have no such limits. Only a few of these requests run at once, two for one
user; the others wait for their turn, for about a minute at most, and are then answered with `unavailable` (503). Ask for one page after
the other, not for many at the same time.

## Inbound hooks: signing a request to `POST /hooks/:connectionId`

A connection's inbound hook takes a JSON body (`{ "action": "create" | "append", ... }`) and three headers:
`X-Jotbury-Timestamp` (Unix seconds, within 5 minutes of the server clock), `X-Jotbury-Delivery` (your id for this event,
1-128 characters of `A-Z a-z 0-9 . _ -`) and `X-Jotbury-Signature` (`sha256=<lower-case hex>`). The key is the
connection's signing secret, shown once when the connection is created or rotated; the body is the exact bytes sent.

- **v2 (use this):** `sha256=` + HMAC-SHA256(secret, `<timestamp>.<deliveryId>.<body>`). The delivery id is signed, so
  it alone identifies the event: resending the same id is refused as a replay (409), changing the id breaks the
  signature (401), and two different events whose bodies are identical and sent in the same second are both accepted
  as long as their delivery ids differ.
- **v1 (still accepted, for older senders):** `sha256=` + HMAC-SHA256(secret, `<timestamp>.<body>`). The delivery id is
  not signed, so Jotbury records both the id and the signature (the signature first, so a replayed request records no
  id), and a repeat of either is a replay (409). v1 and v2 delivery ids are recorded apart. Side effect:
  two events with the same body in the same second count as one, and the second is refused. Switch to v2 to avoid it.

The server tries v2 first, then v1, both compared in constant time. Replay records are kept for 10 minutes.

A delivery is recorded together with the change it makes. After an error (for example 503, try again in a moment) or
when no answer arrives, send exactly the same request again while its timestamp is valid: if the first one was not
written, this one is; if it was, the answer is 409 and nothing is written twice. While a delivery is being written, up to
three copies of it wait for how that ends; any more are answered 503 with `Retry-After` at once.

A hook is accepted only while its connection is enabled and the connection's API token is live. A forgot-password reset,
the forced first-login password change and the operator reset script end the account's API tokens and disable its
connections in the same transaction (security audit run-6), so a signing secret saved before the reset stops working
(401). Turning the connection back on is not enough: its creator rotates it (`POST /connections/:id/rotate`), which
issues a new token and a new signing secret. A voluntary password change keeps tokens and connections (WH-13 decision).

## n8n HTTP Request node settings

1. Add an **HTTP Request** node.
2. **Authentication:** choose **Generic Credential Type** -> **Header Auth**.
3. Create a Header Auth credential:
   - **Name:** `Authorization`
   - **Value:** `Bearer jotbury_pat_<your-token>`
4. **URL:** e.g. `https://jotbury.example.com/v1/pages` (or `/v1/search`, `/v1/pages/{{ $json.pageId }}/content`).
5. **Send Body (for POST/PATCH/PUT):** enable **Body Content Type: JSON** and pass the request JSON.
6. Keep token scopes minimal (e.g. `pages:read` + `search:read` for read-only workflows).

## Web-session sign-out (not part of v1)

`POST /auth/logout` `{ refreshToken, inMs? }` ends the whole session of that token, on every tab. It answers `{ "ok": true }` for every token, also an unknown one.
With `inMs` (a whole number from 0 to 5000) the session works as before for so many ms and is ended by the server then, whatever becomes of the browser. A second request never puts that off; one without `inMs` ends it at once.

## Web-session invite routes (not part of v1)

These routes serve the web app's sign-in session (JWT from `/auth/login`); an API token cannot call them, and they
are not in the v1 OpenAPI document. Listed here because they carry invite security rules (gap 9, 2026-12-18).

| Route | Who | Answer |
|---|---|---|
| `GET /invites/:token/preview` | anyone (30/min per IPv4 address or IPv6 /64) | Masked invite summary. Identical in shape whether or not the address has an account; never says which. 404 for an unknown, used, declined or expired token. |
| `GET /invites/:token/for-me` | signed in (30/min per IPv4 address or IPv6 /64) | `{ "match": true \| false }`: whether the live invite is for the signed-in account (email compared case-insensitively, as at login). Never the invite email. 404 as for the preview. An `account` invite (it creates a new account) is never a match. |
| `POST /invites/accept` `{ token }` | signed in | Joins the workspace with the invited role when the account email matches the invite. |
| `POST /guest-invites/accept` `{ token }` | signed in, `JOTBURY_GUESTS=1` | Accepts a guest page invite for the matching account; answers `{ pageId }`. |
| `GET /notifications` | signed in | `{ items, unreadCount, invites }`. `invites` lists the caller's live invites (workspace invites, and guest page invites while guests are on) to an address that already had an account: `{ id, kind: "workspace" \| "guest", workspaceName, role, pageTitle, inviter: { name }, createdAt }`. No token, no email. `items` and `unreadCount` are unchanged and never include invites. |
| `POST /notifications/:id/accept` | signed in (30/min per person) | Accepts the invite behind the caller's own invite notification through the same path as the token routes: `{ "kind": "workspace", "workspaceId" }` or `{ "kind": "guest", "pageId" }`. |
| `POST /notifications/:id/decline` | signed in (30/min per person) | `{ "ok": true }`. The invite is marked declined for good (accept, register, preview, resend and for-me treat its token as invalid), its notification is removed, and an `invite.decline` audit row is written to the inviting workspace. Members lists the invite with `status: "declined"` until it expires or is revoked. |

Any notification id that is not the caller's own live invite notification (another account's, an invite id, a
declined, accepted, revoked or expired one, an unknown id) gets the same `404 { "error": "not found" }`.

A member who is removed from a workspace, or leaves it, takes every pending invite they created there with them:
workspace invites as well as guest invites are deleted, so their links stop working (security audit run-6).

The invite email sent to an address that already has an account links to `/invite/<token>?signin=1`, so the page opens
on "Sign in to join"; only that mailbox gets the hint. The link returned to the inviter stays `/invite/<token>`.

## Who can move a page, and where (web-session routes, not part of v1)

`GET /pages` and `GET /pages/:id` carry two extra booleans per page (2026-12-22), computed for the caller by the rules the
move routes enforce (`apps/api/src/pages/move-rights.ts`; every row below is confirmed by real moves in
`apps/api/test/move-rights.test.ts`). A client that ignores them keeps working; `/v1` and MCP do not have them.

- `canMoveSpace`: `PATCH /pages/:id/move-space` accepts this page, at least for `workspace`.
- `canMoveTree`: `PATCH /pages/:id` accepts `parentId`, `beforeId`, `afterId` for this page inside its own space, and other
  pages of that space can be moved under it.

`GET /pages/:id/move-targets` answers `{ "workspace": boolean, "private": boolean, "teamspaceIds": string[] }`: the spaces
`move-space` accepts for this page from the caller (`teamspaceIds` names only teamspaces the caller is a member of). A page
the caller cannot see is `404`, like an unknown one. When `private` is true there is also `losesAccess`:
`{ "guests": string[], "invites": string[] }`, who would lose the page or a page inside it by a move to private: the names of
guests and the masked addresses of open guest invites, everybody once. Nobody else is told (2026-12-22).

**A page that is made private loses its guests** (2026-12-22). `PATCH /pages/:id/move-space` with `visibility: "private"`
removes, in the same transaction, the guest grants and the open guest invites of every page that becomes private: the page
and all pages inside it, database rows and the trash included. A page inside it that is private already keeps its guests,
they were invited to a private page. The answer says how many people that were: `guestsRemoved` and `invitesRemoved` (both 0
for any other move). Their live sessions on these pages end at once; what they had typed is saved before. An invite accepted,
sent or a guest added in the same moment either comes first and is removed with the others, or is refused (`404` for the
invite, `409` or `403` for whoever invites or adds). Words typed live that cannot be saved do not stop the move: they stay in
the live page and are saved from there as soon as that is possible. The audit log has one entry `page.grant_remove` for each
page (`event: "guest.removed_by_private"`, `guestCount`, `inviteCount`, `granteeIds`, `inviteIds`; at most 20 ids in one
entry, then another follows). Moving the page back brings nobody back; a new invite to the private page works as before.
Members with a grant of their own and public links are not touched: both keep working on a private page. No other route, API
key or MCP tool makes an existing page private.

| Page | Who | To another space | Inside its space (under a page, reorder) |
|---|---|---|---|
| Workspace | its creator (editor or above) | workspace, private, teamspaces they write in | yes |
| Workspace | workspace owner or admin | workspace, teamspaces they are a member of | yes |
| Workspace | another editor | no | yes |
| Teamspace | its creator, while an owner or editor of the teamspace | workspace, private, teamspaces they write in | yes |
| Teamspace | workspace owner or admin who is a member of it; an owner of the teamspace | workspace, teamspaces they write in (owner or admin: are a member of) | yes |
| Teamspace | another editor of the teamspace | no | yes |
| Teamspace | commenter or viewer of the teamspace, its creator included | no | no |
| Private | its creator | workspace, private, teamspaces they write in | yes |
| Teamspace, shared with someone outside it | workspace owner or admin with an `editor` grant | workspace, teamspaces they are a member of | no |
| Private, shared with a member | `editor` grant | no | yes (a new parent must be a private page they can write) |
| any | workspace commenter or viewer; `viewer` or `commenter` grant; guest | no | no |

On top of that: a locked page is moved, and takes sub-pages, only by a workspace owner or admin; a page with a locked page
anywhere inside it (sub-pages, database rows, trash) leaves its space only by them; `private` needs every page inside to be
the creator's own; a page holding someone else's private page that the caller can edit does not change space; a database
row changes space only. A refused move answers `403`.

A move that had to wait for another save is decided again when its turn comes, so a role taken away or a page locked in the
meantime is a `403` (`404` when the page is no longer theirs to see). If something changes even after that, `move-space` answers
`409` with `the page changed while it was being moved; reload and try again`. So does `PATCH /pages/:id` with only `beforeId` or
`afterId` when the page is under another parent by then, and `POST /pages/:id/duplicate` when its page is. A refused move changes
nothing. `DELETE /pages/:id/permanent` answers its usual `409` for a page that was restored while it waited.

A page never goes under itself or under anything inside it, however deep, and that includes the rows of a database on it and
their sub-pages (2026-12-22): `422 Cannot move a page into its own subtree.` When only pages the caller cannot see make it so,
the answer is the plain `403 forbidden` of any page they may not use. The database itself refuses it too (`page_loop_guard` in
`apps/api/prisma/rls.sql`), whatever writes.

## Page access grants (web-session routes, not part of v1)

A page grant has one of three levels: `viewer`, `commenter`, `editor`. `editor` is the top level and allows
**editing only**. On a **private** page, managing its sharing and moving it to another space stay with the page's
creator (security audit run-6, decided 2026-12-20). On a page or table of a **teamspace**, sharing stays with the owners and
editors of the teamspace and with owners and admins of the workspace (decided 2026-12-30):

| Route | Private page, caller holds an `editor` grant | Private page, caller is its creator | Teamspace page, caller from outside holds an `editor` grant | Other pages that are not private |
|---|---|---|---|---|
| `GET /pages/:id/access` | `canManage: false`, no link or grants listed | full view | like a private page; workspace owner or admin: full view | unchanged (workspace editor+ who can write the page) |
| `PUT /pages/:id/access/grants`, `DELETE /pages/:id/access/grants/:userId` | 403 | allowed | 403; workspace owner or admin: allowed | unchanged |
| `POST`, `PATCH`, `DELETE /pages/:id/share` (public link) | 403 | allowed | 403; workspace owner or admin: allowed | unchanged |
| `POST /pages/:id/guests`, `DELETE /pages/:id/guest-invites/:inviteId` | 403 | allowed | 403; workspace owner or admin: allowed | unchanged |
| `PATCH /pages/:id/move-space` | 403 | allowed | unchanged | unchanged |

On a single row of a teamspace table, a workspace owner or admin from outside needs the `editor` grant on that row itself.
Editing the page (title, content, comments, child pages) still works for an `editor` grantee. A pending guest invite
whose inviter loses these rights is refused at acceptance, as before.
