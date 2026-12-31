// "Today" is the date where the person is (backlog 142). The server took the date of UTC: in Toronto a filter "is today"
// showed the rows of tomorrow from 19:00 on (20:00 in summer), a new row got tomorrow's date, and so did a template. The web
// app now sends its time zone with every request (x-time-zone); without one, or with one the server does not know, it is UTC.
// The clock is set here, so the tests do not depend on the hour in which they run.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { signAccessToken, verifyAccessToken } from '../src/auth/tokens.ts';
import { startOfDayIn, timeZoneOf, todayIn } from '../src/today.ts';
import { registerActor, type Actor } from './guests-helpers.ts';
import { app, startApp, stored, su, type Json } from './relation-fixture.ts';

startApp();

const [TORONTO, KOLKATA] = ['America/Toronto', 'Asia/Kolkata'];
/** 19:30 on the 25th in Toronto and 06:00 on the 26th in Kolkata; the 26th in UTC. */
const EVENING = '2026-12-26T00:30:00Z';
/** 16:00 on the 25th in Toronto and 02:30 on the 26th in Kolkata; the 25th in UTC. */
const AFTERNOON = '2026-12-25T21:00:00Z';

/** Somebody with a database of tasks, and a way to ask as them: at a moment, and from a time zone. */
async function desk() {
  const me = await registerActor(app, 'today');
  const signedIn = verifyAccessToken(me.token);
  const send = async (zone: string | undefined, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Json) => {
    const res = await app.inject({
      method,
      url,
      // Signed anew, because the clock of the test is far away from the one the sign-in was made with.
      headers: { authorization: `Bearer ${signAccessToken(signedIn, 900)}`, 'idempotency-key': crypto.randomUUID(), ...(zone === undefined ? {} : { 'x-time-zone': zone }) },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, text: res.body, body: JSON.parse(res.body) as Json };
  };
  const ask = async (...args: Parameters<typeof send>): Promise<Json> => {
    const r = await send(...args);
    assert.equal(r.status, 200, `${args[1]} ${args[2]}: ${r.text}`);
    return r.body;
  };
  const db = await ask(undefined, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Tasks' });
  const prop = async (name: string, type: string, config?: Json) => (await ask(undefined, 'POST', `/databases/${db.id}/properties`, { name, type, ...(config ? { config } : {}) })).id as string;
  const view = async (filter: Json, more: Json = {}, type = 'table') =>
    (await ask(undefined, 'POST', `/databases/${db.id}/views`, { name: 'V', type, config: { v: 1, filter, ...more } })).id as string;
  const row = async (title: string, values: Json = {}) => (await ask(undefined, 'POST', `/databases/${db.id}/rows`, { title, values })).id as string;
  const shown = async (zone: string | undefined, viewId: string) => ((await ask(zone, 'GET', `/views/${viewId}/rows`)).items as Json[]).map((r) => r.title as string);
  return { me: me as Actor, db: db.id as string, send, ask, prop, view, row, shown };
}
const at = (t: TestContext, moment: string) => {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(moment) });
};
const today = (offsetDays?: number) => ({ $today: true, ...(offsetDays === undefined ? {} : { offsetDays }) });
const between = (propertyId: string, from: Json, to: Json) => ({ and: [{ propertyId, op: 'on_or_after', value: from }, { propertyId, op: 'on_or_before', value: to }] });

/** A desk with one row for each of the days 22 to 29 December, called after its day. */
async function week() {
  const d = await desk();
  const day = await d.prop('Day', 'date');
  const ids: Record<string, string> = {};
  for (let n = 22; n <= 29; n++) ids[n] = await d.row(String(n), { [day]: { start: `2026-12-${n}` } });
  return { ...d, day, ids };
}

