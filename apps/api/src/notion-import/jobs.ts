// In-memory job manager for "From Notion" imports.
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NOTION_IMPORT_MAX_CHOSEN,
  type NotionImportFindings,
  type NotionImportItem,
  type NotionImportLink,
  type NotionImportStatus,
  type NotionImportFailure,
} from '@jotbury/shared';
import { logInfo, logWarn } from '../log.ts';
import { withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, requireRole } from '../permissions.ts';
import type { WorkerAnswer, WorkerTask } from './worker.ts';

const WORKER_PATH = fileURLToPath(new URL('./worker.ts', import.meta.url));

export type NotionImportRefusalCode = 'wrong_step' | 'import_running' | 'busy' | 'bad_ids';

export class NotionImportRefused extends Error {
  readonly code: NotionImportRefusalCode;
  readonly httpStatus: number;

  constructor(code: NotionImportRefusalCode) {
    super(code);
    this.name = 'NotionImportRefused';
    this.code = code;
    this.httpStatus = code === 'bad_ids' ? 400 : 409;
  }
}

export interface WorkerHandle {
  send(msg: WorkerTask | 'stop'): void;
  kill(signal?: NodeJS.Signals): void;
  onMessage(cb: (answer: WorkerAnswer) => void): void;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export interface NotionImportLimits {
  maxWorkers: number;
  maxFolders: number;
  idleTimeoutMs: number;
  finishedTimeoutMs: number;
  listTimeoutMs: number;
  readTimeoutMs: number;
  importTimeoutMs: number;
  stopGraceMs: number;
  roleCheckMs: number;
  /** Else the setting, read when a folder is made. */
  baseDir?: string;
}

export interface NotionImportsOptions {
  startWorker?: () => WorkerHandle;
  now?: () => number;
  limits?: Partial<NotionImportLimits>;
  hasManageRole?: (userId: string, workspaceId: string) => Promise<boolean>;
}

const FOLDER_PREFIX = 'job-';

const DEFAULT_BASE_DIR = (): string =>
  process.env.NOTION_IMPORT_DIR && process.env.NOTION_IMPORT_DIR.trim().length > 0
    ? process.env.NOTION_IMPORT_DIR
    : path.join(os.tmpdir(), 'jotbury-notion-import');

const DEFAULT_LIMITS = (): NotionImportLimits => ({
  maxWorkers: 2,
  maxFolders: 4,
  idleTimeoutMs: 30 * 60 * 1000,
  finishedTimeoutMs: 24 * 60 * 60 * 1000,
  listTimeoutMs: 10 * 60 * 1000,
  readTimeoutMs: 6 * 60 * 60 * 1000,
  importTimeoutMs: 6 * 60 * 60 * 1000,
  stopGraceMs: 15 * 1000,
  roleCheckMs: 15 * 1000,
});

function defaultStartWorker(): WorkerHandle {
  const child = fork(WORKER_PATH, [], {
    execArgv: ['--max-old-space-size=1024'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: process.env,
  });
  return {
    send(msg) {
      // A child that is gone: its exit says so. Without this the failed send would end the server.
      if (child.connected) child.send(msg, () => {});
    },
    kill(signal) {
      child.kill(signal);
    },
    onMessage(cb) {
      child.on('message', (raw) => {
        if (raw && typeof raw === 'object') cb(raw as WorkerAnswer);
      });
    },
    onExit(cb) {
      child.once('exit', (code, signal) => cb(code, signal));
      // One that could not be started has no exit, and may give more than one error.
      child.on('error', () => {
        if (child.pid === undefined) cb(1, null);
      });
    },
  };
}

async function defaultHasManageRole(userId: string, workspaceId: string): Promise<boolean> {
  try {
    await withIdentity(userId, (tx) => requireRole(tx, userId, workspaceId, 'members.manage'));
    return true;
  } catch (err) {
    if (err instanceof ForbiddenError || err instanceof NotFoundError) return false;
    throw err;
  }
}

function removeDirQuietly(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // It is removed at the next start of the server, but somebody should know that the disk fills up.
    logWarn({ msg: 'notion import folder could not be removed', code: 'failed' });
  }
}

export function removeLeftovers(baseDir?: string): void {
  const root = baseDir ?? DEFAULT_BASE_DIR();
  try {
    if (!fs.existsSync(root)) return;
    for (const entry of fs.readdirSync(root)) {
      if (!entry.startsWith(FOLDER_PREFIX)) continue; // the folder is a setting, and may hold something else
      removeDirQuietly(path.join(root, entry));
    }
  } catch {
    // ignore startup cleanup failure
  }
}

type JobStep = 'listing' | 'choose' | 'reading' | 'preview' | 'importing' | 'done' | 'failed';
type ActiveStep = 'listing' | 'reading' | 'importing';

interface RunningWorker {
  handle: WorkerHandle;
  during: ActiveStep;
  answered: boolean;
  exited: boolean;
  stopping: boolean;
  timedOut: boolean;
  timeoutTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  roleTimer: NodeJS.Timeout | null;
}

interface Job {
  id: string;
  userId: string;
  workspaceId: string;
  copyId: string;
  step: JobStep;
  key: string | null;
  dir: string | null;
  items: NotionImportItem[];
  ids: string[];
  done: number;
  total: number;
  findings: NotionImportFindings | null;
  refused?: 'import_already_running';
  links: NotionImportLink[];
  failedDuring?: ActiveStep;
  failedCode?: NotionImportFailure;
  expireTimer: NodeJS.Timeout | null;
  worker: RunningWorker | null;
  removed: boolean;
}

function isActiveStep(step: JobStep): step is ActiveStep {
  return step === 'listing' || step === 'reading' || step === 'importing';
}

function statusOf(job: Job): NotionImportStatus {
  switch (job.step) {
    case 'listing':
      return { job: job.id, step: 'listing' };
    case 'choose':
      return { job: job.id, step: 'choose', items: job.items };
    case 'reading':
      return { job: job.id, step: 'reading', done: job.done };
    case 'preview':
      return {
        job: job.id,
        step: 'preview',
        ...(job.refused ? { refused: job.refused } : {}),
        ...(job.findings ?? { counts: { pages: 0, tables: 0, rows: 0, files: 0 }, notes: [], missed: [], missedMore: 0 }),
      };
    case 'importing':
      return { job: job.id, step: 'importing', done: job.done, total: job.total };
    case 'done':
      return {
        job: job.id,
        step: 'done',
        links: job.links,
        ...(job.findings ?? { counts: { pages: 0, tables: 0, rows: 0, files: 0 }, notes: [], missed: [], missedMore: 0 }),
      };
    case 'failed':
      return {
        job: job.id,
        step: 'failed',
        during: job.failedDuring ?? 'listing',
        code: job.failedCode ?? 'failed',
      };
  }
}

export class NotionImports {
  private readonly jobs = new Map<string, Job>();
  private readonly activeWorkers = new Set<RunningWorker>();
  private readonly heldFolders = new Set<string>();
  private readonly startWorker: () => WorkerHandle;
  private readonly limits: NotionImportLimits;
  private readonly hasManageRole: (userId: string, workspaceId: string) => Promise<boolean>;

