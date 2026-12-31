import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NotionImportItem } from '@jotbury/shared';
import {
  NotionImports,
  NotionImportRefused,
  removeLeftovers,
  type WorkerHandle,
} from '../src/notion-import/jobs.ts';
import { mapFailureCode, type WorkerAnswer, type WorkerTask } from '../src/notion-import/worker.ts';
import { NotionApiError } from '../src/migrate/notion-client.ts';

const KEY = 'ntn_fake_key_1234567890_abcdef';
const ITEM_A: NotionImportItem = {
  id: '3a000000-0000-4000-8000-000000000001',
  kind: 'page',
  title: 'Alpha',
  icon: '📄',
  parentId: null,
};
const ITEM_B: NotionImportItem = {
  id: '3a000000-0000-4000-8000-000000000002',
  kind: 'table',
  title: 'Beta',
  icon: null,
  parentId: ITEM_A.id,
};

interface FakeWorker {
  handle: WorkerHandle;
  sent: Array<WorkerTask | 'stop'>;
  killed: Array<NodeJS.Signals | undefined>;
  emit: (msg: WorkerAnswer) => void;
  exit: (code?: number | null) => void;
}

function makeFakeWorker(): FakeWorker {
  const sent: Array<WorkerTask | 'stop'> = [];
  const killed: Array<NodeJS.Signals | undefined> = [];
  let onMsg: ((a: WorkerAnswer) => void) | null = null;
  let onEx: ((c: number | null, s: NodeJS.Signals | null) => void) | null = null;
  return {
    sent,
    killed,
    handle: {
      send(msg) {
        sent.push(msg);
      },
      kill(sig) {
        killed.push(sig);
        setImmediate(() => onEx?.(null, 'SIGKILL'));
      },
      onMessage(cb) {
        onMsg = cb;
      },
      onExit(cb) {
        onEx = cb;
      },
    },
    emit(msg) {
      onMsg?.(msg);
    },
    exit(code = 0) {
      onEx?.(code, null);
    },
  };
}

const tempRoots: string[] = [];

function makeManager(overrides: Partial<ConstructorParameters<typeof NotionImports>[0]> = {}) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-ni-jobs-'));
  tempRoots.push(baseDir);
  const workers: FakeWorker[] = [];
  const manager = new NotionImports({
    startWorker: () => {
      const w = makeFakeWorker();
      workers.push(w);
      return w.handle;
    },
    hasManageRole: async () => true,
    ...overrides,
    limits: {
      baseDir,
      stopGraceMs: 40,
      roleCheckMs: 40,
      ...overrides.limits,
    },
  });
  return { manager, workers, baseDir };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits for something that a timer does, however busy the computer is. */
async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 5_000; !done(); await wait(5)) assert.ok(Date.now() < end, 'it never happened');
}

afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