test('the date in a zone: around midnight there, and on the days on which the clocks change', () => {
  for (const [zone, lastMoment, day, next] of [
    [TORONTO, '2026-12-26T04:59:59.999Z', '2026-12-25', '2026-12-26'],
    [KOLKATA, '2026-12-25T18:29:59.999Z', '2026-12-25', '2026-12-26'],
    [undefined, '2026-12-25T23:59:59.999Z', '2026-12-25', '2026-12-26'],
    ['Pacific/Kiritimati', '2026-12-31T09:59:59.999Z', '2026-12-31', '2027-01-01'],
    ['Pacific/Pago_Pago', '2027-01-01T10:59:59.999Z', '2026-12-31', '2027-01-01'],
    // Toronto, winter to summer time on 14 March 2027: that day begins at 05:00 UTC and ends at 04:00 UTC.
    [TORONTO, '2027-03-14T04:59:59.999Z', '2027-03-13', '2027-03-14'],
    [TORONTO, '2027-03-15T03:59:59.999Z', '2027-03-14', '2027-03-15'],
    // And back on 1 November 2026: it begins at 04:00 UTC and ends at 05:00 UTC.
    [TORONTO, '2026-11-01T03:59:59.999Z', '2026-10-31', '2026-11-01'],
    [TORONTO, '2026-11-02T04:59:59.999Z', '2026-11-01', '2026-11-02'],
  ] as const) {
    const ms = Date.parse(lastMoment);
    assert.deepEqual([todayIn(zone, ms), todayIn(zone, ms + 1)], [day, next], `${zone} ${lastMoment}`);
    if (zone) assert.equal(startOfDayIn(next, zone), new Date(ms + 1).toISOString(), `${zone}: ${next} begins`);
  }
  // The clocks skip midnight in Cairo (00:00 becomes 01:00) and in Santiago, west of UTC; in Havana midnight comes twice.
  assert.equal(startOfDayIn('2026-04-24', 'Africa/Cairo'), '2026-04-23T22:00:00.000Z');
  assert.equal(startOfDayIn('2026-09-06', 'America/Santiago'), '2026-09-06T04:00:00.000Z');
  assert.equal(startOfDayIn('2026-11-01', 'America/Havana'), '2026-11-01T04:00:00.000Z');
});

test('the time zone of a request: a name this server knows, written its own way, or none', (t) => {
  const of = (name?: string | string[]) => timeZoneOf({ headers: { 'x-time-zone': name } });
  assert.deepEqual([of('America/Toronto'), of('aMERICA/tORONTO'), of('UTC'), of('Etc/GMT+5')], [TORONTO, TORONTO, 'UTC', 'Etc/GMT+5']);
  assert.ok(of(KOLKATA));
  for (const none of [undefined, '', 'Mars/Olympus', '-05:00', '+14:00', [TORONTO, TORONTO], `America/Toronto${' '.repeat(60)}`, 'A'.repeat(65)]) assert.equal(of(none), undefined);
  // A text of any length is not even looked up.
  const lookup = t.mock.method(Intl, 'DateTimeFormat');
  assert.deepEqual([of('A'.repeat(15_000)), lookup.mock.callCount()], [undefined, 0]);
});

test('a filter goes by the date where the person is who looks, and by UTC without a time zone', async (t) => {
  const d = await week();
  const is = (offsetDays?: number) => d.view({ propertyId: d.day, op: 'eq', value: today(offsetDays) });
  const views = [await is(), await is(1), await is(-1), await d.view(between(d.day, today(), today(2))), await d.view(between(d.day, today(-2), today())), await d.view({ propertyId: d.day, op: 'before', value: today(-1) })];
  // today, tomorrow, yesterday, the next two days, the last two days, before yesterday
  const on = { 25: ['25', '26', '24', '25 26 27', '23 24 25', '22 23'], 26: ['26', '27', '25', '26 27 28', '24 25 26', '22 23 24'] };
  const seen = async (zone?: string) => {
    const all: string[] = [];
    for (const id of views) all.push((await d.shown(zone, id)).join(' '));
    return all;
  };
  for (const [moment, toronto, kolkata, utc] of [
    [AFTERNOON, 25, 26, 25],
    ['2026-12-25T23:30:00Z', 25, 26, 25],
    [EVENING, 25, 26, 26],
    ['2026-12-26T04:59:59Z', 25, 26, 26],
    ['2026-12-26T05:00:00Z', 26, 26, 26],
  ] as const) {
    at(t, moment);
    assert.deepEqual([await seen(TORONTO), await seen(KOLKATA), await seen()], [on[toronto], on[kolkata], on[utc]], moment);
  }
});

