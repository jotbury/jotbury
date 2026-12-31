// The page history during long sessions: a version for every five minutes in which somebody wrote, and no version is written
// over any more once it is five minutes old. The clock is set, not waited for: `Clock` moves a page's history into the past.

process.env.JOTBURY_GUESTS = '1';
process.env.WEBHOOK_SECRET_KEY = randomBytes(32).toString('base64');

import { after, afterEach, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { closeAllCollabRooms, getRoomClientCount, getRoomForTest } from '../src/collab/rooms.ts';
import { closeDatabasePools } from '../src/db.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { type Actor, addMember, auth, createPage, registerActor, shareWithGuest, SUPER_CFG, writeDoc } from './guests-helpers.ts';
import { connectEditor, until } from './helpers/live-editor.ts';

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let base: string;
let ann: Actor;
let ben: Actor;
let guest: Actor;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  [ann, ben, guest] = [await registerActor(app, 'five-ann'), await registerActor(app, 'five-ben'), await registerActor(app, 'five-guest')];
  await addMember(app, ann, ben, 'editor');
});

afterEach(() => mock.restoreAll());

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await superC?.end();
  await closeDatabasePools();
});

const doc = (lines: string[]) => ({ type: 'doc', content: lines.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })) });

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, who: Actor | string | null, payload?: object) {
  const token = typeof who === 'string' ? who : who?.token;
  const res = await app.inject({ method, url, ...(token ? { headers: auth(token) } : {}), ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> & { id: string } };
}

/** Seconds of a clock that only the test moves. How long the machine takes does not count. */
class Clock {
  now = 0;
  private real = performance.now();
  private page: string;
  constructor(page: string) {
    this.page = page;
  }
  async pass(seconds: number): Promise<void> {
    const took = (performance.now() - this.real) / 1000;
    this.real += took * 1000;
    this.now += seconds;
    await superC.query(
      `UPDATE page_versions SET created_at = created_at - make_interval(secs => $2), merged_at = merged_at - make_interval(secs => $2) WHERE page_id = $1`,
      [this.page, seconds - took],
    );
  }
}

interface Version {
  id: string;
  lines: string[];
  by: string;
  reason: string;
  link: boolean;
  /** Seconds since its first save, and since its last. */
  age: number;
  rest: number;
  /** Changes with anything in the version, its times left out: those are what the test moves. */
  print: string;
}

/** The page's versions, oldest first. */
async function versions(page: string): Promise<Version[]> {
  const { rows } = await superC.query(
    `SELECT id, title, icon, content, author_user_id, author_kind, reason, content_hash LIKE 'share:%' AS link,
            extract(epoch FROM clock_timestamp() - created_at)::float AS age,
            extract(epoch FROM clock_timestamp() - COALESCE(merged_at, created_at))::float AS rest
       FROM page_versions WHERE page_id = $1 ORDER BY created_at, id`,
    [page],
  );
  return rows.map((r) => {
    const { id, content, reason, link, age, rest, author_user_id: author } = r;
    const by = author === ann.userId ? 'ann' : author === ben.userId ? 'ben' : author === guest.userId ? 'guest' : String(r.author_kind);
    const lines = ((content as ReturnType<typeof doc> | null)?.content ?? []).map((p) => (p.content ?? []).map((t) => t.text).join(''));
    const print = createHash('sha256').update(JSON.stringify([id, r.title, r.icon, content, by, reason])).digest('hex');
    return { id, lines, by, reason, link: link === true, age, rest, print };
  });
}

/** Everything that was in the history before is there still, as it was. */
const assertUntouched = (before: Version[], now: Version[]) => {
  const prints = new Set(now.map((v) => v.print));
  assert.deepEqual(before.filter((v) => !prints.has(v.print)).map((v) => v.lines.join(', ').slice(0, 80)), []);
};

type Write = (lines: string[]) => Promise<void>;
interface Written {
  page: string;
  write: Write;
}

const newPage = () => createPage(app, ann, 'Long session', { visibility: 'workspace' });

/** One person who writes a page all the time, in each of the ways there are. Every call is one save. */
const WRITERS: Record<string, () => Promise<Written>> = {
  'live editing': async () => {
    const page = await newPage();
    let version = 0;
    return { page, write: async (lines) => {
      const res = await materializeDocBlock(ann.userId, page, JSON.stringify(doc(lines)), version);
      assert.equal(res.conflict, false);
      version = res.version;
    } };
  },
  'saves of the web app': async () => {
    const page = await newPage();
    return { page, write: async (lines) => void (await writeDoc(app, ann, page, doc(lines))) };
  },
  'saves of a guest': async () => {
    const page = await newPage();
    await writeDoc(app, ann, page, doc(['by ann']));
    await superC.query('DELETE FROM page_versions WHERE page_id = $1', [page]);
    assert.equal((await shareWithGuest(app, ann, page, guest, 'editor')).statusCode, 200);
    let [block] = (await call('GET', `/pages/${page}/blocks`, guest)).body as unknown as { id: string; version: number }[];
    return { page, write: async (lines) => {
      const res = await call('PATCH', `/blocks/${block.id}`, guest, { content: JSON.stringify(doc(lines)), baseVersion: block.version });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      block = res.body as unknown as typeof block;
    } };
  },
  'a tool with an access token': async () => {
    const page = await newPage();
    const { token } = (await call('POST', `/workspaces/${ann.workspaceId}/tokens`, ann, { name: 'tool', scopes: ['blocks:write'] })).body as { token?: string };
    return { page, write: async (lines) => {
      const res = await call('PUT', `/v1/pages/${page}/content`, token!, { document: doc(lines) });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    } };
  },
  'a visitor with a public edit link': async () => {
    const page = await newPage();
    const save = await visitor(page);
    return { page, write: async (lines) => assert.equal((await save(lines)).status, 200) };
  },
};

/** One opened public page: what it saves goes on from what it has saved before. */
async function visitor(page: string) {
  const { token } = (await call('POST', `/pages/${page}/share`, ann, { permission: 'edit' })).body as { token?: string };
  const writer = randomUUID();
  return async (lines: string[]) => {
    const { rows } = await superC.query(`SELECT id, version FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [page]);
    const [now] = rows as { id: string; version: number }[];
    const payload = { blockId: now?.id ?? 'none', position: 'V', type: 'doc', content: JSON.stringify(doc(lines)), baseVersion: now?.version ?? 0, writer };
    return call('POST', `/share/${token}/blocks`, null, payload);
  };
}

for (const [who, start] of Object.entries(WRITERS)) {
  test(`${who}: an hour without a break leaves twelve versions, one for every five minutes`, async () => {
    const { page, write } = await start();
    const clock = new Clock(page);
    // Forty seconds: no save comes just when a version is five minutes old, where how fast the machine is would decide.
    for (let i = 0; i < 90; i++) {
      await write([`save ${i}`]);
      await clock.pass(40);
    }
    // Each holds what the last save of its five minutes wrote.
    assert.deepEqual((await versions(page)).map((v) => v.lines.join()), [7, 15, 23, 31, 39, 47, 55, 63, 71, 79, 87, 89].map((i) => `save ${i}`));
  });

  test(`${who}: with saves and breaks of any length, no five minutes are missing, and what stood for five minutes is kept`, async () => {
    const { page, write } = await start();
    const clock = new Clock(page);
    let seed = 20261222;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const old = new Map<string, string>(); // the versions that are five minutes old, as they were when they became it
    const saves: number[] = [];
    const lines: { text: string; from: number; to: number; until: number }[] = [];
    for (let i = 0; i < 150; i++) {
      lines.push({ text: `line ${i}`, from: clock.now, to: clock.now, until: clock.now + random() * 900 });
      const shown = lines.filter((l) => l.until >= clock.now);
      await write(shown.map((l) => l.text));
      for (const l of shown) l.to = clock.now;
      saves.push(clock.now);
      for (const v of await versions(page)) {
        const before = old.get(v.id);
        if (before) assert.ok(v.print === before, `version ${v.lines.join(', ')} changed when it was ${v.age} s old`);
        else if (v.age >= 300) old.set(v.id, v.print);
      }
      const r = random();
      await clock.pass(r < 0.6 ? 2 + random() * 20 : r < 0.95 ? 20 + random() * 90 : 120 + random() * 900);
    }
    const all = await versions(page);
    const times = all.flatMap((v) => [clock.now - v.age, clock.now - v.rest]);
    const within = (list: number[], from: number) => list.some((t) => t >= from - 0.5 && t < from + 300.5);
    const missing = Array.from({ length: Math.ceil(clock.now / 10) }, (_, i) => i * 10).filter((from) => saves.some((t) => t >= from && t < from + 300) && !within(times, from));
    assert.deepEqual(missing.slice(0, 5), [], 'stretches of five minutes with a save and no version');
    const kept = new Set(all.flatMap((v) => v.lines));
    const stood = lines.filter((l) => l.to - l.from >= 300);
    assert.ok(stood.length > 20, 'enough lines to look for');
    assert.deepEqual(stood.filter((l) => !kept.has(l.text)).map((l) => l.text), []);
  });
}

test('saves in quick succession are one version, as before', async () => {
  for (const who of ['live editing', 'saves of the web app', 'a visitor with a public edit link']) {
    const { page, write } = await WRITERS[who]();
    const clock = new Clock(page);
    for (let i = 0; i < 10; i++) {
      await write([`word ${i}`]);
      await clock.pass(2);
    }
    assert.deepEqual((await versions(page)).map((v) => v.lines.join()), ['word 9'], who);
  }
});

test('a save that waited for the page’s lock until the version was five minutes old does not go into it', async () => {
  const save = { live: 'SELECT version FROM collab_materialise_doc($1, $2, 1, $3)', stored: `SELECT id FROM merge_page_version($1, 'x', NULL, $2::jsonb, 'x')` };
  for (const how of ['live', 'stored'] as const) {
    const page = await newPage();
    await writeDoc(app, ann, page, doc(['before']));
    const [{ id }] = await versions(page);
    // now() is when a transaction began, before the wait.
    await superC.query('BEGIN');
    await superC.query(`SELECT set_config('app.user_id', $1, true)`, [ann.userId]);
    await superC.query(`UPDATE page_versions SET created_at = clock_timestamp() - interval '5 minutes', merged_at = now() WHERE page_id = $1`, [page]);
    await superC.query(save[how], how === 'live' ? [page, JSON.stringify(doc(['after'])), ann.userId] : [id, JSON.stringify(doc(['after']))]);
    await superC.query('COMMIT');
    assert.equal((await versions(page))[0].lines.join(), 'before', how);
  }
});

test('two people live, one after the other: each version has the name of who began it, and an old one is not renamed', async () => {
  const page = await newPage();
  const clock = new Clock(page);
  let version = 0;
  for (const [who, words] of [[ann, 'ann 1'], [ann, 'ann 2'], [ben, 'ben 1'], [ben, 'ben 2'], [ann, 'ann 3']] as const) {
    ({ version } = await materializeDocBlock(who.userId, page, JSON.stringify(doc([words])), version));
    await clock.pass(180);
  }
  // Ben's first save came six minutes after ann's first one: it does not go into her version.
  assert.deepEqual((await versions(page)).map((v) => `${v.by}: ${v.lines.join()}`), ['ann: ann 2', 'ben: ben 2', 'ann: ann 3']);
});

test('two people who save in turns without live editing: nobody’s save goes into the other’s version', async () => {
  const page = await newPage();
  const clock = new Clock(page);
  for (let i = 0; i < 6; i++) {
    await writeDoc(app, i % 2 ? ben : ann, page, doc([`turn ${i}`]));
    await clock.pass(60);
  }
  assert.deepEqual((await versions(page)).map((v) => `${v.by}: ${v.lines.join()}`), ['ann: turn 0', 'ben: turn 1', 'ann: turn 2', 'ben: turn 3', 'ann: turn 4', 'ben: turn 5']);
});

test('an hour with everything in it: what ben deleted early on comes back, and the history before that stays as it is', async () => {
  const page = await newPage();
  const clock = new Clock(page);
  const connection = (await call('POST', `/workspaces/${ann.workspaceId}/connections`, ann, { kind: 'custom', name: 'five', level: 'edit' })).body as unknown as { id: string; signingSecret: string };
  const append = async (text: string) => {
    const payload = JSON.stringify({ action: 'append', pageId: page, document: doc([text]) });
    const at = String(Math.floor(Date.now() / 1000));
    const headers = {
      'content-type': 'application/json',
      'x-jotbury-signature': signWebhookPayload(connection.signingSecret, at, payload),
      'x-jotbury-timestamp': at,
      'x-jotbury-delivery': randomUUID(),
    };
    const res = await app.inject({ method: 'POST', url: `/hooks/${connection.id}`, headers, payload });
    assert.equal(res.statusCode, 200, res.body);
  };
  const visit = await visitor(page);
  const block = async () => ((await call('GET', `/pages/${page}/blocks`, ann)).body as unknown as { id: string; version: number; content: string }[])[0];
  const live = async (who: Actor, change: (lines: string[]) => string[]) => {
    const now = await block();
    const lines = now ? (JSON.parse(now.content) as ReturnType<typeof doc>).content.map((p) => p.content.map((t) => t.text).join('')) : [];
    assert.equal((await materializeDocBlock(who.userId, page, JSON.stringify(doc(change(lines))), now?.version ?? 0)).conflict, false);
  };
  let before: Version[] = [];
  const check = async () => {
    const now = await versions(page);
    assertUntouched(before.filter((v) => v.age >= 300), now);
    before = now;
  };
  for (let minute = 0; minute < 60; minute++) {
    if (minute === 0) await live(ann, () => ['Plan of ann', 'x']);
    else if (minute === 8) await live(ben, (l) => l.filter((x) => x !== 'Plan of ann'));
    else if (minute === 20) await append('by a connection');
    else if (minute === 25) assert.equal((await call('PATCH', `/pages/${page}`, ben, { title: 'Renamed' })).status, 200);
    else if (minute === 30) assert.equal((await visit(['a visitor', 'x'])).status, 200);
    else if (minute === 31) assert.equal((await visit(['a visitor goes on', 'x'])).status, 200);
    else await live(minute % 2 ? ann : ben, (l) => [...l.slice(0, 3), `minute ${minute}`]);
    await clock.pass(60);
    await check();
  }
  assert.deepEqual((await versions(page)).filter((v) => v.reason !== 'edit').map((v) => v.reason), ['connection_write', 'title']);
  const lost = (await versions(page)).filter((v) => v.lines.includes('Plan of ann')).at(-1);
  assert.ok(lost, 'a version with the deleted paragraph');
  assert.ok(!(await block()).content.includes('Plan of ann'));
  assert.equal((await call('POST', `/pages/${page}/versions/${lost.id}/restore`, ann)).status, 200);
  assert.ok((await block()).content.includes('Plan of ann'));
  const now = await versions(page);
  assertUntouched(before, now);
  assert.deepEqual([now.length, now.at(-1)!.reason, now.at(-1)!.by], [before.length + 1, 'restore', 'ann']);
  // Whoever writes on begins a version of its own: the restored one stays.
  await live(ben, (l) => [...l, 'after it']);
  assertUntouched(now, await versions(page));
});

for (const [who, other] of [['live editing', 'visitor'], ['visitor', 'live editing']] as const) {
  test(`${who}: what the other side (${other}) saves in between neither lengthens the five minutes nor is written over`, async () => {
    const page = await newPage();
    const clock = new Clock(page);
    const visit = await visitor(page);
    const save = {
      'live editing': async (lines: string[]) => {
        const { rows } = await superC.query(`SELECT version FROM blocks WHERE page_id = $1 AND type = 'doc'`, [page]);
        assert.equal((await materializeDocBlock(ann.userId, page, JSON.stringify(doc(lines)), (rows[0]?.version as number | undefined) ?? 0)).conflict, false);
      },
      visitor: async (lines: string[]) => assert.equal((await visit(lines)).status, 200),
    };
    // Every forty seconds for twenty minutes; the other side saves once, when the first version is 220 s old.
    for (let i = 0; i < 30; i++) {
      await save[who]([`save ${i}`]);
      await clock.pass(i === 5 ? 20 : 40);
      if (i !== 5) continue;
      await save[other](['in between']);
      await clock.pass(20);
    }
    const all = await versions(page);
    // The first version ends with the one in between. After that each holds five minutes, counted from its own first save.
    assert.deepEqual(all.map((v) => v.lines.join()), ['save 5', 'in between', 'save 13', 'save 21', 'save 29']);
    assert.deepEqual(all.map((v) => v.link), all.map((v) => (v.lines.join() === 'in between') === (other === 'visitor')));
    assert.ok(all.every((v) => v.age - v.rest < 300), 'no version took saves for five minutes or longer');
  });
}

test('the budget of visitors: their hour counts twelve times, an hour of members not at all', async () => {
  const page = await newPage();
  const clock = new Clock(page);
  const save = await visitor(page);
  await superC.query(`UPDATE page_shares SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [page]);
  await superC.query(
    `INSERT INTO page_versions (id, workspace_id, page_id, author_kind, reason, content, content_hash, created_at)
     SELECT gen_random_uuid()::text, workspace_id, id, 'system', 'edit', '{}'::jsonb, 'share:somebody', now() - interval '10 hours' FROM pages, generate_series(1, 1987) WHERE id = $1`,
    [page],
  );
  let saves = 0;
  const visits = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const res = await save([`visitor ${(saves += 1)}`]);
      if (res.status !== 200) return `${res.status} after ${i} saves`;
      await clock.pass(40);
    }
    return 'all saved';
  };
  assert.equal(await visits(90), 'all saved');
  assert.equal((await versions(page)).filter((v) => v.link).length, 1987 + 12);
  let { version } = (await superC.query(`SELECT version FROM blocks WHERE page_id = $1`, [page])).rows[0] as { version: number };
  for (let i = 0; i < 90; i++) {
    ({ version } = await materializeDocBlock(ben.userId, page, JSON.stringify(doc([`ben ${i}`])), version));
    await clock.pass(40);
  }
  assert.equal((await versions(page)).filter((v) => !v.link).length, 12);
  // One is left, and saves go into it for five minutes. The next one needs another.
  assert.equal(await visits(20), '429 after 8 saves');
});

