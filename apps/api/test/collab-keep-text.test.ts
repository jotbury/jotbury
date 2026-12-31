// Text of edits that goes into the page history because they cannot go into the page any more (late-edits.ts): its limits, and
// a database that is away.

import { randomUUID } from 'node:crypto';
import { test, before, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { keepText, LaterEdits, lateTextKept, pagesWithLateText } from '../src/collab/late-edits.ts';
import { closeAllCollabRooms } from '../src/collab/rooms.ts';
import { EXTRA_WORK_MS, extraWorkLeft, forgetWork, useExtraWork } from '../src/collab/work-budget.ts';
import { setSlownessForTest } from '../src/collab/work-limit.ts';
import { appUserPrisma, closeDatabasePools } from '../src/db.ts';
import { type Actor, type App, paragraph as block, writeDoc } from './guests-helpers.ts';
import { openSuper } from './helpers/collab-server.ts';
import { logged, newPage, type Page, paragraph, team } from './helpers/collab-room.ts';
import { busyMachine } from './helpers/processor-time.ts';

let app: App;
let superC: pg.Client;
let ann: Actor;
let others: Actor[];

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [ann, ...others] = await team(app, 6);
});
afterEach(async () => {
  forgetWork();
  mock.restoreAll();
  mock.timers.reset();
  await lateTextKept();
  assert.deepEqual(pagesWithLateText(), []);
});
after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

const may = async () => true;
/** What a browser with these lines, and nothing else, sends. */
function lines(...texts: string[]): Uint8Array {
  const doc = new Y.Doc();
  doc.getXmlFragment('default').push(texts.map(paragraph));
  return Y.encodeStateAsUpdate(doc);
}
const keep = (page: Page, who: Actor, update: Uint8Array, mayKeep = may) => keepText(page.id, who.userId, [update], new Y.Doc(), mayKeep);
const versions = async (page: Page) =>
  (await superC.query('SELECT content FROM page_versions WHERE page_id = $1 ORDER BY created_at', [page.id])).rows.map((r) => (r.content.content as any[]).map((p) => p.content[0].text as string));
const lost = (log: Array<Record<string, any>>) => log.filter((l) => l.msg === 'collab edits lost').map((l) => l.why);
const waitsForDatabase = (log: Array<Record<string, any>>) => log.filter((l) => l.msg === 'collab edits not kept in the history yet').length;
/** Every write to the history fails, or every one that `which` says. */
function historyDown(which = (_: number) => true): { tries: number } {
  const count = { tries: 0 };
  const real = appUserPrisma.$executeRawUnsafe;
  mock.method(appUserPrisma, '$executeRawUnsafe', (sql: string, ...rest: unknown[]) => {
    if (sql.includes('collab_keep_in_history') && which((count.tries += 1))) return Promise.reject(new Error('database away'));
    return real.call(appUserPrisma, sql, ...rest);
  });
  return count;
}
const MB = 1_000_000;

// First: a try that an earlier test has left for later would have the ordinary clock.
test('the database is away: half a minute later it is written, without anybody asking for it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await newPage(app, ann);
  const count = historyDown((n) => n === 1);
  let asked = 0;
  await logged(async () => {
    keep(page, ann, lines('waits'), async () => ((asked += 1), true));
    while (count.tries === 0) await new Promise((resolve) => setImmediate(resolve)); // no other clock runs here
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(30_000);
    assert.equal(asked, 2, 'by itself');
    await lateTextKept(page.id); // the same try, not another one
  });
  assert.deepEqual([await versions(page), count.tries], [[['waits']], 2]);
});