test('two people who open the same view in the same moment see each their own day', async (t) => {
  const d = await week();
  const view = await d.view({ propertyId: d.day, op: 'eq', value: today() });
  at(t, AFTERNOON);
  const zones = Array.from({ length: 12 }, (_, i) => [TORONTO, KOLKATA, undefined][i % 3]);
  assert.deepEqual(await Promise.all(zones.map((zone) => d.shown(zone, view))), zones.map((zone) => [zone === KOLKATA ? '26' : '25']));
});

test('the counts of the groups, the footers and "remove the sort" go by the same date as the rows', async (t) => {
  const d = await week();
  const done = await d.prop('Done', 'checkbox');
  const soon = between(d.day, today(), today(1));
  const board = await d.view(soon, { groupBy: { propertyId: done } });
  const sorts = [{ propertyId: d.day, direction: 'desc' }];
  const sorted = await d.view(soon, { sorts });
  at(t, EVENING);
  const count = async (zone?: string) => {
    const rows = (await d.ask(zone, 'GET', `/views/${board}/rows`)).groups as Array<{ count: number }>;
    const footers = await d.ask(zone, 'POST', `/databases/${d.db}/footers`, { viewId: board, footers: { [d.day]: 'earliest' } });
    return [rows.reduce((n, g) => n + g.count, 0), footers.rowCount, String(footers.values[d.day]).slice(0, 10)];
  };
  await d.ask(undefined, 'PATCH', `/rows/${d.ids[27]}`, { values: { [d.day]: { start: '2026-12-30' } } });
  assert.deepEqual([await count(TORONTO), await count()], [[2, 2, '2026-12-25'], [1, 1, '2026-12-26']]);

  // The view shows 26 and 25 in Toronto, and only 26 in UTC: without a time zone the 25th cannot be dropped.
  const drop = { pageId: d.ids[25], sorts, afterId: d.ids[26] };
  const refused = await d.send(undefined, 'POST', `/views/${sorted}/remove-sort`, drop);
  assert.equal(refused.status, 409, refused.text);
  await d.ask(TORONTO, 'POST', `/views/${sorted}/remove-sort`, drop);
  assert.deepEqual(await d.shown(TORONTO, sorted), ['25', '26']);
});

test('a new row in a view of today gets the date where the person is, and stays in the view', async (t) => {
  const d = await desk();
  const day = await d.prop('Day', 'date');
  const view = await d.view({ propertyId: day, op: 'eq', value: today() });
  const tomorrow = await d.view({ propertyId: day, op: 'eq', value: today(1) });
  at(t, EVENING);
  const add = async (title: string, viewId: string, zone?: string) => ((await d.ask(zone, 'POST', `/databases/${d.db}/rows`, { title, viewId })).values as Json)[day];
  assert.deepEqual(await add('Toronto', view, TORONTO), { start: '2026-12-25' });
  assert.deepEqual(await add('Toronto, tomorrow', tomorrow, TORONTO), { start: '2026-12-26' });
  assert.deepEqual(await add('Kolkata', view, KOLKATA), { start: '2026-12-26' });
  assert.deepEqual(await add('no zone', view), { start: '2026-12-26' });
  assert.deepEqual([await d.shown(TORONTO, view), await d.shown(TORONTO, tomorrow)], [['Toronto'], ['Toronto, tomorrow', 'Kolkata', 'no zone']]);
});

