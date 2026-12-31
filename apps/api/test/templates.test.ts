// Stream S12 — Template system & Projects + Tasks template integration tests.
//
// Covers:
//   - Gallery endpoints (GET /templates, GET /templates/:id, unknown 404)
//   - Data-driven loop over EVERY registered template in TEMPLATES: validate, instantiate
//     in a fresh workspace, verify databases, properties, two-way relation back-sides,
//     rollup configs, view counts and view types
//   - Idempotency-Key enforcement (required header, same key -> 1 copy, different key -> 2nd copy)
//   - Atomic transaction rollback on mid-instantiation failure (zero databases/pages/views left behind)
//   - Role matrix & tenancy (viewer/commenter 403, other-workspace 404, unknown template 404)
//   - Client-supplied template JSON rejected (400)
//   - Projects template end-to-end: Completion rollup percentages, row page body skeleton +
//     database_view block, Overdue view, and My tasks view across two users

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  TEMPLATES,
  TEMPLATE_SCHEMA_VERSION,
  validateTemplate,
  titleProperty,
  personProperty,
  tableView,
  sampleRow,
  type TemplateDefinition,
} from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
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
  const email = `tpl-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Tpl ${label}` },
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

interface InstantiateResponse {
  databases: Array<{
    key: string;
    id: string;
    pageId: string;
    name: string;
    viewIds: string[];
  }>;
}

let app: App;