test('the history has the page as it is, and the lines after it; of edits without text there is nothing to keep', async () => {
  const page = await newPage(app, ann);
  keep(page, ann, lines('only line'));
  await lateTextKept(page.id);
  await writeDoc(app, ann, page.id, block('on the page'));
  keep(page, ann, lines('first', 'second'));
  assert.deepEqual(pagesWithLateText(), [page.id]);
  assert.equal(await lateTextKept(page.id), true);
  const after = await versions(page);
  assert.deepEqual([after[0], after.at(-1)], [['only line'], ['on the page', 'first', 'second']]);
  keep(page, ann, lines());
  assert.deepEqual(pagesWithLateText(), []);
  const log = await logged(async () => keep(page, ann, new Uint8Array([1, 2, 3])));
  assert.match(lost(log)[0], /^not readable: /);
  assert.equal((await versions(page)).length, after.length);
});

// West and east of UTC: a time that is off by the zone's hours lies in the future in one, in the past in the other.
for (const zone of ['UTC', 'America/Toronto', 'Asia/Tokyo']) {
  test(`a database that runs in ${zone}: an entry has the time at which it was made, and who wrote within 24 hours counts for a late save`, async () => {
    const page = await newPage(app, ann);
    const doc = (text: string) => JSON.stringify({ type: 'doc', content: [block(text)] });
    await superC.query('BEGIN');
    try {
      await superC.query(`SELECT set_config('TimeZone', $1, true)`, [zone]);
      await superC.query('SELECT public.collab_keep_in_history($1, $2, $3)', [page.id, doc('kept'), ann.userId]);
      const { rows } = await superC.query('SELECT created_at = now() AS now FROM page_versions WHERE page_id = $1', [page.id]);
      assert.deepEqual(rows, [{ now: true }]);
      // Nobody is named for the save: it is taken only when somebody who may write has written lately.
      const refused = async (hours: number) => {
        await superC.query('UPDATE page_versions SET created_at = now() - make_interval(hours => $2) WHERE page_id = $1', [page.id, hours]);
        await superC.query('SAVEPOINT here');
        const res = await superC.query(`SELECT conflict FROM public.collab_materialise_doc($1, $2, 0, '')`, [page.id, doc('late')]);
        await superC.query('ROLLBACK TO here');
        return res.rows[0].conflict as boolean;
      };
      assert.deepEqual([await refused(23), await refused(25)], [false, true]);
    } finally {
      await superC.query('ROLLBACK');
    }
  });
}

test('more lines than a document may have are put together, and none is missing', async () => {
  const page = await newPage(app, ann);
  const all = Array.from({ length: 45_000 }, (_, i) => `l${i}`);
  keep(page, ann, lines(...all));
  await lateTextKept(page.id);
  const [kept] = await versions(page);
  assert.equal(kept.length, 15_000);
  assert.equal(kept.join(' '), all.join(' '));
});

test('a line that is longer than a text in a document may be goes into several, and no letter or emoji is cut', async () => {
  const page = await newPage(app, ann);
  const long = `${'a'.repeat(199_999)}😀${'b'.repeat(300_000)}`;
  keep(page, ann, lines('before', long, 'after'));
  await lateTextKept(page.id);
  const [[first, ...parts]] = await versions(page);
  assert.deepEqual([first, parts.pop(), parts.map((p) => p.length)], ['before', 'after', [199_999, 200_000, 100_002]]);
  assert.ok(parts.join('') === long);
});

test('with the page it would be too large for a version: the lines alone are kept; and when they are too large, that is logged', async () => {
  const page = await newPage(app, ann);
  await writeDoc(app, ann, page.id, { type: 'doc', content: Array.from({ length: 10 }, () => block('p'.repeat(150_000)).content).flat() });
  const before = (await versions(page)).length;
  keep(page, others[0], lines('x'.repeat(7 * MB)));
  await lateTextKept(page.id);
  assert.deepEqual((await versions(page)).slice(before).map((v) => v.join('').length), [7 * MB]);
  const log = await logged(async () => {
    keep(page, others[0], lines('y'.repeat(8.5 * MB)));
    await lateTextKept(page.id);
  });
  assert.deepEqual([lost(log), (await versions(page)).length], [['too large for the history'], before + 1]);
});