test('the example rows of a template are dated from the day where the person is', async (t) => {
  const dates = async (zone?: string) => {
    const d = await desk();
    at(t, EVENING);
    const { databases } = await d.ask(zone, 'POST', `/workspaces/${d.me.workspaceId}/templates/projects/instantiate`, { includeSamples: true });
    t.mock.timers.reset();
    const { rows } = await su.query(
      `SELECT v.value FROM database_row_values v JOIN pages p ON p.id = v.page_id JOIN database_properties c ON c.id = v.property_id
       WHERE p.database_id = ANY($1) AND c.type = 'date' ORDER BY v.value ->> 'start', v.value ->> 'end'`,
      [databases.map((db: Json) => db.id)],
    );
    return rows.map((r) => Object.fromEntries(Object.entries(r.value as Record<string, string>).map(([k, v]) => [k, (Date.parse(v) - Date.parse('2026-12-26')) / 86_400_000])));
  };
  const [utc, toronto] = [await dates(), await dates(TORONTO)];
  assert.ok(utc.length > 0);
  assert.deepEqual(toronto, utc.map((v) => Object.fromEntries(Object.entries(v).map(([k, n]) => [k, n - 1]))));
});

test('today() in the preview of a formula is the date where the person is; now() is the same moment everywhere', async (t) => {
  const d = await desk();
  await d.row('one');
  at(t, EVENING);
  const preview = async (expression: string, zone?: string) => (await d.ask(zone, 'POST', `/databases/${d.db}/formula/validate`, { expression })).preview;
  assert.deepEqual([await preview('today()', TORONTO), await preview('today()', KOLKATA), await preview('today()')], ['2026-12-25T00:00:00.000Z', '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z']);
  assert.equal(await preview('formatDate(dateAdd(today(), 1, "days"), "YYYY-MM-DD")', TORONTO), '2026-12-26');
  assert.deepEqual([await preview('now()', TORONTO), await preview('now()')], ['2026-12-26T00:30:00.000Z', '2026-12-26T00:30:00.000Z']);
});

test('what is stored for everybody never holds the date of one person', async (t) => {
  // No formula with today() can be saved, so these two are put into the database by hand.
  const d = await desk();
  const link = await d.prop('Link', 'relation', { targetDatabaseId: d.db, limit: 'many' });
  const kept = await d.prop('Kept', 'formula', { expression: '1' });
  const live = await d.prop('Live', 'formula', { expression: 'length(prop("Link"))' });
  const config = (id: string, expression: string) => su.query('UPDATE database_properties SET config = $2 WHERE id = $1', [id, { expression, resultType: 'string' }]);
  await config(kept, 'formatDate(today(), "YYYY-MM-DD")');
  await config(live, 'if(length(prop("Link")) > 5, "", formatDate(today(), "YYYY-MM-DD"))');
  const id = await d.row('one', { [link]: [] });
  at(t, EVENING);
  const row = await d.ask(TORONTO, 'PATCH', `/rows/${id}`, { title: 'two' });
  assert.deepEqual([await stored(id, kept), await stored(id, live), row.values[kept], row.values[live]], Array(4).fill('2026-12-26'));
});

/** Every comparison with a day that the filter menu has for a column that holds moments, over rows named after their moment in UTC. */
const COMPARISONS = ['eq', 'ne', 'before', 'after', 'on_or_before', 'on_or_after'] as const;