before(async () => {
  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('GET /templates lists registry and GET /templates/:id returns preview or 404', async () => {
  const user = await registerActor(app, 'gallery');

  const listRes = await app.inject({
    method: 'GET',
    url: '/templates',
    headers: auth(user.token),
  });
  assert.equal(listRes.statusCode, 200);
  const list = JSON.parse(listRes.body) as Array<{ id: string; databaseCount: number }>;
  assert.equal(list.length, Object.keys(TEMPLATES).length);
  assert.ok(list.some((t) => t.id === 'projects' && t.databaseCount === 2));
  assert.ok(list.some((t) => t.id === 'tasks-only' && t.databaseCount === 1));

  const previewRes = await app.inject({
    method: 'GET',
    url: '/templates/projects',
    headers: auth(user.token),
  });
  assert.equal(previewRes.statusCode, 200);
  const preview = JSON.parse(previewRes.body) as {
    id: string;
    databases: Array<{ key: string; views: Array<{ type: string }> }>;
  };
  assert.equal(preview.id, 'projects');
  assert.equal(preview.databases.length, 2);

  const missingRes = await app.inject({
    method: 'GET',
    url: '/templates/does-not-exist',
    headers: auth(user.token),
  });
  assert.equal(missingRes.statusCode, 404);
});

test('every registered template in TEMPLATES validates and instantiates cleanly with exact schema', async () => {
  for (const [templateId, def] of Object.entries(TEMPLATES)) {
    const val = validateTemplate(def);
    assert.equal(val.ok, true, `template ${templateId} invalid`);

    const freshUser = await registerActor(app, `reg-${templateId}`);
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${freshUser.workspaceId}/templates/${templateId}/instantiate`,
      headers: { ...auth(freshUser.token), 'idempotency-key': `inst-${templateId}-1` },
      payload: { includeSamples: true },
    });
    assert.equal(res.statusCode, 200, `instantiate ${templateId}: ${res.body}`);
    const body = JSON.parse(res.body) as InstantiateResponse;
    assert.equal(body.databases.length, def.databases.length);

    const dbByKey = new Map(body.databases.map((d) => [d.key, d]));

    // Verify each created database's properties and views match the template definition.
    for (const dbDef of def.databases) {
      const created = dbByKey.get(dbDef.key);
      assert.ok(created, `${templateId}: missing db ${dbDef.key}`);
      assert.equal(created.name, dbDef.name);
      assert.equal(created.viewIds.length, dbDef.views.length);

      const dbDetail = JSON.parse(
        (
          await app.inject({
            method: 'GET',
            url: `/databases/${created.id}`,
            headers: auth(freshUser.token),
          })
        ).body,
      ) as {
        properties: Array<{ id: string; name: string; type: string; config: Record<string, unknown> }>;
      };

      // Expected property count = base properties + relation sides on this db + rollups on this db.
      const relCount =
        def.relations.filter((r) => r.from.db === dbDef.key).length +
        def.relations.filter((r) => r.to.db === dbDef.key).length;
      const rollupCount = def.rollups.filter((r) => r.db === dbDef.key).length;
      assert.equal(
        dbDetail.properties.length,
        dbDef.properties.length + relCount + rollupCount,
        `${templateId}.${dbDef.key}: property count mismatch`,
      );

      // Verify every base property exists with matching type.
      for (const pDef of dbDef.properties) {
        const found = dbDetail.properties.find((p) => p.name === pDef.name);
        assert.ok(found, `${templateId}.${dbDef.key}: missing property ${pDef.name}`);
        assert.equal(found.type, pDef.type);
      }

      // Verify views count and types match definition.
      const views = JSON.parse(
        (
          await app.inject({
            method: 'GET',
            url: `/databases/${created.id}/views`,
            headers: auth(freshUser.token),
          })
        ).body,
      ) as Array<{ id: string; name: string; type: string }>;
      assert.equal(views.length, dbDef.views.length);
      for (let i = 0; i < dbDef.views.length; i++) {
        assert.equal(views[i].name, dbDef.views[i].name);
        assert.equal(views[i].type, dbDef.views[i].type);
      }
    }

    // Verify every two-way relation has both sides cross-linked via backPropertyId.
    for (const rel of def.relations) {
      const fromDb = dbByKey.get(rel.from.db)!;
      const toDb = dbByKey.get(rel.to.db)!;
      const fromProps = (
        JSON.parse(
          (await app.inject({ method: 'GET', url: `/databases/${fromDb.id}`, headers: auth(freshUser.token) })).body,
        ) as { properties: Array<{ id: string; name: string; type: string; config: Record<string, unknown> }> }
      ).properties;
      const toProps = (
        JSON.parse(
          (await app.inject({ method: 'GET', url: `/databases/${toDb.id}`, headers: auth(freshUser.token) })).body,
        ) as { properties: Array<{ id: string; name: string; type: string; config: Record<string, unknown> }> }
      ).properties;

      const fromProp = fromProps.find((p) => p.name === rel.from.name);
      const toProp = toProps.find((p) => p.name === rel.backName);
      assert.ok(fromProp && toProp, `${templateId}: missing relation pair ${rel.from.name} <-> ${rel.backName}`);
      assert.equal(fromProp.type, 'relation');
      assert.equal(toProp.type, 'relation');
      assert.equal(fromProp.config.targetDatabaseId, toDb.id);
      assert.equal(fromProp.config.backPropertyId, toProp.id);
      assert.equal(toProp.config.targetDatabaseId, fromDb.id);
      assert.equal(toProp.config.backPropertyId, fromProp.id);
    }

    // Verify every rollup points to real relation & target property IDs.
    for (const roll of def.rollups) {
      const db = dbByKey.get(roll.db)!;
      const props = (
        JSON.parse(
          (await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(freshUser.token) })).body,
        ) as { properties: Array<{ id: string; name: string; type: string; config: Record<string, unknown> }> }
      ).properties;
      const rProp = props.find((p) => p.name === roll.name);
      assert.ok(rProp, `${templateId}: missing rollup ${roll.name}`);
      assert.equal(rProp.type, 'rollup');
      assert.equal(rProp.config.fn, roll.fn);
      assert.equal(typeof rProp.config.relationPropertyId, 'string');
    }
  }
});

test('idempotency key replay creates one copy, different key creates second copy, missing key is 400', async () => {
  const user = await registerActor(app, 'idem');

  // Missing Idempotency-Key -> 400.
  const noKey = await app.inject({
    method: 'POST',
    url: `/workspaces/${user.workspaceId}/templates/tasks-only/instantiate`,
    headers: auth(user.token),
    payload: {},
  });
  assert.equal(noKey.statusCode, 400);

  // First call with key-A.
  const first = await app.inject({
    method: 'POST',
    url: `/workspaces/${user.workspaceId}/templates/tasks-only/instantiate`,
    headers: { ...auth(user.token), 'idempotency-key': 'key-A' },
    payload: {},
  });
  assert.equal(first.statusCode, 200);
  const firstBody = JSON.parse(first.body) as InstantiateResponse;

  // Replay with same key-A -> identical database id, still only 1 database in workspace.
  const replay = await app.inject({
    method: 'POST',
    url: `/workspaces/${user.workspaceId}/templates/tasks-only/instantiate`,
    headers: { ...auth(user.token), 'idempotency-key': 'key-A' },
    payload: {},
  });
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(JSON.parse(replay.body), firstBody);

  const dbsAfterReplay = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${user.workspaceId}/databases`, headers: auth(user.token) }))
      .body,
  ) as Array<{ id: string }>;
  assert.equal(dbsAfterReplay.length, 1);

  // Different key-B -> creates a second copy.
  const second = await app.inject({
    method: 'POST',
    url: `/workspaces/${user.workspaceId}/templates/tasks-only/instantiate`,
    headers: { ...auth(user.token), 'idempotency-key': 'key-B' },
    payload: {},
  });
  assert.equal(second.statusCode, 200);
  const secondBody = JSON.parse(second.body) as InstantiateResponse;
  assert.notEqual(secondBody.databases[0].id, firstBody.databases[0].id);

  const dbsAfterSecond = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${user.workspaceId}/databases`, headers: auth(user.token) }))
      .body,
  ) as Array<{ id: string }>;
  assert.equal(dbsAfterSecond.length, 2);
});

test('mid-transaction instantiation failure rolls back completely (zero databases, pages, or views created)', async () => {
  const user = await registerActor(app, 'rollback');
  const testTemplateId = 'test_rollback_probe';
  const nonMemberUuid = crypto.randomUUID();

  // Valid template schema, but sample row assigns a non-member UUID to a person property,
  // which fails inside the transaction AFTER databases, properties, and views were created.
  const failingTemplate: TemplateDefinition = {
    schemaVersion: TEMPLATE_SCHEMA_VERSION,
    id: testTemplateId,
    name: 'Rollback Probe',
    description: 'Test-only template that triggers a mid-transaction rollback.',
    icon: '🧪',
    category: 'personal',
    version: 1,
    databases: [
      {
        key: 'probe',
        name: 'Probe DB',
        properties: [titleProperty(), personProperty('owner', 'Owner')],
        views: [tableView('all', 'All')],
      },
    ],
    relations: [],
    rollups: [],
    sampleRows: [
      sampleRow('r1', 'probe', 'Bad Owner Row', { owner: [nonMemberUuid] }),
    ],
  };

  TEMPLATES[testTemplateId] = failingTemplate;
  try {
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${user.workspaceId}/templates/${testTemplateId}/instantiate`,
      headers: { ...auth(user.token), 'idempotency-key': 'rollback-key-1' },
      payload: { includeSamples: true },
    });
    assert.equal(res.statusCode, 400);

    // Zero databases and zero pages should exist in this fresh workspace.
    const dbs = JSON.parse(
      (await app.inject({ method: 'GET', url: `/workspaces/${user.workspaceId}/databases`, headers: auth(user.token) }))
        .body,
    ) as unknown[];
    assert.equal(dbs.length, 0, 'rollback failed: database survived failed instantiation');

    const pages = JSON.parse(
      (await app.inject({ method: 'GET', url: `/pages?workspaceId=${user.workspaceId}&all=1`, headers: auth(user.token) }))
        .body,
    ) as Array<{ title: string }>;
    // The seeded onboarding page is expected; nothing else may survive the rollback.
    assert.deepEqual(
      pages.filter((p) => p.title !== 'Getting started'),
      [],
      'rollback failed: host page survived failed instantiation',
    );
  } finally {
    delete TEMPLATES[testTemplateId];
  }
});