test('full lifecycle clears key after choose, creates private folder, removes folder on done', async () => {
  const { manager, workers, baseDir } = makeManager();
  assert.deepEqual(manager.status('u1', 'w1'), { job: '', step: 'none' });

  const listed = manager.connect('u1', 'w1', KEY);
  assert.equal(listed.step, 'listing');
  assert.ok(listed.job.length > 0);
  const jobId = listed.job;
  assert.equal(manager.status('u1', 'w2').step, 'none');

  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A, ITEM_B] } });
  workers[0]!.exit(0);

  const chosen = manager.status('u1', 'w1');
  assert.equal(chosen.step, 'choose');
  assert.equal(chosen.job, jobId);

  const reading = manager.read('u1', 'w1', jobId, [ITEM_A.id, ITEM_A.id]);
  assert.equal(reading.step, 'reading');
  const readTask = workers[1]!.sent[0] as Extract<WorkerTask, { do: 'read' }>;
  assert.equal(readTask.do, 'read');
  assert.deepEqual(readTask.ids, [ITEM_A.id]);
  assert.equal(readTask.key, KEY);
  assert.ok(fs.existsSync(readTask.dir));
  assert.equal(fs.statSync(readTask.dir).mode & 0o777, 0o700);
  assert.equal(path.dirname(readTask.dir), baseDir);

  workers[1]!.emit({ progress: 3 });
  const readingStatus = manager.status('u1', 'w1');
  assert.equal(readingStatus.step, 'reading');
  if (readingStatus.step === 'reading') assert.equal(readingStatus.done, 3);

  const findings = {
    counts: { pages: 1, tables: 0, rows: 0, files: 0 },
    notes: [],
    missed: [],
    missedMore: 0,
  };
  workers[1]!.emit({ status: { job: '', step: 'preview', ...findings } });
  workers[1]!.exit(0);
  assert.equal(manager.status('u1', 'w1').step, 'preview');

  const importing = manager.start('u1', 'w1', jobId);
  assert.equal(importing.step, 'importing');
  const importTask = workers[2]!.sent[0] as Extract<WorkerTask, { do: 'import' }>;
  assert.equal(importTask.do, 'import');
  assert.equal(importTask.copyId, readTask.copyId);
  assert.equal(importTask.dir, readTask.dir);

  workers[2]!.emit({ progress: 1, total: 2 });
  const mid = manager.status('u1', 'w1');
  assert.equal(mid.step, 'importing');
  if (mid.step === 'importing') {
    assert.equal(mid.done, 1);
    assert.equal(mid.total, 2);
  }

  workers[2]!.emit({
    status: {
      job: '',
      step: 'done',
      links: [{ pageId: 'p1', title: 'Alpha', icon: '📄', kind: 'page' }],
      ...findings,
    },
  });
  workers[2]!.exit(0);

  assert.equal(manager.status('u1', 'w1').step, 'done');
  assert.equal(fs.existsSync(readTask.dir), false);
  await manager.closeAll();
});

test('refuses wrong step, old job id, bad ids, and import_running', async () => {
  const { manager, workers } = makeManager();
  const listed = manager.connect('u1', 'w1', KEY);
  assert.throws(() => manager.connect('u1', 'w1', KEY), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'import_running' && err.httpStatus === 409,
  );
  assert.throws(() => manager.read('u1', 'w1', listed.job, [ITEM_A.id]), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'wrong_step' && err.httpStatus === 409,
  );

  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  workers[0]!.exit(0);

  assert.throws(() => manager.read('u1', 'w1', 'old-job-id', [ITEM_A.id]), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'wrong_step',
  );
  assert.throws(() => manager.read('u1', 'w1', listed.job, []), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'bad_ids' && err.httpStatus === 400,
  );
  assert.throws(() => manager.read('u1', 'w1', listed.job, ['not-in-list']), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'bad_ids' && err.httpStatus === 400,
  );
  assert.throws(() => manager.start('u1', 'w1', listed.job), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'wrong_step',
  );

  const second = manager.connect('u1', 'w1', KEY);
  assert.notEqual(second.job, listed.job);
  assert.throws(() => manager.stop('u1', 'w1', listed.job), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'wrong_step',
  );
  await manager.closeAll();
});

test('limits to two running workers and frees a place only after exit', async () => {
  const { manager, workers } = makeManager();
  manager.connect('u1', 'w1', KEY);
  manager.connect('u2', 'w2', KEY);
  assert.throws(() => manager.connect('u3', 'w3', KEY), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'busy' && err.httpStatus === 409,
  );
  assert.equal(manager.status('u3', 'w3').step, 'none');

  // Sending a final status without exiting does not free the slot.
  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  assert.throws(() => manager.connect('u3', 'w3', KEY), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'busy',
  );

  workers[0]!.exit(0);
  assert.equal(manager.connect('u3', 'w3', KEY).step, 'listing');
  await manager.closeAll();
});

test('limits to four held folders and keeps job in choose when busy', async () => {
  const { manager, workers } = makeManager({ limits: { maxWorkers: 10, maxFolders: 4 } });
  const users = ['u1', 'u2', 'u3', 'u4', 'u5'];
  const jobs: string[] = [];
  for (const u of users) {
    jobs.push(manager.connect(u, 'w1', KEY).job);
  }
  for (let i = 0; i < users.length; i++) {
    workers[i]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
    workers[i]!.exit(0);
  }
  for (let i = 0; i < 4; i++) {
    assert.equal(manager.read(users[i]!, 'w1', jobs[i]!, [ITEM_A.id]).step, 'reading');
  }
  assert.throws(() => manager.read('u5', 'w1', jobs[4]!, [ITEM_A.id]), (err: unknown) =>
    err instanceof NotionImportRefused && err.code === 'busy' && err.httpStatus === 409,
  );
  assert.equal(manager.status('u5', 'w1').step, 'choose');
  await manager.closeAll();
});