test('with the page it would have more parts than a document may have: the lines alone are kept', async () => {
  const page = await newPage(app, ann);
  await writeDoc(app, ann, page.id, { type: 'doc', content: Array.from({ length: 20_000 }, (_, i) => block(`old ${i}`).content).flat() });
  const before = (await versions(page)).length;
  keep(page, others[0], lines(...Array.from({ length: 6_000 }, (_, i) => `new ${i}`)));
  await lateTextKept(page.id);
  const [kept, ...more] = (await versions(page)).slice(before);
  assert.deepEqual([more.length, kept.length, kept[0], kept.at(-1)], [0, 6_000, 'new 0', 'new 5999']);
});

test('the database is away: the text waits, and is written as soon as that works, once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await newPage(app, ann);
  const count = historyDown((n) => n <= 2);
  const asked = { times: 0 };
  const log = await logged(async () => {
    keep(page, ann, lines('waits'), async () => {
      if ((asked.times += 1) === 1) throw new Error('database away');
      return true;
    });
    keep(page, others[0], lines('waits too'));
    assert.equal(await lateTextKept(page.id), false);
    assert.deepEqual(await versions(page), []);
    t.mock.timers.tick(29_000);
    assert.equal(count.tries, 1);
    t.mock.timers.tick(1_000);
    assert.equal(await lateTextKept(page.id), false, 'one of the two');
    t.mock.timers.tick(30_000);
    assert.equal(await lateTextKept(page.id), true);
  });
  assert.deepEqual((await versions(page)).flat().sort(), ['waits', 'waits too']);
  assert.equal(count.tries, 4, 'two that failed, and one for each');
  assert.ok(asked.times >= 2, 'the question is asked again as well');
  assert.deepEqual([waitsForDatabase(log), lost(log)], [3, []]);
});

test('one person adds at most 50 MB a day to the history, everybody else goes on, and tries that failed do not count', async (t) => {
  const start = Date.now();
  t.mock.method(Date, 'now', () => start + later);
  let later = 0;
  const [much, other] = [others[1], others[2]];
  const page = await newPage(app, ann);
  const large = (n: number) => lines(`${n}`.repeat(7.5 * MB));
  historyDown();
  keep(page, much, large(0));
  for (let i = 0; i < 8; i++) assert.equal(await lateTextKept(page.id), false);
  mock.restoreAll();
  await lateTextKept(page.id);
  const log = await logged(async () => {
    for (let n = 1; n < 7; n++) {
      keep(page, much, large(n));
      await lateTextKept(page.id);
    }
    keep(page, other, large(7));
    await lateTextKept(page.id);
  });
  assert.deepEqual(lost(log), ['too much from one person in a day']);
  assert.deepEqual((await versions(page)).map(([line]) => line[0]).sort(), ['0', '1', '2', '3', '4', '5', '7']);
  later = 24 * 60 * 60_000;
  keep(page, much, large(8));
  await lateTextKept(page.id);
  assert.equal((await versions(page)).length, 8, 'the next day');
});

test('while the database is away at most 64 MB wait, and what is more is logged', async () => {
  const page = await newPage(app, ann);
  historyDown();
  const log = await logged(async () => {
    for (let n = 0; n < 9; n++) keep(page, others[3], lines(`${n}`.repeat(7.5 * MB)));
    await lateTextKept(page.id);
  });
  assert.deepEqual([lost(log), pagesWithLateText().length], [['too much waits for the database'], 8]);
  assert.ok(log.every((l) => !JSON.stringify(l).includes('0000')), 'never the text');
  mock.restoreAll();
});

test('ten refusals on a page of 5 MB: when the page does not fit into the 50 MB of the day any more, the lines alone are kept', async () => {
  const page = await newPage(app, ann);
  await writeDoc(app, ann, page.id, { type: 'doc', content: Array.from({ length: 25 }, () => block('p'.repeat(200_000)).content).flat() });
  const log = await logged(async () => {
    for (let n = 0; n < 12; n++) {
      keep(page, others[5], lines(`words ${n}`));
      await lateTextKept(page.id);
    }
  });
  assert.deepEqual(lost(log), []);
  const all = (await versions(page)).filter((v) => v.at(-1)!.startsWith('words'));
  assert.deepEqual(all.map((v) => [v.length, v.at(-1)]), Array.from({ length: 12 }, (_, n) => [n < 9 ? 26 : 1, `words ${n}`]));
});