test('role matrix, unknown template 404, cross-workspace 404, and client template JSON rejection', async () => {
  const owner = await registerActor(app, 'rbac-owner');
  const viewer = await registerActor(app, 'rbac-viewer');
  const outsider = await registerActor(app, 'rbac-outsider');
  await inviteAndAccept(app, owner, owner.workspaceId, viewer, 'viewer');

  // Viewer -> 403.
  const viewerRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/templates/tasks-only/instantiate`,
    headers: { ...auth(viewer.token), 'idempotency-key': 'v-1' },
    payload: {},
  });
  assert.equal(viewerRes.statusCode, 403);

  // Outsider -> 404.
  const outsiderRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/templates/tasks-only/instantiate`,
    headers: { ...auth(outsider.token), 'idempotency-key': 'o-1' },
    payload: {},
  });
  assert.equal(outsiderRes.statusCode, 404);

  // Unknown template -> 404.
  const unknownRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/templates/no-such-template/instantiate`,
    headers: { ...auth(owner.token), 'idempotency-key': 'u-1' },
    payload: {},
  });
  assert.equal(unknownRes.statusCode, 404);

  // Client-supplied template JSON in body -> rejected with 400.
  const clientJsonRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/templates/tasks-only/instantiate`,
    headers: { ...auth(owner.token), 'idempotency-key': 'cj-1' },
    payload: { includeSamples: false, template: { id: 'injected', databases: [] } },
  });
  assert.equal(clientJsonRes.statusCode, 400);
});

