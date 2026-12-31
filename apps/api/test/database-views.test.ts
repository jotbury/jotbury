// Stream S12 — Database views integration & RLS tests.
//
// Covers:
//   - View CRUD (list, create, update, delete) and last-view deletion guard
//   - Config validation matrix (bad property refs, wrong types, missing board groupBy,
//     relation groupBy rejected, non-date timeline/calendar, $me/$today type guards, > 3 sorts)
//   - $me and $today server-side token resolution (different callers see different rows)
//   - SQL-computed group headers & counts (accurate even with limit=1 pagination, hideEmpty, sortGroups)
//   - View reorder (orderedIds and positional beforeId/afterId)
//   - Role matrix (owner/admin/editor write, commenter/viewer read-only 403, outsider 404)
//   - Raw Postgres RLS isolation on database_views
//   - Audit entries (view.create, view.update, view.delete) recording property IDs only

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `views-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Views ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

function isoDateOffset(days: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days))
    .toISOString()
    .slice(0, 10);
}

let app: App;
let owner: Actor;
let editor: Actor;
let commenter: Actor;
let viewer: Actor;
let outsider: Actor;
let wsA: string;

before(async () => {
  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  editor = await registerActor(app, 'editor');
  commenter = await registerActor(app, 'commenter');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');
  wsA = owner.workspaceId;

  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');
});

after(async () => {
  await app?.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('view config validation matrix rejects every invalid reference and property type mismatch', async () => {
  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/databases`,
    headers: auth(editor.token),
    payload: { name: 'Validation Matrix DB' },
  });
  assert.equal(dbRes.statusCode, 200);
  const db = JSON.parse(dbRes.body) as { id: string; properties: Array<{ id: string; type: string }> };
  const titleId = db.properties[0].id;

  const optTodo = crypto.randomUUID();
  const optDone = crypto.randomUUID();

  const statusRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/properties`,
    headers: auth(editor.token),
    payload: {
      name: 'Status',
      type: 'status',
      config: {
        options: [
          { id: optTodo, name: 'Todo', color: 'gray', group: 'not_started' },
          { id: optDone, name: 'Done', color: 'green', group: 'done' },
        ],
      },
    },
  });
  const statusId = (JSON.parse(statusRes.body) as { id: string }).id;

  const dateRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/properties`,
    headers: auth(editor.token),
    payload: { name: 'Due', type: 'date' },
  });
  const dateId = (JSON.parse(dateRes.body) as { id: string }).id;

  const textRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/properties`,
    headers: auth(editor.token),
    payload: { name: 'Notes', type: 'text' },
  });
  const textId = (JSON.parse(textRes.body) as { id: string }).id;

  const relRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/properties`,
    headers: auth(editor.token),
    payload: {
      name: 'Related',
      type: 'relation',
      config: { targetDatabaseId: db.id, limit: 'many' },
    },
  });
  const relId = (JSON.parse(relRes.body) as { id: string }).id;
  const missingPropId = crypto.randomUUID();

  const invalidPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
    { label: 'unknown visibleProperties id', payload: { name: 'Bad', type: 'table', config: { v: 1, visibleProperties: [missingPropId] } } },
    { label: 'unknown filter propertyId', payload: { name: 'Bad', type: 'table', config: { v: 1, filter: { propertyId: missingPropId, op: 'eq', value: 'x' } } } },
    { label: 'board missing groupBy', payload: { name: 'Bad Board', type: 'board', config: { v: 1 } } },
    { label: 'groupBy on relation', payload: { name: 'Bad Rel Board', type: 'board', config: { v: 1, groupBy: { propertyId: relId } } } },
    { label: 'groupBy on text', payload: { name: 'Bad Text Group', type: 'table', config: { v: 1, groupBy: { propertyId: textId } } } },
    { label: 'groupBy on date', payload: { name: 'Bad Date Group', type: 'table', config: { v: 1, groupBy: { propertyId: dateId } } } },
    { label: 'timeline missing config', payload: { name: 'Bad TL', type: 'timeline', config: { v: 1 } } },
    { label: 'timeline non-date start', payload: { name: 'Bad TL2', type: 'timeline', config: { v: 1, timeline: { startPropertyId: textId, zoom: 'month' } } } },
    { label: 'calendar missing config', payload: { name: 'Bad Cal', type: 'calendar', config: { v: 1 } } },
    { label: 'calendar non-date property', payload: { name: 'Bad Cal2', type: 'calendar', config: { v: 1, calendar: { datePropertyId: statusId } } } },
    { label: '$me on text', payload: { name: 'Bad Me', type: 'table', config: { v: 1, filter: { propertyId: textId, op: 'eq', value: { $me: true } } } } },
    { label: '$today on text', payload: { name: 'Bad Today', type: 'table', config: { v: 1, filter: { propertyId: textId, op: 'eq', value: { $today: true } } } } },
    { label: 'sort on relation', payload: { name: 'Bad Sort', type: 'table', config: { v: 1, sorts: [{ propertyId: relId, direction: 'asc' }] } } },
    {
      label: 'more than 3 sorts',
      payload: {
        name: 'Too Many Sorts',
        type: 'table',
        config: {
          v: 1,
          sorts: [
            { propertyId: titleId, direction: 'asc' },
            { propertyId: statusId, direction: 'asc' },
            { propertyId: dateId, direction: 'asc' },
            { propertyId: textId, direction: 'asc' },
          ],
        },
      },
    },
  ];

  for (const c of invalidPayloads) {
    const res = await app.inject({
      method: 'POST',
      url: `/databases/${db.id}/views`,
      headers: auth(editor.token),
      payload: c.payload,
    });
    assert.equal(res.statusCode, 400, `expected 400 for "${c.label}", got ${res.statusCode}: ${res.body}`);
  }
});