test('"created" and "last edited": a day is the whole day where the person is, in every comparison', async (t) => {
  const d = await desk();
  const moments = [
    '2026-12-23T18:29:59.999', '2026-12-23T18:30', '2026-12-23T23:59:59.999', '2026-12-24T00:00', '2026-12-24T04:59:59.999', '2026-12-24T05:00',
    '2026-12-24T18:29:59.999', '2026-12-24T18:30', '2026-12-24T23:59:59.999', '2026-12-25T00:00', '2026-12-25T04:59:59.999', '2026-12-25T05:00',
  ];
  for (const m of moments) await su.query('UPDATE pages SET created_at = $2, updated_at = $2 WHERE id = $1', [await d.row(m), m]);
  // The 24th in Kolkata, in UTC and in Toronto: from the first of these moments up to the second one.
  const the24th = [[KOLKATA, moments[1], moments[7]], [undefined, moments[3], moments[9]], [TORONTO, moments[5], moments[11]]] as const;
  // It is the 26th in Kolkata and in UTC, and the 25th in Toronto.
  const offset = { [KOLKATA]: -2, none: -2, [TORONTO]: -1 };
  for (const type of ['created_time', 'last_edited_time']) {
    const when = await d.prop(type, type);
    for (const op of COMPARISONS) {
      const picked = await d.view({ propertyId: when, op, value: '2026-12-24' });
      const back = { [-1]: await d.view({ propertyId: when, op, value: today(-1) }), [-2]: await d.view({ or: [{ propertyId: when, op, value: today(-2) }] }) };
      at(t, EVENING);
      for (const [zone, begins, ends] of the24th) {
        const is = {
          eq: (m: string) => m >= begins && m < ends, ne: (m: string) => m < begins || m >= ends, before: (m: string) => m < begins,
          after: (m: string) => m >= ends, on_or_before: (m: string) => m < ends, on_or_after: (m: string) => m >= begins,
        }[op];
        const expected = moments.filter(is);
        assert.ok(expected.length > 0 && expected.length < moments.length);
        assert.deepEqual(await d.shown(zone, picked), expected, `${type} ${op} 24 December, ${zone}`);
        assert.deepEqual(await d.shown(zone, back[offset[zone ?? 'none'] as -1 | -2]), expected, `${type} ${op} today with an offset, ${zone}`);
      }
      t.mock.timers.reset();
    }
  }
});

test('"created" and "last edited": what is made now is made today, and the counts and footers say so too', async (t) => {
  const d = await desk();
  const [when, team] = [await d.prop('Made', 'created_time'), await d.prop('Team', 'checkbox')];
  for (const title of ['first', 'second']) await su.query('UPDATE pages SET created_at = $2 WHERE id = $1', [await d.row(title, { [team]: true }), '2026-12-26T00:29:00']);
  const filter = { propertyId: when, op: 'eq', value: today() };
  const board = await d.view(filter, { groupBy: { propertyId: team } }, 'board');
  at(t, EVENING);
  for (const zone of [TORONTO, KOLKATA, undefined]) {
    const { items, groups } = await d.ask(zone, 'GET', `/views/${board}/rows`);
    assert.deepEqual([(items as Json[]).length, (groups as Json[]).map((g) => g.count).reduce((a, b) => (a as number) + (b as number), 0)], [2, 2]);
    assert.deepEqual((await d.ask(zone, 'POST', `/databases/${d.db}/footers`, { viewId: board, footers: { [team]: 'count' } })).values, { [team]: 2 });
  }
  // The day before is over: at 00:30 on the 27th in Kolkata, and not yet in Toronto.
  at(t, '2026-12-26T19:00:00Z');
  assert.deepEqual([await d.shown(KOLKATA, board), await d.shown(undefined, board)], [[], ['first', 'second']]);
});

test('"created" and "last edited": the day on which the clocks change has 23 or 25 hours', async () => {
  const d = await desk();
  const when = await d.prop('Made', 'created_time');
  const moments = ['2026-11-01T03:59', '2026-11-01T04:00', '2026-11-02T04:59', '2026-11-02T05:00', '2027-03-14T04:59', '2027-03-14T05:00', '2027-03-15T03:59', '2027-03-15T04:00'];
  for (const m of moments) await su.query('UPDATE pages SET created_at = $2 WHERE id = $1', [await d.row(m), m]);
  const on = async (day: string) => d.shown(TORONTO, await d.view({ propertyId: when, op: 'eq', value: day }));
  assert.deepEqual([await on('2026-11-01'), await on('2027-03-14')], [moments.slice(1, 3), moments.slice(5, 7)]);
});