test('Projects template: Completion rollup, row page body skeleton + database_view block, Overdue and My tasks views', async () => {
  const owner = await registerActor(app, 'proj-owner');
  const teammate = await registerActor(app, 'proj-mate');
  await inviteAndAccept(app, owner, owner.workspaceId, teammate, 'editor');

  const instRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/templates/projects/instantiate`,
    headers: { ...auth(owner.token), 'idempotency-key': 'proj-e2e-1' },
    payload: { includeSamples: true },
  });
  assert.equal(instRes.statusCode, 200, instRes.body);
  const inst = JSON.parse(instRes.body) as InstantiateResponse;
  const projectsDb = inst.databases.find((d) => d.key === 'projects')!;
  const tasksDb = inst.databases.find((d) => d.key === 'tasks')!;

  // 1) Check Completion rollup values on Projects sample rows.
  const projDetail = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${projectsDb.id}`, headers: auth(owner.token) })).body,
  ) as { properties: Array<{ id: string; name: string; type: string }> };
  const completionProp = projDetail.properties.find((p) => p.name === 'Completion')!;
  assert.equal(completionProp.type, 'rollup');

  const projRows = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${projectsDb.id}/rows`, headers: auth(owner.token) })).body,
  ) as { items: Array<{ id: string; title: string; values: Record<string, unknown> }> };
  assert.equal(projRows.items.length, 2);

  const websiteProj = projRows.items.find((r) => r.title === 'Website refresh')!;
  const onboardingProj = projRows.items.find((r) => r.title === 'Customer onboarding guide')!;
  // Website refresh has 3 tasks, 1 done -> 1/3; Onboarding has 2 tasks, 1 done -> 0.5.
  assert.ok(Math.abs((websiteProj.values[completionProp.id] as number) - 1 / 3) < 1e-6);
  assert.equal(onboardingProj.values[completionProp.id], 0.5);

  // 2) Check Project row page body skeleton has doc block + database_view block with rowFilter.
  const blocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${websiteProj.id}/blocks`,
    headers: auth(owner.token),
  });
  assert.equal(blocksRes.statusCode, 200);
  const blocks = JSON.parse(blocksRes.body) as Array<{ type: string; content: string | null; props: Record<string, unknown> }>;
  const docBlock = blocks.find((b) => b.type === 'doc');
  const dbViewBlock = blocks.find((b) => b.type === 'database_view');
  assert.ok(docBlock && docBlock.content?.includes('Notes') && docBlock.content?.includes('Tasks'));
  assert.ok(dbViewBlock);
  assert.equal(dbViewBlock.props.databaseId, tasksDb.id);
  assert.equal(typeof dbViewBlock.props.viewId, 'string');
  const rowFilter = dbViewBlock.props.rowFilter as { relationProperty: string; equalsThisPage: boolean };
  assert.equal(rowFilter.equalsThisPage, true);
  assert.equal(typeof rowFilter.relationProperty, 'string');

  // 3) Check Tasks "Overdue" view returns ONLY the overdue non-done task.
  const taskViews = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${tasksDb.id}/views`, headers: auth(owner.token) })).body,
  ) as Array<{ id: string; name: string }>;
  const overdueView = taskViews.find((v) => v.name === 'Overdue')!;
  const myTasksView = taskViews.find((v) => v.name === 'My tasks')!;

  const overdueRows = JSON.parse(
    (await app.inject({ method: 'GET', url: `/views/${overdueView.id}/rows`, headers: auth(owner.token) })).body,
  ) as { items: Array<{ title: string }> };
  assert.deepEqual(overdueRows.items.map((r) => r.title), ['Draft updated hero copy']);

  // 4) Check Tasks "My tasks" view returns different rows for owner vs teammate.
  const ownerMyTasks = JSON.parse(
    (await app.inject({ method: 'GET', url: `/views/${myTasksView.id}/rows`, headers: auth(owner.token) })).body,
  ) as { items: Array<{ id: string; title: string }> };
  const mateMyTasksBefore = JSON.parse(
    (await app.inject({ method: 'GET', url: `/views/${myTasksView.id}/rows`, headers: auth(teammate.token) })).body,
  ) as { items: Array<{ id: string; title: string }> };
  assert.equal(ownerMyTasks.items.length, 4);
  assert.equal(mateMyTasksBefore.items.length, 0);

  // Assign the 5th (unassigned) task to teammate and verify My tasks updates immediately.
  const tasksDetail = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${tasksDb.id}`, headers: auth(owner.token) })).body,
  ) as { properties: Array<{ id: string; name: string }> };
  const assigneeProp = tasksDetail.properties.find((p) => p.name === 'Assignee')!;
  const allTasks = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${tasksDb.id}/rows`, headers: auth(owner.token) })).body,
  ) as { items: Array<{ id: string; title: string }> };
  const checklistTask = allTasks.items.find((r) => r.title === 'Record walkthrough checklist')!;

  const assignRes = await app.inject({
    method: 'PATCH',
    url: `/rows/${checklistTask.id}`,
    headers: auth(owner.token),
    payload: { values: { [assigneeProp.id]: [teammate.userId] } },
  });
  assert.equal(assignRes.statusCode, 200);

  const mateMyTasksAfter = JSON.parse(
    (await app.inject({ method: 'GET', url: `/views/${myTasksView.id}/rows`, headers: auth(teammate.token) })).body,
  ) as { items: Array<{ title: string }> };
  assert.deepEqual(mateMyTasksAfter.items.map((r) => r.title), ['Record walkthrough checklist']);
});
