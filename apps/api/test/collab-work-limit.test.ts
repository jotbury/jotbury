// The time limit for work on a throwaway copy of a live document (review 2026-12-22, LE-2).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import * as Y from 'yjs';
import { closeDatabasePools } from '../src/db.ts';
import { takeIn } from '../src/collab/take-in.ts';
import { validateYDoc } from '../src/collab/validate.ts';
import { cpuMs, limited, setSlownessForTest, slowness, TooMuchWork } from '../src/collab/work-limit.ts';
import { ordinaryBatch } from './helpers/ordinary-batch.ts';
import { ATTACKS, pageOf } from './helpers/yjs-attacks.ts';

after(closeDatabasePools);

/** Waits without using the processor, as a thread does that does not get its turn. */
const waitIdle = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const work = (ms: number): void => {
  for (const start = cpuMs(); cpuMs() - start < ms; );
};
const stopped = (run: () => unknown): TooMuchWork => {
  try {
    run();
  } catch (err) {
    if (err instanceof TooMuchWork) return err;
    throw err;
  }
  assert.fail('it was not stopped');
};

test('work within the limit gives its result, and what it throws is thrown', () => {
  assert.equal(limited(1_000, () => 'done'), 'done');
  const mine = new RangeError('from the work');
  assert.throws(() => limited(1_000, () => { throw mine; }), (err) => err === mine);
  assert.throws(() => limited(1_000, () => { throw null; }), (err) => err === null);
});

test('endless work is stopped at the limit, and neither catch nor finally of it runs', () => {
  const ran: string[] = [];
  const start = cpuMs();
  const err = stopped(() => limited(50, () => {
    try {
      for (;;);
    } catch {
      ran.push('catch');
    } finally {
      ran.push('finally');
    }
  }));
  assert.ok(cpuMs() - start < 500, `stopped after ${cpuMs() - start} ms`);
  assert.deepEqual(ran, []);
  assert.ok(err.usedMs > 0);
  assert.match(err.message, /^stopped after \d+ ms of work, 50 ms allowed$/);
});

test('work that waited for the processor is told apart from work that was too much', () => {
  assert.equal(stopped(() => limited(50, () => waitIdle(5_000))).starved > 0, true);
  // It ran past the clock's limit, but the processor time is what counts: with patience it gets it.
  assert.equal(limited(100, () => (waitIdle(150), work(20), 'done'), 10), 'done');
  // Patience is for the clock only. Work that uses more than the limit is too much, finished or not.
  assert.equal(stopped(() => limited(20, () => work(60), 100)).starved, 0);
});

test('a Node that cannot tell the time of one thread: other threads of the process are not held against the work', (t) => {
  t.after(() => void (process.threadCpuUsage = threadCpuUsage));
  const { threadCpuUsage } = process;
  Object.assign(process, { threadCpuUsage: undefined });
  const before = cpuMs();
  work(30);
  assert.ok(cpuMs() - before >= 30, 'time is still measured');
  const idle = cpuMs();
  waitIdle(200);
  assert.ok(cpuMs() - idle < 100, 'waiting is no work');

  const other = new Worker('for (;;);', { eval: true });
  t.after(() => other.terminate());
  return new Promise<void>((resolve) => other.once('online', resolve)).then(() => {
    assert.equal(stopped(() => limited(50, () => waitIdle(5_000))).starved > 0, true, 'the other thread was busy, not this one');
    assert.equal(limited(50, () => (waitIdle(150), 'done'), 10), 'done');
    assert.equal(stopped(() => limited(20, () => work(5_000), 10)).starved, 0, 'endless work has had its chance');
  });
});

test('patience has an end: should the machine be free again at that moment, all of it is work that nobody else gets', (t) => {
  t.after(() => setSlownessForTest(null));
  setSlownessForTest(0.1); // at most 200 ms then
  const start = cpuMs();
  assert.equal(stopped(() => limited(50, () => work(5_000), 20)).starved, 0);
  assert.ok(cpuMs() - start < 400, `${cpuMs() - start} ms`);
  assert.equal(limited(3_000, () => (work(250), 'done'), 1), 'done', 'more than that only without patience');
});

test('the speed of the machine raises the limits at most fourfold, and never lowers them, whatever is measured', (t) => {
  t.after(() => setSlownessForTest(null));
  for (const [each, expected] of [[0, 1], [0.1, 1], [1.24, 2], [500, 4]] as const) {
    let now = 0;
    const clock = t.mock.method(process, 'threadCpuUsage', () => ({ user: (now += each * 1000), system: 0 }));
    setSlownessForTest(null);
    assert.equal(+slowness().toFixed(6), expected, `${each} ms for the piece of ordinary work`);
    assert.equal(+slowness().toFixed(6), expected, 'found out once');
    clock.mock.restore();
  }
});

test('stopped at any moment, it leaves nothing behind: the next ordinary batch comes out as in a fresh process', () => {
  const fresh = execFileSync(process.execPath, [join(import.meta.dirname, 'helpers/ordinary-batch.ts')], { encoding: 'utf8' }).trim();
  assert.equal(ordinaryBatch(), fresh);

  const page = pageOf(200);
  const long = pageOf(3_000);
  const updates: Record<string, Uint8Array> = { 'a long page, pasted': long };
  for (const [name, attack] of Object.entries(ATTACKS)) updates[name] = attack(4_000);
  const jobs = Object.entries(updates).map(([name, update]) => ({
    name,
    stops: 0,
    run() {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, page, 'server');
      takeIn(doc, update, 'candidate');
      Y.mergeUpdates([page, update]);
      Y.encodeStateAsUpdate(doc);
      validateYDoc(doc);
    },
  }));
  const resources = process.getActiveResourcesInfo().sort();
  for (let round = 0; round < 300; round++) {
    for (const job of jobs) {
      // The clock counts whole milliseconds, so a wait in front moves the moment by less than that.
      const limit = 0.1 + Math.random() * 6;
      const wait = Math.random();
      try {
        limited(limit, () => (work(wait), job.run()));
      } catch (err) {
        if (!(err instanceof TooMuchWork)) throw err;
        job.stops += 1;
      }
      assert.equal(ordinaryBatch(), fresh, `after ${job.name}, limit ${limit}`);
    }
  }
  for (const { name, stops } of jobs) assert.ok(stops > 200, `${name}: stopped ${stops} times`);
  assert.deepEqual(process.getActiveResourcesInfo().sort(), resources, 'no timer or handle is left');
});