test('"created" and "last edited": a time of day stays the moment it is, "is empty" asks for no day, and /v1 is as it was', async () => {
  const d = await desk();
  const when = await d.prop('Made', 'created_time');
  for (const [title, at] of [['midnight', '2026-12-24T00:00'], ['noon', '2026-12-24T12:00'], ['later', '2026-12-24T12:01']]) await su.query('UPDATE pages SET created_at = $2 WHERE id = $1', [await d.row(title), at]);
  const by = async (op: string, value?: string) => d.shown(TORONTO, await d.view({ propertyId: when, op, ...(value === undefined ? {} : { value }) }));
  assert.deepEqual([await by('eq', '2026-12-24T07:00:00-05:00'), await by('after', '2026-12-24T12:00:00Z')], [['noon'], ['later']]);
  assert.deepEqual([await by('is_empty', '2026-12-24'), await by('is_not_empty', '2026-12-24')], [[], ['midnight', 'noon', 'later']]);
  assert.deepEqual(await by('on_or_after', '0202-12-24'), ['midnight', 'noon', 'later'], 'a year that is only half typed');

  // A job may count on it: for a key, a day is the moment it begins in UTC, whatever the request says about a time zone.
  const { token } = (await d.send(undefined, 'POST', `/workspaces/${d.me.workspaceId}/tokens`, { name: 'job', scopes: ['databases:read'] })).body;
  const asJob = async (op: string) => {
    const res = await app.inject({ method: 'POST', url: `/v1/databases/${d.db}/query`, headers: { authorization: `Bearer ${token}`, 'x-time-zone': TORONTO }, payload: { filter: { property: 'Made', op, value: '2026-12-24' } } });
    assert.equal(res.statusCode, 200, res.body);
    return (JSON.parse(res.body).items as Json[]).map((r) => r.title);
  };
  assert.deepEqual([await asJob('eq'), await asJob('after'), await asJob('on_or_before')], [['midnight'], ['noon', 'later'], ['midnight']]);
});

test('a name that is no time zone counts as none: no error, and it gets into no query and no log', async (t) => {
  const d = await week();
  const view = await d.view({ propertyId: d.day, op: 'eq', value: today() });
  const tomorrow = await d.view({ propertyId: d.day, op: 'eq', value: today(1) });
  const since = await d.view({ propertyId: await d.prop('Made', 'created_time'), op: 'before', value: today(-300) });
  at(t, EVENING);
  const lines: string[] = [];
  for (const out of ['log', 'warn', 'error'] as const) t.mock.method(console, out, (...args: unknown[]) => void lines.push(args.join(' ')));
  const names = ['', ' ', 'Mars/Olympus', "America/Toronto'; DROP TABLE pages; --", 'America/Toronto, America/Toronto', '-05:00', '+14:00', 'undefined', '../../etc/passwd', 'A'.repeat(15_000), 'América/Bahía'];
  for (const name of names) {
    assert.deepEqual([await d.shown(name, view), await d.shown(name, since)], [['26'], []], name.slice(0, 60));
    assert.deepEqual((await d.ask(name, 'POST', `/databases/${d.db}/rows`, { title: '', viewId: tomorrow })).values[d.day], { start: '2026-12-27' });
  }
  assert.ok(lines.some((l) => l.includes('/views/:id/rows')), 'the requests are in the log');
  assert.deepEqual(lines.filter((l) => /Mars|DROP|05:00|14:00|passwd|AAAA|Bah|America/.test(l)), []);
});