const thousands = (name: string, count = 20_000) => lines(...Array.from({ length: count }, (_, i) => `${name} ${i}`));
const notYet = (log: Array<Record<string, any>>) => log.filter((l) => l.msg === 'collab edits not kept in the history yet').map((l) => l.pageId);

test('one person may have the server read for a second in a minute: the rest is read when it is over, and nobody else waits for it', async () => {
  const page = await newPage(app, ann);
  const [much, budget] = [others[4], `reading ${others[4].userId}`];
  useExtraWork(budget, EXTRA_WORK_MS);
  const log = await logged(async () => {
    keep(page, much, thousands('line'));
    keep(page, much, lines(...Array.from({ length: 20_000 }, () => ''))); // nothing in it, which nobody knows yet
    keep(page, ann, lines('from somebody else'));
    assert.equal(await lateTextKept(page.id), false);
  });
  assert.deepEqual([lost(log), notYet(log).length], [[], 4], 'said when it was put off, and at each try');
  assert.deepEqual(await versions(page), [['from somebody else']]);
  forgetWork(); // a minute later
  assert.equal(await lateTextKept(page.id), true);
  assert.ok(extraWorkLeft(budget) < EXTRA_WORK_MS, 'it is counted');
  assert.deepEqual((await versions(page)).map((v) => v.length), [1, 20_000]);
});

test('the server stops before the minute is over: what is not read yet is read then, and what cannot be read is logged', async () => {
  const [page, broken] = [await newPage(app, ann), await newPage(app, ann)];
  const budget = `reading ${others[4].userId}`;
  useExtraWork(budget, EXTRA_WORK_MS);
  keep(page, others[4], thousands('line'));
  const update = thousands('line');
  keep(broken, others[4], update);
  update.fill(255);
  const log = await logged(closeAllCollabRooms);
  assert.deepEqual([lost(log).length, pagesWithLateText()], [1, []]);
  assert.match(lost(log)[0], /^not readable: /);
  assert.deepEqual((await versions(page)).map((v) => v.length), [20_000]);
  assert.deepEqual(await versions(broken), []);
});

test('text that is too much even with a full minute is given up and logged, however large it is', async () => {
  const page = await newPage(app, ann);
  setSlownessForTest(0.01); // a whole minute is 10 ms of work now, and neither text can be read in that
  try {
    for (const [count, length] of [[20_000, 50], [30_000, 150]]) {
      forgetWork();
      const update = thousands('x'.repeat(length), count);
      const log = await logged(async () => keep(page, ann, update));
      assert.deepEqual([lost(log).length, notYet(log).length, pagesWithLateText()], [1, 0, []], `${update.byteLength} bytes`);
      assert.match(lost(log)[0], /^not readable: .*stopped after/);
    }
  } finally {
    setSlownessForTest(null);
  }
});

test('a line that the page had before as well is not taken for one that has come in', async () => {
  const page = await newPage(app, ann);
  await writeDoc(app, ann, page.id, block('same words'));
  const live = new Y.Doc();
  live.getXmlFragment('default').push([paragraph('same words')]);
  keepText(page.id, ann.userId, [lines('same words')], live, may);
  await lateTextKept(page.id);
  assert.deepEqual((await versions(page)).at(-1), ['same words', 'same words']);
});