test('time limit ends the job as too_slow and stops the worker', async () => {
  const { manager, workers } = makeManager({ limits: { listTimeoutMs: 30, stopGraceMs: 30 } });
  manager.connect('u1', 'w1', KEY);
  await until(() => workers[0]!.killed.length > 0);
  const s = manager.status('u1', 'w1');
  assert.equal(s.step, 'failed');
  if (s.step === 'failed') {
    assert.equal(s.during, 'listing');
    assert.equal(s.code, 'too_slow');
  }
  assert.ok(workers[0]!.sent.includes('stop'));
  assert.ok(workers[0]!.killed.includes('SIGKILL'));
  // Late answer from the timed-out worker is ignored.
  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  assert.equal(manager.status('u1', 'w1').step, 'failed');
  await manager.closeAll();
});

test('idle timeout forgets choose, early worker exit fails job', async () => {
  const { manager, workers } = makeManager({ limits: { idleTimeoutMs: 30 } });
  manager.connect('u1', 'w1', KEY);
  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  workers[0]!.exit(0);
  await wait(60);
  assert.equal(manager.status('u1', 'w1').step, 'none');

  manager.connect('u2', 'w2', KEY);
  workers[1]!.exit(1);
  const s = manager.status('u2', 'w2');
  assert.equal(s.step, 'failed');
  if (s.step === 'failed') assert.equal(s.code, 'failed');
  await manager.closeAll();
});

test('import_already_running returns job to preview with refused and keeps folder', async () => {
  const { manager, workers } = makeManager();
  const jobId = manager.connect('u1', 'w1', KEY).job;
  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  workers[0]!.exit(0);
  manager.read('u1', 'w1', jobId, [ITEM_A.id]);
  const readTask = workers[1]!.sent[0] as Extract<WorkerTask, { do: 'read' }>;
  const findings = {
    counts: { pages: 1, tables: 0, rows: 0, files: 0 },
    notes: [],
    missed: [],
    missedMore: 0,
  };
  workers[1]!.emit({ status: { job: '', step: 'preview', ...findings } });
  workers[1]!.exit(0);

  manager.start('u1', 'w1', jobId);
  workers[2]!.emit({ status: { job: '', step: 'failed', during: 'importing', code: 'import_already_running' } });
  workers[2]!.exit(0);

  const preview = manager.status('u1', 'w1');
  assert.equal(preview.step, 'preview');
  if (preview.step === 'preview') assert.equal(preview.refused, 'import_already_running');
  assert.ok(fs.existsSync(readTask.dir));

  assert.equal(manager.start('u1', 'w1', jobId).step, 'importing');
  await manager.closeAll();
});

test('stop during choose returns none, stop during importing returns failed/stopped, role loss stops import', async () => {
  let allowed = true;
  const { manager, workers } = makeManager({
    hasManageRole: async () => allowed,
    limits: { roleCheckMs: 25, stopGraceMs: 30 },
  });

  const jobA = manager.connect('u1', 'w1', KEY).job;
  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  workers[0]!.exit(0);
  assert.deepEqual(manager.stop('u1', 'w1', jobA), { job: '', step: 'none' });

  const jobB = manager.connect('u2', 'w2', KEY).job;
  workers[1]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  workers[1]!.exit(0);
  manager.read('u2', 'w2', jobB, [ITEM_A.id]);
  const readDir = (workers[2]!.sent[0] as Extract<WorkerTask, { do: 'read' }>).dir;
  workers[2]!.emit({
    status: {
      job: '',
      step: 'preview',
      counts: { pages: 1, tables: 0, rows: 0, files: 0 },
      notes: [],
      missed: [],
      missedMore: 0,
    },
  });
  workers[2]!.exit(0);
  manager.start('u2', 'w2', jobB);

  allowed = false;
  await until(() => manager.status('u2', 'w2').step === 'failed');
  const stopped = manager.status('u2', 'w2');
  assert.equal(stopped.step, 'failed');
  if (stopped.step === 'failed') {
    assert.equal(stopped.during, 'importing');
    assert.equal(stopped.code, 'stopped');
  }
  assert.ok(workers[3]!.sent.includes('stop'));
  workers[3]!.emit({ status: { job: '', step: 'done', links: [], counts: { pages: 1, tables: 0, rows: 0, files: 0 }, notes: [], missed: [], missedMore: 0 } });
  assert.equal(manager.status('u2', 'w2').step, 'failed', 'a stopped import does not turn into a finished one');
  workers[3]!.exit(0);
  assert.equal(fs.existsSync(readDir), false);
  await manager.closeAll();
});