test('a member and a visitor who save in turns: the budget of visitors is the limit for both', async () => {
  const page = await newPage();
  const clock = new Clock(page);
  const save = await visitor(page);
  await superC.query(`UPDATE page_shares SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [page]);
  await superC.query(
    `INSERT INTO page_versions (id, workspace_id, page_id, author_kind, reason, content, content_hash, created_at)
     SELECT gen_random_uuid()::text, workspace_id, id, 'system', 'edit', '{}'::jsonb, 'share:somebody', now() - interval '10 hours' FROM pages, generate_series(1, 1980) WHERE id = $1`,
    [page],
  );
  let version = 0;
  const member = async (words: string) => {
    ({ version } = await materializeDocBlock(ben.userId, page, JSON.stringify(doc([words])), version));
    await clock.pass(5);
  };
  let turns = 0;
  for (; turns < 50; turns++) {
    await member(`ben ${turns}`);
    const res = await save([`visitor ${turns}`]);
    if (res.status !== 200) break;
    ({ version } = (await superC.query(`SELECT version FROM blocks WHERE page_id = $1`, [page])).rows[0] as { version: number });
    await clock.pass(5);
  }
  assert.equal(turns, 20, 'each save of the visitor used one of the twenty entries that were left');
  const members = async () => (await versions(page)).filter((v) => !v.link).length;
  assert.equal(await members(), 20 + 1);
  // From here on nothing cuts the member's versions short any more: 40 saves in 200 seconds go into the one that is open.
  for (let i = 0; i < 40; i++) await member(`ben alone ${i}`);
  assert.equal(await members(), 20 + 1);
});

test('typing live without a pause is written to the page after thirty seconds, and again after the next thirty', async () => {
  const page = await newPage();
  const real = Date.now;
  let ahead = 0;
  mock.method(Date, 'now', () => real() + ahead);
  const editor = await connectEditor(base, ann.token, page);
  const stored = async () => String((await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [page])).rows[0]?.content);
  const waits = () => (getRoomForTest(page) as unknown as { materializeTimer: { _idleTimeout: number } | null }).materializeTimer?._idleTimeout ?? 0;
  const taken = async (words: string) => {
    editor.type(words);
    await until(`the server has taken in ${words}`, () => getRoomForTest(page)!.doc.getXmlFragment('default').toString().includes(words));
  };
  for (const round of ['first', 'second']) {
    await taken(`${round} word`);
    assert.equal(waits(), 3000, 'whoever pauses for three seconds');
    ahead += 28_000;
    await taken(`${round} at 28 s`);
    assert.ok(waits() > 0 && waits() <= 2000, `at 28 s the save is due in ${waits()} ms`);
    ahead += 2_000;
    await taken(`${round} at 30 s`);
    // Typing goes on: somebody who waited for a pause would wait for ever.
    const typing = setInterval(() => editor.type('on'), 100);
    try {
      await until(`${round}: saved without a pause`, async () => (await stored()).includes(`${round} at 30 s`));
    } finally {
      clearInterval(typing);
    }
    await until('what came last is saved too', async () => getRoomForTest(page)?.dirtyMaterialize === false);
  }
  editor.ws.close();
});

test('two people type live for an hour and never pause: what one of them deleted early on is brought back', async () => {
  const page = await newPage();
  const clock = new Clock(page);
  const real = Date.now;
  let ahead = 0;
  mock.method(Date, 'now', () => real() + ahead);
  const [a, b] = [await connectEditor(base, ann.token, page), await connectEditor(base, ben.token, page)];
  const stored = async () => String((await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [page])).rows[0]?.content);
  a.type('Plan of ann');
  await until('ben sees it', () => b.text().includes('Plan of ann'));
  for (let half = 0; half < 120; half++) {
    const [from, to] = half % 2 ? [a, b] : [b, a];
    if (half === 20) {
      const all = b.doc.getXmlFragment('default');
      all.delete(all.toArray().findIndex((p) => p.toString().includes('Plan of ann')), 1);
    }
    from.type(`half minute ${half},`);
    await until('the other one sees it', () => to.text().includes(`half minute ${half},`));
    ahead += 30_000;
    await clock.pass(30);
    to.type(`and ${half},`);
    await until('it is saved', async () => (await stored()).includes(`and ${half},`));
  }
  mock.restoreAll();
  for (const editor of [a, b]) editor.ws.close();
  await until('nobody is on the page any more', () => getRoomClientCount(page) === 0);
  assert.ok(!(await stored()).includes('Plan of ann'));
  const list = (await call('GET', `/pages/${page}/versions?limit=50`, ann)).body as unknown as { items: { id: string }[] };
  assert.ok(list.items.length >= 12 && list.items.length <= 13, `${list.items.length} versions of one hour`);
  let found = '';
  for (const { id } of list.items) {
    const one = await call('GET', `/pages/${page}/versions/${id}`, ann);
    if (JSON.stringify(one.body.content).includes('Plan of ann')) { found = id; break; }
  }
  assert.ok(found, 'a version with the deleted paragraph');
  const before = await versions(page);
  assert.equal((await call('POST', `/pages/${page}/versions/${found}/restore`, ann)).status, 200);
  assert.ok((await stored()).includes('Plan of ann'));
  assertUntouched(before, await versions(page));
});

test('the list of versions does not read the documents: it says how much room each takes on the disk', async () => {
  const page = await newPage();
  const text = 'The same words over and over again. '.repeat(3000);
  await writeDoc(app, ann, page, doc([text]));
  await call('PATCH', `/pages/${page}`, ann, { title: 'Renamed' });
  const { items } = (await call('GET', `/pages/${page}/versions`, ann)).body as unknown as { items: { sizeBytes: number }[] };
  const { rows } = await superC.query('SELECT pg_column_size(content) AS n FROM page_versions WHERE page_id = $1', [page]);
  assert.deepEqual(items.map((v) => v.sizeBytes), rows.map((r) => r.n as number));
  assert.ok(items[0].sizeBytes > 0 && items[0].sizeBytes < text.length / 2, `${items[0].sizeBytes} bytes`);
  // The same further down the list.
  const first = (await call('GET', `/pages/${page}/versions?limit=1`, ann)).body as unknown as { nextCursor: string };
  const rest = (await call('GET', `/pages/${page}/versions?limit=1&cursor=${first.nextCursor}`, ann)).body as unknown as { items: { sizeBytes: number }[] };
  assert.deepEqual(rest.items, [items[1]]);
});