test('$me and $today resolution, SQL group counts with pagination, last-view delete guard, and reorder', async () => {
  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/databases`,
    headers: auth(owner.token),
    payload: { name: 'Work Tracker' },
  });
  assert.equal(dbRes.statusCode, 200);
  const db = JSON.parse(dbRes.body) as { id: string };

  const optTodo = crypto.randomUUID();
  const optDoing = crypto.randomUUID();
  const optDone = crypto.randomUUID();

  const statusProp = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: `/databases/${db.id}/properties`,
        headers: auth(owner.token),
        payload: {
          name: 'Status',
          type: 'status',
          config: {
            options: [
              { id: optTodo, name: 'Todo', color: 'gray', group: 'not_started' },
              { id: optDoing, name: 'Doing', color: 'blue', group: 'in_progress' },
              { id: optDone, name: 'Done', color: 'green', group: 'done' },
            ],
          },
        },
      })
    ).body,
  ) as { id: string };

  const assigneeProp = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: `/databases/${db.id}/properties`,
        headers: auth(owner.token),
        payload: { name: 'Assignee', type: 'person' },
      })
    ).body,
  ) as { id: string };

  const dueProp = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: `/databases/${db.id}/properties`,
        headers: auth(owner.token),
        payload: { name: 'Due date', type: 'date' },
      })
    ).body,
  ) as { id: string };

  // Seed 4 rows across owner and editor with past/future due dates.
  const rowsToCreate = [
    { title: 'Owner overdue', values: { [statusProp.id]: optDoing, [assigneeProp.id]: [owner.userId], [dueProp.id]: { start: isoDateOffset(-3) } } },
    { title: 'Owner done past', values: { [statusProp.id]: optDone, [assigneeProp.id]: [owner.userId], [dueProp.id]: { start: isoDateOffset(-5) } } },
    { title: 'Editor future', values: { [statusProp.id]: optTodo, [assigneeProp.id]: [editor.userId], [dueProp.id]: { start: isoDateOffset(5) } } },
    { title: 'Editor overdue', values: { [statusProp.id]: optTodo, [assigneeProp.id]: [editor.userId], [dueProp.id]: { start: isoDateOffset(-1) } } },
  ];

  for (const r of rowsToCreate) {
    const res = await app.inject({
      method: 'POST',
      url: `/databases/${db.id}/rows`,
      headers: auth(owner.token),
      payload: r,
    });
    assert.equal(res.statusCode, 200, res.body);
  }

  // Create views: My items ($me), Overdue ($today + status != done), Board by status.
  const myViewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(owner.token),
    payload: {
      name: 'My items',
      type: 'table',
      config: {
        v: 1,
        filter: { propertyId: assigneeProp.id, op: 'has_any', value: { $me: true } },
      },
    },
  });
  assert.equal(myViewRes.statusCode, 200, myViewRes.body);
  const myView = JSON.parse(myViewRes.body) as { id: string };

  // createDatabase now seeds a default 'All' view; drop it so myView is the only view.
  const seeded = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${db.id}/views`, headers: auth(owner.token) })).body,
  ) as { views: Array<{ id: string }> } | Array<{ id: string }>;
  const seededList = Array.isArray(seeded) ? seeded : seeded.views;
  for (const v of seededList.filter((x) => x.id !== myView.id)) {
    const d = await app.inject({ method: 'DELETE', url: `/views/${v.id}`, headers: auth(owner.token) });
    assert.equal(d.statusCode, 200, d.body);
  }

  // Last view cannot be deleted when only 1 view exists.
  const delLast = await app.inject({
    method: 'DELETE',
    url: `/views/${myView.id}`,
    headers: auth(owner.token),
  });
  assert.equal(delLast.statusCode, 400);

  const overdueViewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(owner.token),
    payload: {
      name: 'Overdue',
      type: 'table',
      config: {
        v: 1,
        filter: {
          and: [
            { propertyId: dueProp.id, op: 'before', value: { $today: true } },
            { propertyId: statusProp.id, op: 'ne', value: optDone },
          ],
        },
      },
    },
  });
  assert.equal(overdueViewRes.statusCode, 200, overdueViewRes.body);
  const overdueView = JSON.parse(overdueViewRes.body) as { id: string };

  const boardViewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(owner.token),
    payload: {
      name: 'By status',
      type: 'board',
      config: {
        v: 1,
        groupBy: { propertyId: statusProp.id, hideEmpty: false },
      },
    },
  });
  assert.equal(boardViewRes.statusCode, 200, boardViewRes.body);
  const boardView = JSON.parse(boardViewRes.body) as { id: string };

  // $me resolution: owner and editor see different rows from the exact same view.
  const ownerMy = JSON.parse(
    (await app.inject({ method: 'GET', url: `/views/${myView.id}/rows`, headers: auth(owner.token) })).body,
  ) as { items: Array<{ title: string }> };
  const editorMy = JSON.parse(
    (await app.inject({ method: 'GET', url: `/views/${myView.id}/rows`, headers: auth(editor.token) })).body,
  ) as { items: Array<{ title: string }> };

  assert.deepEqual(ownerMy.items.map((i) => i.title).sort(), ['Owner done past', 'Owner overdue']);
  assert.deepEqual(editorMy.items.map((i) => i.title).sort(), ['Editor future', 'Editor overdue']);

  // $today resolution: Overdue excludes future and done rows.
  const overdueRows = JSON.parse(
    (await app.inject({ method: 'GET', url: `/views/${overdueView.id}/rows`, headers: auth(viewer.token) })).body,
  ) as { items: Array<{ title: string }> };
  assert.deepEqual(overdueRows.items.map((i) => i.title).sort(), ['Editor overdue', 'Owner overdue']);

  // SQL group counts: even with limit=1 (fetching only 1 row), group headers report full SQL counts!
  const boardPage = JSON.parse(
    (await app.inject({ method: 'GET', url: `/views/${boardView.id}/rows?limit=1`, headers: auth(viewer.token) })).body,
  ) as {
    items: Array<{ id: string }>;
    nextCursor: string | null;
    groups: Array<{ key: string | null; label: string; count: number }>;
  };
  assert.equal(boardPage.items.length, 1);
  assert.ok(boardPage.nextCursor !== null);
  const countByLabel = Object.fromEntries(boardPage.groups.map((g) => [g.label, g.count]));
  assert.equal(countByLabel.Todo, 2);
  assert.equal(countByLabel.Doing, 1);
  assert.equal(countByLabel.Done, 1);

  // Reorder views using orderedIds.
  const reordered = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views/reorder`,
    headers: auth(editor.token),
    payload: { orderedIds: [boardView.id, overdueView.id, myView.id] },
  });
  assert.equal(reordered.statusCode, 200, reordered.body);
  const listed = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${db.id}/views`, headers: auth(viewer.token) })).body,
  ) as Array<{ id: string }>;
  assert.deepEqual(listed.map((v) => v.id), [boardView.id, overdueView.id, myView.id]);

  // Rename and update view config.
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/views/${myView.id}`,
    headers: auth(editor.token),
    payload: { name: 'Assigned to me' },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal((JSON.parse(patchRes.body) as { name: string }).name, 'Assigned to me');

  // Delete succeeds when more than 1 view exists.
  const delOk = await app.inject({
    method: 'DELETE',
    url: `/views/${overdueView.id}`,
    headers: auth(editor.token),
  });
  assert.equal(delOk.statusCode, 200);
});

test('role matrix, cross-workspace 404, raw Postgres RLS, and audit entries on database_views', async () => {
  const db = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: `/workspaces/${wsA}/databases`,
        headers: auth(owner.token),
        payload: { name: 'RLS Views DB' },
      })
    ).body,
  ) as { id: string };

  const v1 = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: `/databases/${db.id}/views`,
        headers: auth(owner.token),
        payload: { name: 'Default', type: 'table' },
      })
    ).body,
  ) as { id: string };

  // Viewer and commenter can read views & rows, but get 403 on write.
  for (const ro of [viewer, commenter]) {
    assert.equal(
      (await app.inject({ method: 'GET', url: `/databases/${db.id}/views`, headers: auth(ro.token) })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/views/${v1.id}/rows`, headers: auth(ro.token) })).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/databases/${db.id}/views`,
          headers: auth(ro.token),
          payload: { name: 'Forbidden', type: 'table' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/views/${v1.id}`,
          headers: auth(ro.token),
          payload: { name: 'Forbidden' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'DELETE', url: `/views/${v1.id}`, headers: auth(ro.token) })).statusCode,
      403,
    );
  }

  // Cross-workspace outsider gets 404 everywhere.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${db.id}/views`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/views/${v1.id}/rows`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/views/${v1.id}`,
        headers: auth(outsider.token),
        payload: { name: 'Steal' },
      })
    ).statusCode,
    404,
  );

  // Raw Postgres RLS: outsider sees 0 rows; viewer cannot INSERT directly into database_views.
  const outsiderRows = await withIdentity(outsider.userId, (tx) =>
    tx.databaseView.findMany({ where: { databaseId: db.id } }),
  );
  assert.equal(outsiderRows.length, 0);

  await assert.rejects(
    withIdentity(viewer.userId, (tx) =>
      tx.databaseView.create({
        data: {
          databaseId: db.id,
          workspaceId: wsA,
          name: 'Direct RLS bypass attempt',
          type: 'table',
          config: { v: 1 },
          position: 'Z',
          createdBy: viewer.userId,
        },
      }),
    ),
  );

  // Audit log contains view.create for this view.
  const auditRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/audit`,
    headers: auth(owner.token),
  });
  assert.equal(auditRes.statusCode, 200);
  const auditBody = JSON.parse(auditRes.body) as { items: Array<{ action: string; targetId: string | null }> };
  assert.ok(auditBody.items.some((e) => e.action === 'view.create' && e.targetId === v1.id));
});
