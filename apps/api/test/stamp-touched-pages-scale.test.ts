// Jotbury — the commit-time page stamp (stamp_touched_pages) must cost the same whatever the size of the database.
//
// Gate 2026-12-19 (c2b0da1): "20 concurrent row creates after an import" hit Prisma's 5 s interactive transaction
// limit inside stampTouchedPagesNow. The 20 creates queue on the database's host page lock, so each one waits for the
// stamp of every create ahead of it. The stamp's "a row page also marks the page that hosts its database" step joined
// the noted pages to pages and databases, and the planner chose that plan from page_touch_queue's row estimate. The
// queue is never analyzed and holds only dead rows between transactions, so its estimate follows its physical size:
// once it had grown, the planner expected tens of thousands of noted pages and hashed EVERY row page of EVERY tenant
// (54,791 rows, ~57 ms per stamp on an 88k-page copy of the shared test database) to find the one or two it needed.
// The host page is now looked up per noted page through the primary keys, whatever the estimate says.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';

type App = ReturnType<typeof buildApp>;

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgresql://postgres@127.0.0.1:5432/notion_test';

const STAMP_TRIGGERS = [
  'touch_stamp_blocks',
  'touch_stamp_values',
  'touch_stamp_properties',
  'touch_stamp_views',
  'touch_stamp_databases',
  'touch_stamp_row_deletes',
  'touch_stamp_rows',
].join(', ');

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `stamp-scale-${label}-${uniq}@example.com`, password: 'password123', name: `Stamp ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { jwt: body.accessToken, userId: body.user.id, workspaceId: ws[0].id };
}

async function createDatabaseWithRows(app: App, user: { jwt: string; workspaceId: string }, rows: number) {
  const db = await app.inject({
    method: 'POST',
    url: `/workspaces/${user.workspaceId}/databases`,
    headers: auth(user.jwt),
    payload: { name: 'Stamp scale' },
  });
  assert.equal(db.statusCode, 200, db.body);
  const { id, pageId } = JSON.parse(db.body) as { id: string; pageId: string };
  const rowIds: string[] = [];
  for (let i = 0; i < rows; i++) {
    const row = await app.inject({ method: 'POST', url: `/databases/${id}/rows`, headers: auth(user.jwt), payload: {} });
    assert.equal(row.statusCode, 200, row.body);
    rowIds.push((JSON.parse(row.body) as { id: string }).id);
  }
  return { id, pageId, rowIds };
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

type NodeWithType = PlanNode & { 'Node Type'?: string };

// The step that collects the pages to stamp (the noted pages plus the pages hosting their databases): the one Append.
function findAppend(node: NodeWithType): NodeWithType | null {
  if (node['Node Type'] === 'Append') return node;
  for (const child of (node.Plans ?? []) as NodeWithType[]) {
    const found = findAppend(child);
    if (found) return found;
  }
  return null;
}

test('stamping one edited row reads only that row and its host page in pages, however large the queue and database grow', async () => {
  const app = buildApp();
  const client = new pg.Client({ connectionString: ADMIN_URL });
  try {
    const owner = await register(app, 'owner');
    const own = await createDatabaseWithRows(app, owner, 1);
    // Another tenant's row pages: a plan that scans row pages has these to read.
    const stranger = await register(app, 'stranger');
    await createDatabaseWithRows(app, stranger, 30);

    await client.connect();
    // The queue only ever holds uncommitted rows; between transactions it is dead rows that no autovacuum or ANALYZE
    // has counted. Grow it the way a busy instance does, so the planner's estimate of a transaction's notes is large.
    await client.query(
      `INSERT INTO public.page_touch_queue (txid, page_id, user_id)
       SELECT '1'::xid8, 'stamp-scale-bloat-' || g, NULL FROM generate_series(1, 50000) AS g`,
    );
    await client.query(`DELETE FROM public.page_touch_queue WHERE txid = '1'::xid8`);

    const notices: string[] = [];
    client.on('notice', (msg) => notices.push(msg.message ?? ''));
    await client.query('BEGIN');
    try {
      await client.query(`LOAD 'auto_explain'`);
      await client.query(`SET LOCAL auto_explain.log_min_duration = 0`);
      await client.query(`SET LOCAL auto_explain.log_analyze = on`);
      await client.query(`SET LOCAL auto_explain.log_nested_statements = on`);
      await client.query(`SET LOCAL auto_explain.log_format = 'json'`);
      await client.query(`SET LOCAL auto_explain.log_level = 'notice'`);
      const before = await client.query(`SELECT id, row_version FROM pages WHERE id = ANY($1::text[])`, [
        [own.rowIds[0], own.pageId],
      ]);
      await client.query(`UPDATE pages SET title = title WHERE id = $1`, [own.rowIds[0]]);
      await client.query(`SET CONSTRAINTS ${STAMP_TRIGGERS} IMMEDIATE`);

      // The stamp ran: the row and the page hosting its database both moved on one version.
      const after = await client.query(`SELECT id, row_version FROM pages WHERE id = ANY($1::text[])`, [
        [own.rowIds[0], own.pageId],
      ]);
      const versionOf = (rows: Array<{ id: string; row_version: number }>, id: string) =>
        Number(rows.find((r) => r.id === id)?.row_version);
      assert.equal(versionOf(after.rows, own.rowIds[0]), versionOf(before.rows, own.rowIds[0]) + 1);
      assert.equal(versionOf(after.rows, own.pageId), versionOf(before.rows, own.pageId) + 1);

      const stampPlans = notices
        .map((n) => {
          const at = n.indexOf('{');
          return at < 0 ? null : (JSON.parse(n.slice(at)) as { 'Query Text'?: string; Plan: PlanNode });
        })
        .filter((p): p is { 'Query Text'?: string; Plan: PlanNode } =>
          Boolean(p?.['Query Text']?.includes('page_touch_queue') && p['Query Text'].includes('UPDATE public.pages')),
        );
      assert.equal(stampPlans.length, 1, `expected the one stamp statement in: ${notices.join('\n---\n').slice(0, 2000)}`);
      // Collecting the pages to stamp looks up the host page of each noted page (here the row page and its host page,
      // both noted) by primary key: at most two pages reads per noted page, never a pass over other row pages. The
      // locking and update steps that follow are left to the planner: they probe pages_pkey on a large database.
      const collect = findAppend(stampPlans[0].Plan as NodeWithType);
      assert.ok(collect, `no Append step in the stamp plan: ${JSON.stringify(stampPlans[0].Plan)}`);
      const read = pagesRowsRead(collect);
      assert.ok(read <= 4, `stamp read ${read} pages rows to find the host page of one row: ${JSON.stringify(collect)}`);
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end().catch(() => {});
    await app.close();
  }
});
