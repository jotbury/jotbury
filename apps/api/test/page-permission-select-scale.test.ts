// Jotbury — the page_permissions SELECT policy must cost the same whatever the size of the pages table.
//
// Gate 2026-12-18 (b465605): PUT /pages/:id/access/grants returned 500 (Prisma P2028, the 5 s interactive
// transaction limit) in two tests. The upsert's ON CONFLICT check reads page_permissions through its SELECT policy,
// and that policy was `page_id IN (SELECT id FROM pages WHERE can_write_content(workspace_id))`: a hashed subplan
// that evaluated the pages RLS functions over EVERY page in the database, all tenants included (58,745 pages in the
// shared test database: 2.3 s for one row). The policy now checks only the row's own page (correlated EXISTS on the
// primary key), with the same meaning.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

const APP_URL = process.env.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test';

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `pp-scale-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Scale ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, jwt: body.accessToken, userId: body.user.id, workspaceId: ws[0].id };
}

async function createPage(app: App, user: { jwt: string; workspaceId: string }, title: string) {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${user.workspaceId}/pages`,
    headers: auth(user.jwt),
    payload: { title },
  });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { id: string }).id;
}

type PlanNode = {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
};

// Rows of `pages` each plan node read (returned plus filtered out), over all its loops.
function pagesRowsRead(node: PlanNode): number {
  let own = 0;
  if (node['Relation Name'] === 'pages') {
    own = ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 1);
  }
  return own + (node.Plans ?? []).reduce((sum, child) => sum + pagesRowsRead(child), 0);
}

test('reading a page grant touches only that page in pages, however many pages other tenants have', async () => {
  const app = buildApp();
  const client = new pg.Client({ connectionString: APP_URL });
  try {
    const owner = await register(app, 'owner');
    const member = await register(app, 'member');
    const inv = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: auth(owner.jwt),
      payload: { workspaceId: owner.workspaceId, email: member.email, role: 'editor' },
    });
    assert.equal(inv.statusCode, 200, inv.body);
    const acc = await app.inject({
      method: 'POST',
      url: '/invites/accept',
      headers: auth(member.jwt),
      payload: { token: await mailedInviteToken(inv) },
    });
    assert.equal(acc.statusCode, 200, acc.body);
    const pageId = await createPage(app, owner, 'Granted page');
    const put = await app.inject({
      method: 'PUT',
      url: `/pages/${pageId}/access/grants`,
      headers: auth(owner.jwt),
      payload: { userId: member.userId, role: 'viewer' },
    });
    assert.equal(put.statusCode, 200, put.body);

    // Another tenant's pages: invisible to the owner, so a policy that scans pages has rows to filter out.
    const stranger = await register(app, 'stranger');
    for (let i = 0; i < 20; i++) await createPage(app, stranger, `Stranger page ${i}`);

    await client.connect();
    await client.query('BEGIN');
    try {
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [owner.userId]);
      const rows = await client.query(`SELECT user_id, role FROM page_permissions WHERE page_id = $1`, [pageId]);
      assert.deepEqual(rows.rows, [{ user_id: member.userId, role: 'viewer' }]);

      const explained = await client.query(
        `EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM page_permissions WHERE page_id = $1`,
        [pageId],
      );
      const plan = (explained.rows[0]['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0].Plan;
      assert.ok(
        pagesRowsRead(plan) <= 1,
        `page_permissions SELECT policy read ${pagesRowsRead(plan)} pages rows for one grant: ${JSON.stringify(plan)}`,
      );
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end().catch(() => {});
    await app.close();
  }
});