test('removeLeftovers clears stale directories and mapFailureCode maps expected codes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-ni-leftovers-'));
  tempRoots.push(root);
  const stale = path.join(root, 'job-old');
  fs.mkdirSync(stale);
  fs.writeFileSync(path.join(stale, 'x'), 'y');
  const theirs = path.join(root, 'holiday.jpg');
  fs.writeFileSync(theirs, 'y');
  removeLeftovers(root);
  assert.equal(fs.existsSync(stale), false);
  assert.ok(fs.existsSync(theirs), 'what is not a folder of an import stays');

  assert.equal(mapFailureCode(new NotionApiError(401, 'unauthorized', 'bad')), 'bad_key');
  assert.equal(mapFailureCode(new NotionApiError(0, 'TOO_BIG', 'big')), 'too_big');
  assert.equal(mapFailureCode(new NotionApiError(0, 'NETWORK_ERROR', 'net')), 'notion_unreachable');
  assert.equal(mapFailureCode(new NotionApiError(429, 'RATE_LIMITED', 'rl')), 'notion_unreachable');
  assert.equal(mapFailureCode(new NotionApiError(500, 'SERVER_ERROR', 'srv')), 'notion_unreachable');
  assert.equal(mapFailureCode(Object.assign(new Error('busy'), { code: 'import_already_running' })), 'import_already_running');
  assert.equal(mapFailureCode(new Error('other')), 'failed');
});

test('a worker that has answered and does not end is killed, so that its place comes free', async () => {
  const { manager, workers } = makeManager();
  manager.connect('u1', 'w1', KEY);
  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  await until(() => workers[0]!.killed.includes('SIGKILL'));
  assert.equal(manager.status('u1', 'w1').step, 'choose');
  await manager.closeAll();
});

test('a worker that cannot be started, at once or a moment later, fails the job and takes nothing down', async () => {
  const { manager } = makeManager({ startWorker: () => { throw new Error('no more processes'); } });
  const s = manager.connect('u1', 'w1', KEY);
  assert.ok(s.step === 'failed' && s.code === 'failed');
  assert.equal(manager.connect('u1', 'w1', KEY).step, 'failed', 'it can be tried again');
  await manager.closeAll();

  const real = new NotionImports();
  const node = process.execPath;
  process.execPath = '/nowhere/node';
  try {
    real.connect('u1', 'w1', KEY);
  } finally {
    process.execPath = node;
  }
  await until(() => real.status('u1', 'w1').step === 'failed');
  await wait(50); // for a second error of the same worker
  await real.closeAll();
});

test('a worker of an earlier step that ends late leaves the folder to the one that uses it', async () => {
  const { manager, workers } = makeManager();
  const { job } = manager.connect('u1', 'w1', KEY);
  workers[0]!.emit({ status: { job: '', step: 'choose', items: [ITEM_A] } });
  workers[0]!.exit(0);
  manager.read('u1', 'w1', job, [ITEM_A.id]);
  const { dir } = workers[1]!.sent[0] as Extract<WorkerTask, { do: 'read' }>;
  workers[1]!.emit({ status: { job: '', step: 'preview', counts: { pages: 1, tables: 0, rows: 0, files: 0 }, notes: [], missed: [], missedMore: 0 } });
  assert.ok(workers[1]!.sent.includes('stop'), 'told that its answer has come');
  manager.start('u1', 'w1', job);
  manager.stop('u1', 'w1', job);
  workers[1]!.exit(0);
  assert.ok(fs.existsSync(dir));
  workers[2]!.exit(0);
  assert.ok(!fs.existsSync(dir));
  await manager.closeAll();
});
