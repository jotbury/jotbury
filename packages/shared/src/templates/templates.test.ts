import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TEMPLATES,
  TEMPLATE_SCHEMA_VERSION,
  getTemplate,
  listTemplates,
  validateTemplate,
  titleProperty,
  statusProperty,
  tableView,
  boardByStatusView,
  relationPair,
  rollupPercentDone,
  type TemplateDefinition,
} from './index.ts';

test('every registered template in TEMPLATES passes validateTemplate', () => {
  const entries = Object.entries(TEMPLATES);
  assert.ok(entries.length >= 2, 'expected at least projects and tasks-only registered');

  for (const [key, def] of entries) {
    assert.equal(def.id, key, `registry key "${key}" must match template.id "${def.id}"`);
    const res = validateTemplate(def);
    assert.equal(
      res.ok,
      true,
      `template "${key}" failed validation: ${res.ok ? '' : res.errors.join('; ')}`,
    );
  }
});

test('listTemplates and getTemplate return gallery summaries and reject prototype keys', () => {
  const list = listTemplates();
  assert.equal(list.length, Object.keys(TEMPLATES).length);
  const projSummary = list.find((t) => t.id === 'projects');
  assert.ok(projSummary);
  assert.equal(projSummary.databaseCount, 2);
  assert.equal(getTemplate('projects')?.id, 'projects');
  assert.equal(getTemplate('tasks-only')?.id, 'tasks-only');
  assert.equal(getTemplate('nonexistent'), undefined);
  assert.equal(getTemplate('toString'), undefined);
});

test('presets compose cleanly into a valid minimal template', () => {
  const minimal: TemplateDefinition = {
    schemaVersion: TEMPLATE_SCHEMA_VERSION,
    id: 'mini',
    name: 'Mini',
    description: 'Minimal preset-composed template',
    icon: '📌',
    category: 'personal',
    version: 1,
    databases: [
      {
        key: 'a',
        name: 'Items',
        properties: [titleProperty(), statusProperty()],
        views: [tableView('all', 'All'), boardByStatusView()],
      },
      {
        key: 'b',
        name: 'Subitems',
        properties: [titleProperty(), statusProperty()],
        views: [tableView('all', 'All')],
      },
    ],
    relations: [
      relationPair({
        fromDb: 'a',
        fromProp: 'subs',
        fromName: 'Subitems',
        toDb: 'b',
        toProp: 'parent',
        backName: 'Parent',
      }),
    ],
    rollups: [rollupPercentDone('a', 'pct', 'Done %', 'subs', 'status')],
  };

  const res = validateTemplate(minimal);
  assert.equal(res.ok, true, res.ok ? '' : res.errors.join('; '));
});