  constructor(opts: NotionImportsOptions = {}) {
    this.startWorker = opts.startWorker ?? defaultStartWorker;
    this.limits = { ...DEFAULT_LIMITS(), ...opts.limits };
    this.hasManageRole = opts.hasManageRole ?? defaultHasManageRole;
  }

  private clearExpireTimer(job: Job): void {
    if (job.expireTimer) {
      clearTimeout(job.expireTimer);
      job.expireTimer = null;
    }
  }

  private clearWorkerTimers(rw: RunningWorker): void {
    if (rw.timeoutTimer) {
      clearTimeout(rw.timeoutTimer);
      rw.timeoutTimer = null;
    }
    if (rw.killTimer) {
      clearTimeout(rw.killTimer);
      rw.killTimer = null;
    }
    if (rw.roleTimer) {
      clearInterval(rw.roleTimer);
      rw.roleTimer = null;
    }
  }

  private releaseFolder(dir: string | null): void {
    if (!dir) return;
    this.heldFolders.delete(dir);
    removeDirQuietly(dir);
  }

  private scheduleExpiry(job: Job, ms: number): void {
    this.clearExpireTimer(job);
    job.expireTimer = setTimeout(() => {
      if (this.jobs.get(job.userId) !== job) return;
      this.forgetJob(job);
    }, ms);
    job.expireTimer.unref();
  }

