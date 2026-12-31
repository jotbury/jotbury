// The tickets that open a live connection, and the suspensions from a page's live editing: how long they are good for, and that
// neither piles up in memory. Without a database. The clock is the test's own, from before the module starts its timer.
import { beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';

mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 11, 26) });
const { banUserFromCollab, clearCollabTicketState, consumeCollabTicket, createCollabTicket, isUserBannedFromCollab, ownerOfCollabTicket } = await import(
  '../src/collab/tickets.ts'
);

const MINUTE = 60_000;
/** As in tickets.ts: so many suspensions are kept at most, and from so many tickets on the expired ones are cleared away. */
const MOST_BANS = 10_000;
const TICKETS_TO_CLEAR = 1_000;

beforeEach(clearCollabTicketState);

/** What is taken out of the stores while `run` runs. */
function takenOut(run: () => void): unknown[] {
  const taken: unknown[] = [];
  const own = Map.prototype.delete;
  const spy = mock.method(Map.prototype, 'delete', function (this: Map<unknown, unknown>, key: unknown) {
    const there = own.call(this, key);
    if (there) taken.push(key);
    return there;
  });
  try {
    run();
  } finally {
    spy.mock.restore();
  }
  return taken;
}

test('a ticket opens its own page once, for the person and the session it was made for', () => {
  const { ticket, expiresIn } = createCollabTicket('ann', 'plan', 3, 'laptop');
  assert.equal(expiresIn, 30);
  assert.deepEqual(ownerOfCollabTicket(ticket), { sub: 'ann', cv: 3, sid: 'laptop' });
  assert.deepEqual(consumeCollabTicket(ticket, 'plan'), { userId: 'ann', credentialVersion: 3, sessionId: 'laptop' });
  assert.equal(consumeCollabTicket(ticket, 'plan'), null, 'used up');
  assert.equal(ownerOfCollabTicket(ticket), null);
});

test('a ticket for another page, an old one and an invented one open nothing', () => {
  const other = createCollabTicket('ann', 'plan', 1).ticket;
  assert.equal(consumeCollabTicket(other, 'diary'), null);
  assert.equal(consumeCollabTicket(other, 'plan'), null, 'used up by the attempt');
  const late = createCollabTicket('ann', 'plan', 1).ticket;
  mock.timers.tick(29_999);
  assert.equal(ownerOfCollabTicket(late)?.sub, 'ann');
  mock.timers.tick(1);
  assert.equal(ownerOfCollabTicket(late), null);
  assert.equal(consumeCollabTicket(late, 'plan'), null);
  for (const invented of ['', 'x', 'x'.repeat(257)]) assert.equal(consumeCollabTicket(invented, 'plan'), null);
});

test('tickets nobody used are cleared away once there are many, and the good ones stay', () => {
  for (let i = 1; i < TICKETS_TO_CLEAR; i++) createCollabTicket(`person ${i}`, 'plan', 1);
  mock.timers.tick(20_000);
  const good = createCollabTicket('ann', 'plan', 1).ticket;
  mock.timers.tick(10_000);
  assert.equal(takenOut(() => createCollabTicket('bob', 'plan', 1)).length, TICKETS_TO_CLEAR - 1);
  assert.equal(takenOut(() => createCollabTicket('bob', 'plan', 1)).length, 0, 'there are few now');
  assert.equal(consumeCollabTicket(good, 'plan')?.userId, 'ann');
});

test('a suspension is for one person on one page, and ends by itself', () => {
  banUserFromCollab('plan', 'bob');
  assert.equal(isUserBannedFromCollab('plan', 'bob'), true);
  assert.equal(isUserBannedFromCollab('plan', 'ann'), false);
  assert.equal(isUserBannedFromCollab('diary', 'bob'), false);
  mock.timers.tick(10 * MINUTE - 1);
  assert.equal(isUserBannedFromCollab('plan', 'bob'), true);
  mock.timers.tick(1);
  assert.equal(isUserBannedFromCollab('plan', 'bob'), false);
});

test('suspensions that are over are cleared away every five minutes, also when nobody asks for them', () => {
  banUserFromCollab('plan', 'short', MINUTE);
  banUserFromCollab('plan', 'long', 60 * MINUTE);
  assert.deepEqual(takenOut(() => mock.timers.tick(5 * MINUTE)), ['plan:short']);
  assert.equal(isUserBannedFromCollab('plan', 'long'), true);
});

test('with the most suspensions there can be, those that are over make room first, then the oldest', () => {
  banUserFromCollab('plan', 'oldest', 60 * MINUTE);
  for (let i = 2; i < MOST_BANS; i++) banUserFromCollab('plan', `short ${i}`, MINUTE);
  banUserFromCollab('plan', 'second', 60 * MINUTE);
  mock.timers.tick(MINUTE);
  assert.equal(takenOut(() => banUserFromCollab('plan', 'new', 60 * MINUTE)).length, MOST_BANS - 2);
  assert.equal(isUserBannedFromCollab('plan', 'oldest'), true, 'not let in because others were suspended');

  for (let i = 3; i < MOST_BANS; i++) banUserFromCollab('plan', `long ${i}`, 60 * MINUTE);
  assert.deepEqual(takenOut(() => banUserFromCollab('plan', 'one more', 60 * MINUTE)), ['plan:oldest']);
  assert.deepEqual(['oldest', 'second', 'new', 'one more'].map((who) => isUserBannedFromCollab('plan', who)), [false, true, true, true]);
});