test('validateTemplate rejects broken fixtures', () => {
  const cloneProjects = (): Record<string, unknown> =>
    JSON.parse(JSON.stringify(TEMPLATES.projects)) as Record<string, unknown>;

  const fixtures: Array<{ name: string; mutate: (d: Record<string, unknown>) => void }> = [
    {
      name: 'wrong schemaVersion',
      mutate: (d) => {
        d.schemaVersion = 99;
      },
    },
    {
      name: 'duplicate database key',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        dbs.push(JSON.parse(JSON.stringify(dbs[0])));
      },
    },
    {
      name: 'missing title property',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        dbs[0].properties = (dbs[0].properties as Array<{ type: string }>).filter((p) => p.type !== 'title');
      },
    },
    {
      name: 'duplicate property key',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        (dbs[0].properties as Array<unknown>).push({ key: 'summary', name: 'Summary 2', type: 'text' });
      },
    },
    {
      name: 'duplicate option key',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        const props = dbs[0].properties as Array<{ key: string; config?: { options?: Array<Record<string, unknown>> } }>;
        const priority = props.find((p) => p.key === 'priority')!;
        priority.config!.options!.push({ key: 'high', name: 'Urgent', color: 'red' });
      },
    },
    {
      name: 'relation to unknown db',
      mutate: (d) => {
        (d.relations as Array<Record<string, unknown>>).push({
          from: { db: 'projects', prop: 'ghost', name: 'Ghost', limit: 'many' },
          to: { db: 'missing_db', prop: 'back' },
          backName: 'Back',
          backLimit: 'many',
        });
      },
    },
    {
      name: 'self-relation with colliding prop key',
      mutate: (d) => {
        (d.relations as Array<Record<string, unknown>>).push({
          from: { db: 'projects', prop: 'self_link', name: 'Self A', limit: 'many' },
          to: { db: 'projects', prop: 'self_link' },
          backName: 'Self B',
          backLimit: 'many',
        });
      },
    },
    {
      name: 'rollup referencing non-relation property',
      mutate: (d) => {
        (d.rollups as Array<Record<string, unknown>>).push({
          db: 'projects',
          key: 'bad_rollup',
          name: 'Bad Rollup',
          relationPropertyKey: 'status',
          targetPropertyKey: null,
          fn: 'count',
        });
      },
    },
    {
      name: 'rollup that shows the values of a checkbox',
      mutate: (d) => {
        const tasks = (d.databases as Array<{ key: string; properties: unknown[] }>).find((db) => db.key === 'tasks')!;
        tasks.properties.push({ key: 'billed', name: 'Billed', type: 'checkbox' });
        const rollup = { db: 'projects', relationPropertyKey: 'tasks', fn: 'show_unique' };
        (d.rollups as unknown[]).push({ ...rollup, key: 'billed_values', name: 'Billed values', targetPropertyKey: 'billed' });
        const res = validateTemplate(d);
        assert.deepEqual(res.ok ? [] : res.errors, ['rollup[1]: show_unique cannot show a checkbox target property']);
        const names = JSON.parse(JSON.stringify(d)) as { rollups: Array<{ targetPropertyKey: string }> };
        names.rollups[1].targetPropertyKey = 'task_name';
        assert.equal(validateTemplate(names).ok, true);
      },
    },
    {
      name: 'rollup targetPropertyKey missing on target db',
      mutate: (d) => {
        (d.rollups as Array<Record<string, unknown>>).push({
          db: 'projects',
          key: 'bad_target',
          name: 'Bad Target',
          relationPropertyKey: 'tasks',
          targetPropertyKey: 'nonexistent_prop',
          fn: 'sum',
        });
      },
    },
    {
      name: 'view referencing unknown property',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        (dbs[0].views as Array<Record<string, unknown>>).push({
          key: 'bad_view',
          name: 'Bad View',
          type: 'table',
          config: { visibleProperties: ['does_not_exist'] },
        });
      },
    },
    {
      name: 'board view missing groupBy',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        (dbs[0].views as Array<Record<string, unknown>>).push({
          key: 'bad_board',
          name: 'Bad Board',
          type: 'board',
          config: {},
        });
      },
    },
    {
      name: 'board view grouped by relation (unsupported in v1)',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        (dbs[1].views as Array<Record<string, unknown>>).push({
          key: 'rel_board',
          name: 'Rel Board',
          type: 'board',
          config: { groupBy: { propertyKey: 'project' } },
        });
      },
    },
    {
      name: 'view filter referencing unknown status option',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        (dbs[1].views as Array<Record<string, unknown>>).push({
          key: 'bad_opt_filter',
          name: 'Bad Opt Filter',
          type: 'table',
          config: {
            filter: { propertyKey: 'status', op: 'eq', value: { $option: 'not_a_status' } },
          },
        });
      },
    },
    {
      name: 'sample row referencing unknown sample row key',
      mutate: (d) => {
        (d.sampleRows as Array<Record<string, unknown>>).push({
          key: 'bad_task',
          db: 'tasks',
          title: 'Broken task',
          values: { project: { $ref: 'proj_missing' } },
        });
      },
    },
    {
      name: 'sample row setting computed rollup property',
      mutate: (d) => {
        (d.sampleRows as Array<Record<string, unknown>>).push({
          key: 'bad_proj',
          db: 'projects',
          title: 'Broken project',
          values: { completion: 0.5 },
        });
      },
    },
    {
      name: 'rowPageBody referencing unknown inlineViewKey',
      mutate: (d) => {
        const dbs = d.databases as Array<Record<string, unknown>>;
        (dbs[0].rowPageBody as Array<Record<string, unknown>>).push({
          type: 'database_view',
          inlineViewKey: 'missing_inline_view',
        });
      },
    },
  ];

  for (const f of fixtures) {
    const def = cloneProjects();
    f.mutate(def);
    const res = validateTemplate(def);
    assert.equal(res.ok, false, `expected validateTemplate to reject fixture: ${f.name}`);
  }
});