  private forgetJob(job: Job): void {
    job.removed = true;
    job.key = null;
    this.clearExpireTimer(job);
    if (this.jobs.get(job.userId) === job) {
      this.jobs.delete(job.userId);
    }
    if (job.worker && !job.worker.exited) {
      this.stopWorker(job, job.worker);
    } else if (job.dir) {
      this.releaseFolder(job.dir);
      job.dir = null;
    }
  }

  private stopWorker(job: Job, rw: RunningWorker): void {
    if (rw.exited || rw.stopping) return;
    rw.stopping = true;
    if (rw.timeoutTimer) {
      clearTimeout(rw.timeoutTimer);
      rw.timeoutTimer = null;
    }
    if (rw.roleTimer) {
      clearInterval(rw.roleTimer);
      rw.roleTimer = null;
    }
    try {
      rw.handle.send('stop');
    } catch {
      // worker may already be closing
    }
    this.killAfterGrace(job, rw);
  }

  private killAfterGrace(job: Job, rw: RunningWorker): void {
    if (rw.killTimer) clearTimeout(rw.killTimer);
    rw.killTimer = setTimeout(() => {
      if (rw.exited) return;
      logWarn({
        msg: 'notion import worker killed after stop grace',
        step: rw.during,
        code: 'stopped',
        userId: job.userId,
        workspaceId: job.workspaceId,
      });
      try {
        rw.handle.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, this.limits.stopGraceMs);
    rw.killTimer.unref();
  }

  private createJobFolder(): string {
    const baseDir = this.limits.baseDir ?? DEFAULT_BASE_DIR();
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(baseDir, 0o700);
    const dir = fs.mkdtempSync(path.join(baseDir, FOLDER_PREFIX));
    fs.chmodSync(dir, 0o700);
    this.heldFolders.add(dir);
    return dir;
  }

  private launchWorker(job: Job, during: ActiveStep, task: WorkerTask): void {
    let handle: WorkerHandle;
    try {
      handle = this.startWorker();
    } catch {
      job.key = null;
      job.step = 'failed';
      job.failedDuring = during;
      job.failedCode = 'failed';
      this.releaseFolder(job.dir);
      job.dir = null;
      this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
      logWarn({ msg: 'notion import worker did not start', step: during, code: 'failed', userId: job.userId, workspaceId: job.workspaceId });
      return;
    }
    const rw: RunningWorker = {
      handle,
      during,
      answered: false,
      exited: false,
      stopping: false,
      timedOut: false,
      timeoutTimer: null,
      killTimer: null,
      roleTimer: null,
    };
    job.worker = rw;
    this.activeWorkers.add(rw);

    const timeoutMs =
      during === 'listing'
        ? this.limits.listTimeoutMs
        : during === 'reading'
          ? this.limits.readTimeoutMs
          : this.limits.importTimeoutMs;
    rw.timeoutTimer = setTimeout(() => {
      if (rw.exited || rw.answered || job.worker !== rw || job.removed) return;
      rw.timedOut = true;
      job.key = null;
      job.step = 'failed';
      job.failedDuring = during;
      job.failedCode = 'too_slow';
      logWarn({
        msg: 'notion import timed out',
        step: during,
        code: 'too_slow',
        userId: job.userId,
        workspaceId: job.workspaceId,
      });
      this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
      this.stopWorker(job, rw);
    }, timeoutMs);
    rw.timeoutTimer.unref();

    if (during === 'importing') {
      let checking = false;
      rw.roleTimer = setInterval(() => {
        if (checking || rw.exited || rw.stopping || job.removed || job.worker !== rw || job.step !== 'importing') {
          return;
        }
        checking = true;
        void this.hasManageRole(job.userId, job.workspaceId)
          .then((allowed) => {
            if (allowed || rw.exited || rw.stopping || job.removed || job.worker !== rw || job.step !== 'importing') {
              return;
            }
            job.key = null;
            job.step = 'failed';
            job.failedDuring = 'importing';
            job.failedCode = 'stopped';
            logWarn({
              msg: 'notion import stopped after role removal',
              step: 'importing',
              code: 'stopped',
              userId: job.userId,
              workspaceId: job.workspaceId,
            });
            this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
            this.stopWorker(job, rw);
          })
          .catch(() => {
            logWarn({
              msg: 'notion import role check failed',
              step: 'importing',
              code: 'failed',
              userId: job.userId,
              workspaceId: job.workspaceId,
            });
          })
          .finally(() => {
            checking = false;
          });
      }, this.limits.roleCheckMs);
      rw.roleTimer.unref();
    }

    handle.onMessage((answer) => {
      // Told to stop: the person has been told so, and whatever it still says does not change that.
      if (rw.stopping || rw.exited || job.removed || job.worker !== rw || this.jobs.get(job.userId) !== job) return;
      if ('progress' in answer) {
        if (job.step === 'reading') {
          job.done = answer.progress;
        } else if (job.step === 'importing') {
          job.done = answer.progress;
          if (answer.total !== undefined) job.total = answer.total;
        }
        return;
      }

      if (rw.answered) return;
      rw.answered = true;
      this.clearWorkerTimers(rw);
      rw.handle.send('stop'); // it waits for this, so that its end does not overtake its answer
      this.killAfterGrace(job, rw); // it must not keep its place

      const s = answer.status;
      if (rw.during === 'listing') {
        if (s.step === 'choose') {
          job.step = 'choose';
          job.items = s.items;
          this.scheduleExpiry(job, this.limits.idleTimeoutMs);
          logInfo({
            msg: 'notion import listed',
            step: 'choose',
            code: undefined,
            userId: job.userId,
            workspaceId: job.workspaceId,
          });
        } else {
          job.key = null;
          job.step = 'failed';
          job.failedDuring = 'listing';
          job.failedCode = s.step === 'failed' ? s.code : 'failed';
          this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
          logWarn({
            msg: 'notion import failed',
            step: 'listing',
            code: job.failedCode,
            userId: job.userId,
            workspaceId: job.workspaceId,
          });
        }
        return;
      }

      if (rw.during === 'reading') {
        if (s.step === 'preview') {
          job.step = 'preview';
          job.refused = undefined;
          job.findings = {
            counts: s.counts,
            notes: s.notes,
            missed: s.missed,
            missedMore: s.missedMore,
          };
          this.scheduleExpiry(job, this.limits.idleTimeoutMs);
          logInfo({
            msg: 'notion import preview ready',
            step: 'preview',
            code: undefined,
            userId: job.userId,
            workspaceId: job.workspaceId,
          });
        } else {
          job.step = 'failed';
          job.failedDuring = 'reading';
          job.failedCode = s.step === 'failed' ? s.code : 'failed';
          this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
          logWarn({
            msg: 'notion import failed',
            step: 'reading',
            code: job.failedCode,
            userId: job.userId,
            workspaceId: job.workspaceId,
          });
        }
        return;
      }

      if (s.step === 'failed' && s.code === 'import_already_running') {
        job.step = 'preview';
        job.refused = 'import_already_running';
        this.scheduleExpiry(job, this.limits.idleTimeoutMs);
        logWarn({
          msg: 'notion import lock busy',
          step: 'preview',
          code: 'import_already_running',
          userId: job.userId,
          workspaceId: job.workspaceId,
        });
      } else if (s.step === 'done') {
        job.step = 'done';
        job.links = s.links;
        job.findings = {
          counts: s.counts,
          notes: s.notes,
          missed: s.missed,
          missedMore: s.missedMore,
        };
        this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
        logInfo({
          msg: 'notion import finished',
          step: 'done',
          code: undefined,
          userId: job.userId,
          workspaceId: job.workspaceId,
        });
      } else {
        job.step = 'failed';
        job.failedDuring = 'importing';
        job.failedCode = s.step === 'failed' ? s.code : 'failed';
        this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
        logWarn({
          msg: 'notion import failed',
          step: 'importing',
          code: job.failedCode,
          userId: job.userId,
          workspaceId: job.workspaceId,
        });
      }
    });

    handle.onExit(() => {
      if (rw.exited) return;
      rw.exited = true;
      this.clearWorkerTimers(rw);
      this.activeWorkers.delete(rw);
      if (job.worker === rw) job.worker = null;

      if (!rw.answered && !job.removed && this.jobs.get(job.userId) === job && isActiveStep(job.step)) {
        const during = job.step;
        job.key = null;
        job.step = 'failed';
        job.failedDuring = during;
        job.failedCode = rw.timedOut ? 'too_slow' : 'failed';
        this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
        logWarn({
          msg: 'notion import worker exited early',
          step: during,
          code: job.failedCode,
          userId: job.userId,
          workspaceId: job.workspaceId,
        });
      }

      // Keep the folder only while the job can still import from it.
      if (!job.worker && (job.removed || job.step === 'done' || job.step === 'failed')) {
        this.releaseFolder(job.dir);
        job.dir = null;
      }
    });

    handle.send(task);
  }

  status(userId: string, workspaceId: string): NotionImportStatus {
    const job = this.jobs.get(userId);
    if (!job || job.workspaceId !== workspaceId) {
      return { job: '', step: 'none' };
    }
    if (job.step === 'choose' || job.step === 'preview') {
      this.scheduleExpiry(job, this.limits.idleTimeoutMs);
    }
    return statusOf(job);
  }

  connect(userId: string, workspaceId: string, key: string): NotionImportStatus {
    const existing = this.jobs.get(userId);
    if (existing && isActiveStep(existing.step)) {
      throw new NotionImportRefused('import_running');
    }
    if (this.activeWorkers.size >= this.limits.maxWorkers) {
      throw new NotionImportRefused('busy');
    }
    if (existing) {
      this.forgetJob(existing);
    }

    const job: Job = {
      id: crypto.randomUUID(),
      userId,
      workspaceId,
      copyId: crypto.randomUUID(),
      step: 'listing',
      key,
      dir: null,
      items: [],
      ids: [],
      done: 0,
      total: 0,
      findings: null,
      links: [],
      expireTimer: null,
      worker: null,
      removed: false,
    };
    this.jobs.set(userId, job);
    logInfo({
      msg: 'notion import started',
      step: 'listing',
      code: undefined,
      userId,
      workspaceId,
    });
    this.launchWorker(job, 'listing', { do: 'list', key });
    return statusOf(job);
  }

  read(userId: string, workspaceId: string, jobId: string, ids: string[]): NotionImportStatus {
    const job = this.jobs.get(userId);
    if (!job || job.workspaceId !== workspaceId || job.id !== jobId || job.step !== 'choose' || !job.key) {
      throw new NotionImportRefused('wrong_step');
    }
    if (ids.length < 1 || ids.length > NOTION_IMPORT_MAX_CHOSEN) {
      throw new NotionImportRefused('bad_ids');
    }
    const allowed = new Set(job.items.map((item) => item.id));
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (!allowed.has(id)) throw new NotionImportRefused('bad_ids');
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    if (this.activeWorkers.size >= this.limits.maxWorkers || this.heldFolders.size >= this.limits.maxFolders) {
      throw new NotionImportRefused('busy');
    }

    const key = job.key;
    // Key leaves the job synchronously on every exit from 'choose'.
    job.key = null;
    job.dir = this.createJobFolder();
    job.ids = unique;
    job.step = 'reading';
    job.done = 0;
    this.clearExpireTimer(job);

    logInfo({
      msg: 'notion import reading',
      step: 'reading',
      code: undefined,
      userId,
      workspaceId,
    });
    this.launchWorker(job, 'reading', {
      do: 'read',
      key,
      ids: unique,
      dir: job.dir,
      workspaceId,
      userId,
      copyId: job.copyId,
    });
    return statusOf(job);
  }

  start(userId: string, workspaceId: string, jobId: string): NotionImportStatus {
    const job = this.jobs.get(userId);
    if (!job || job.workspaceId !== workspaceId || job.id !== jobId || job.step !== 'preview' || !job.dir) {
      throw new NotionImportRefused('wrong_step');
    }
    if (this.activeWorkers.size >= this.limits.maxWorkers) {
      throw new NotionImportRefused('busy');
    }

    job.step = 'importing';
    job.refused = undefined;
    job.done = 0;
    job.total = 0;
    this.clearExpireTimer(job);

    logInfo({
      msg: 'notion import importing',
      step: 'importing',
      code: undefined,
      userId,
      workspaceId,
    });
    this.launchWorker(job, 'importing', {
      do: 'import',
      ids: job.ids,
      dir: job.dir,
      workspaceId,
      userId,
      copyId: job.copyId,
    });
    return statusOf(job);
  }

  stop(userId: string, workspaceId: string, jobId: string): NotionImportStatus {
    const job = this.jobs.get(userId);
    if (!job || job.workspaceId !== workspaceId || job.id !== jobId) {
      throw new NotionImportRefused('wrong_step');
    }

    job.key = null;
    this.clearExpireTimer(job);

    if (job.step === 'importing') {
      job.step = 'failed';
      job.failedDuring = 'importing';
      job.failedCode = 'stopped';
      logWarn({
        msg: 'notion import stopped',
        step: 'importing',
        code: 'stopped',
        userId,
        workspaceId,
      });
      this.scheduleExpiry(job, this.limits.finishedTimeoutMs);
      if (job.worker && !job.worker.exited) {
        this.stopWorker(job, job.worker);
      } else {
        this.releaseFolder(job.dir);
        job.dir = null;
      }
      return statusOf(job);
    }

    logInfo({
      msg: 'notion import cancelled',
      step: job.step,
      code: 'stopped',
      userId,
      workspaceId,
    });
    this.forgetJob(job);
    return { job: '', step: 'none' };
  }

  async closeAll(): Promise<void> {
    const jobs = [...this.jobs.values()];
    const workers = [...this.activeWorkers];
    this.jobs.clear();

    for (const job of jobs) {
      job.removed = true;
      job.key = null;
      this.clearExpireTimer(job);
    }
    for (const rw of workers) {
      this.clearWorkerTimers(rw);
      try {
        rw.handle.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    // A killed worker is gone at once, but not before this function goes on. Its folder is removed when it has ended.
    for (const end = Date.now() + 2_000; workers.some((rw) => !rw.exited) && Date.now() < end; ) {
      await new Promise((ok) => setTimeout(ok, 10));
    }
    for (const job of jobs) job.dir = null;
    for (const dir of [...this.heldFolders]) {
      this.releaseFolder(dir);
    }
    this.activeWorkers.clear();
  }
}

export const notionImports = new NotionImports();