test('the machine is too busy twice, and their minute is not used up: the text is read later', async () => {
  const page = await newPage(app, ann);
  const update = thousands('line');
  setSlownessForTest(0.01); // reading it takes longer than both tries may by the clock
  const over = busyMachine(0.01);
  const log = await logged(async () => keep(page, ann, update));
  over();
  setSlownessForTest(null);
  assert.deepEqual([lost(log), notYet(log).length, pagesWithLateText()], [[], 1, [page.id]]);
  assert.equal(await lateTextKept(page.id), true);
  assert.deepEqual((await versions(page)).map((v) => v.length), [20_000]);
});

test('several that were put off are read one after the other, and others have their turn in between', async () => {
  const page = await newPage(app, ann);
  const who = others[4];
  useExtraWork(`reading ${who.userId}`, EXTRA_WORK_MS);
  let turns = 0;
  let counting = true;
  const readIn: number[] = [];
  for (let n = 0; n < 3; n++) keep(page, who, thousands(`put off ${n}`), async () => (readIn.push(turns), true));
  assert.deepEqual([pagesWithLateText().length, readIn], [3, []]);
  forgetWork();
  const count = () => void (counting && ((turns += 1), setImmediate(count)));
  setImmediate(count);
  await lateTextKept(page.id);
  counting = false;
  assert.equal(new Set(readIn).size, 3, readIn.join());
});

test('at most 8 MB of one person wait to be read, and 64 MB of all; they take no room from what waits for the database', async () => {
  const page = await newPage(app, ann);
  const large = thousands('x'.repeat(360)); // 7.5 MB
  const people = Array.from({ length: 9 }, () => ({ ...ann, userId: randomUUID() }));
  for (const who of people) useExtraWork(`reading ${who.userId}`, EXTRA_WORK_MS);
  const busy = busyMachine(0.001);
  const never = async () => false;
  const log = await logged(async () => {
    keep(page, people[0], large, never);
    keep(page, people[0], large, never);
    for (const who of people.slice(1)) keep(page, who, large, never);
  });
  busy();
  assert.deepEqual([lost(log), pagesWithLateText().length], [['too much waits to be read', 'too much waits to be read'], 8]);
  const more = await logged(async () => keepText(page.id, ann.userId, [large], new Y.Doc(), never, false));
  assert.deepEqual([lost(more), pagesWithLateText().length], [[], 9]);
  forgetWork();
});

test('other programs have the processor while the text is read: it is tried once more with more time, and then later', async () => {
  const page = await newPage(app, ann);
  for (const [left, enough] of [[40, true], [0, false]] as const) {
    forgetWork();
    useExtraWork(`reading ${ann.userId}`, EXTRA_WORK_MS - left);
    const over = busyMachine(0.01);
    const log = await logged(async () => keep(page, ann, thousands(`line ${left}`))); // more than 40 ms
    over();
    assert.deepEqual([lost(log).length, notYet(log).length, pagesWithLateText().length], [0, enough ? 0 : 1, 1]);
    forgetWork();
    assert.equal(await lateTextKept(page.id), true);
  }
  assert.deepEqual((await versions(page)).map((v) => v.length), [20_000, 20_000]);
});

test('what waits is counted, for each person and for all', () => {
  const item = (userId: string, bytes: number) => ({ update: new Uint8Array(bytes), client: { userId } });
  const [one, two, other] = [item('a', 10), item('a', 5), item('b', 3)];
  const [here, there] = [new LaterEdits<typeof one>(), new LaterEdits<typeof one>()];
  const late = { since: 0, refused: false };
  here.set(one, late).set(two, late).set(two, late);
  there.set(other, late);
  assert.deepEqual([LaterEdits.bytes('a'), LaterEdits.bytes('b'), LaterEdits.bytes()], [15, 3, 18]);
  here.delete(one);
  here.delete(one);
  assert.deepEqual([LaterEdits.bytes('a'), LaterEdits.bytes('b'), LaterEdits.bytes()], [5, 3, 8]);
  here.delete(two);
  there.delete(other);
  assert.deepEqual([LaterEdits.bytes('a'), LaterEdits.bytes('b'), LaterEdits.bytes()], [0, 0, 0]);
});
