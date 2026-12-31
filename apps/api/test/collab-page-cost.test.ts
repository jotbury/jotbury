// src/collab/page-cost.ts and work-budget.ts: who answers for how much of the work that a batch of edits makes (LE-2).

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { IdOwners } from '../src/collab/id-owners.ts';
import { Attempt, PageCost } from '../src/collab/page-cost.ts';
import { EXTRA_WORK_MS, extraWorkLeft, forgetWork, restFromLive, restingFor, useExtraWork } from '../src/collab/work-budget.ts';
import { setSlownessForTest, TooMuchWork } from '../src/collab/work-limit.ts';
import { collected } from './helpers/collab-room.ts';
import { manyWaitingParts } from './helpers/yjs-attacks.ts';

let now = 0;
/** This much processor time goes by. The clock goes on as always, so the attempts have PATIENCE to be independent of it. */
const work = (ms: number) => void (now += ms * 1000);
const PATIENCE = 20;
const usedBy = (...people: string[]) => people.map((who) => Math.round(EXTRA_WORK_MS - extraWorkLeft(who)));

beforeEach(() => {
  forgetWork();
  setSlownessForTest(1);
  now = 0;
  mock.method(process, 'threadCpuUsage', () => ({ user: now, system: 0 }));
});
afterEach(() => {
  mock.restoreAll();
  setSlownessForTest(null);
});

const record = (parts: number, client: number) => Y.convertUpdateFormatV1ToV2(manyWaitingParts(parts, client));
const from = (userId: string, update = collected(900)) => ({ client: { userId }, update });
const roomWith = (cost = new PageCost()) => ({ doc: new Y.Doc(), lastGoodState: null, ids: new IdOwners(), cost, batchAttempt: 0 });

test('what waited is paid for by those who left it, by how much each has waiting, and never by who typed the next letter', () => {
  const waiting = new Map([['early', record(10, 901)], ['attacker', record(10_000, 900)]]);
  const attempt = new Attempt(roomWith(), [from('typist')], waiting, new Map(), PATIENCE);
  attempt.takeIn(() => {
    attempt.turnTo('typist');
    work(1);
    attempt.turnTo(null);
    work(90);
  });
  attempt.settle(true);
  assert.deepEqual(usedBy('typist', 'early', 'attacker'), [1, 0, 88]); // 2 ms are free
});

test('somebody whose edits wait from now on answers for what waits as well, by what they have sent', () => {
  const parked = new Map<string, Uint8Array[]>();
  const attempt = new Attempt(roomWith(), [from('attacker', manyWaitingParts(5_000, 900)), from('typist')], new Map([['early', record(10, 901)]]), parked, PATIENCE);
  attempt.takeIn(() => {
    attempt.turnTo('attacker');
    parked.set('attacker', []);
    attempt.turnTo(null);
    work(83);
  });
  attempt.settle(true);
  assert.deepEqual(usedBy('typist', 'early', 'attacker'), [0, 0, 80]); // 3 ms are free
});

test('nothing waits: the senders answer for all of it', () => {
  const attempt = new Attempt(roomWith(), [from('typist')], new Map(), new Map(), PATIENCE);
  attempt.takeIn(() => work(52));
  attempt.settle(true);
  assert.deepEqual(usedBy('typist'), [50]);
});

test('a page that is slow to read because of parts of an unknown author: whoever had something waiting pays', () => {
  const room = roomWith();
  const result = new Y.Doc();
  Y.applyUpdate(result, collected(900, 3));
  const attempt = new Attempt(room, [from('typist')], new Map([['attacker', record(3, 900)]]), new Map(), PATIENCE);
  attempt.takeIn(() => attempt.turnTo('typist'));
  attempt.read(result, () => work(72));
  attempt.settle(true);
  assert.deepEqual(usedBy('typist', 'attacker'), [0, 70]);
  assert.equal(Math.round(room.cost.readingOver), 70);
});

test('somebody alone may use the work that they have left, several together may not: whose it is has to be found out', () => {
  const tried = (...people: string[]) => () => new Attempt(roomWith(), people.map((who) => from(who)), new Map(), new Map(), PATIENCE).takeIn(() => work(150));
  assert.doesNotThrow(tried('one'));
  assert.throws(tried('one', 'other'), TooMuchWork);
});

/** A try at edits of one person, up to where they are taken in. */
function tryOf(room: ReturnType<typeof roomWith>, patience = PATIENCE): Attempt {
  const attempt = new Attempt(room, [from('one')], new Map(), new Map(), patience);
  attempt.copy(() => {});
  return attempt;
}

/** An attempt that got only `ms` of processor time until the clock stopped it. */
function stoppedAfter(room: ReturnType<typeof roomWith>, ms: number, { phase = 'takeIn', patience = PATIENCE } = {}): void {
  const attempt = tryOf(room, patience);
  const starved = () => {
    work(ms);
    for (;;);
  };
  assert.throws(() => (phase === 'takeIn' ? attempt.takeIn(starved) : attempt.findCulprit(1, starved)), TooMuchWork);
  attempt.settle(false);
  assert.ok(room.cost.busy > 1, 'it is tried again, with patience');
}

test('stopped because the machine is busy: what it has used counts once, and is no less to use for the next try', () => {
  const room = roomWith();
  stoppedAfter(room, 400);
  assert.deepEqual(usedBy('one'), [398]); // 2 are free
  stoppedAfter(room, 300);
  assert.deepEqual(usedBy('one'), [398], 'as much as before, for the same edits');
  const attempt = tryOf(room);
  attempt.takeIn(() => work(700));
  attempt.settle(true);
  assert.deepEqual(usedBy('one'), [698]);
  const next = tryOf(room);
  next.takeIn(() => work(102));
  next.settle(true);
  assert.deepEqual(usedBy('one'), [798], 'other edits count anew');
});

test('stopped because the machine is busy, in a Node that cannot tell the time of one thread: nobody pays', () => {
  const { threadCpuUsage } = process;
  Object.assign(process, { threadCpuUsage: undefined });
  try {
    stoppedAfter(roomWith(), 0, { patience: 1 });
  } finally {
    Object.assign(process, { threadCpuUsage });
  }
  assert.deepEqual(usedBy('one'), [0]);
});

test('stopped because the machine is busy, while it was found out who broke a rule: that is tried again as well', () => {
  stoppedAfter(roomWith(), 1, { phase: 'findCulprit' });
  assert.deepEqual(usedBy('one'), [0]);
});

test('the names of those who used extra work are few: the one who did so first is forgotten when there are too many', () => {
  restFromLive('first');
  for (let i = 0; i < 9_999; i++) useExtraWork(`person ${i}`, 1);
  assert.ok(restingFor('first') > 0);
  useExtraWork('one more', 1);
  assert.equal(restingFor('first'), 0);
  assert.equal(extraWorkLeft('person 0'), EXTRA_WORK_MS - 1);
});
