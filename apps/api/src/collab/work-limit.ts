import vm from 'node:vm';
import * as Y from 'yjs';

// Yjs has many ways to turn a small and valid update into minutes of work: thousands of inserts at one place, thousands
// of splits, ids nobody has seen, formats that are never closed, one letter that releases what an earlier message left
// waiting. All of it runs on the thread that serves everybody, so 60 kB from one editor stopped the whole server for
// 25 seconds (review 2026-12-22). What an update costs depends on the document it meets, so it cannot be told from the
// update. It is therefore tried on a copy of the document, as before, and stopped there when it takes too long.

/** Whether Node can tell the processor time of this one thread: from 22.19 on. */
export const perThread = (): boolean => typeof process.threadCpuUsage === 'function';

let seen = { process: 0, clock: 0, ms: 0 };

/**
 * Milliseconds of processor time that this thread has used so far. Unlike the clock it stands still while other programs
 * run, and it leaves out the other threads of the process, where passwords are checked and garbage is collected.
 *
 * A Node that cannot tell has the time of the whole process, which is too much while such a thread is busy, and the clock,
 * which is too much while the machine is. This thread has used no more than either says since the last call.
 */
export function cpuMs(): number {
  if (perThread()) {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  }
  const { user, system } = process.cpuUsage();
  const now = { process: (user + system) / 1000, clock: performance.now() };
  seen = { ...now, ms: seen.ms + Math.min(now.process - seen.process, now.clock - seen.clock) };
  return seen.ms;
}

/** What `slowness` takes on the machine the limits were measured on. */
const MEASURED_ON_MS = 0.62;
/** The limits are never lower than they were measured, and never more than four times as high, whatever comes out: the
 *  1,000 ms a minute for one person (work-budget.ts) are 4,000 then. Honest work was seen to need half, so it still fits
 *  on a machine that is eight times as slow. */
const MAX_SLOWNESS = 4;

/** Thrown by `limited` in place of the result. What `work` was changing is half changed: throw it away. */
export class TooMuchWork extends Error {
  readonly usedMs: number;
  /** 0, or when it was stopped by the clock without having had its processor time, because the machine is busy: the
   *  patience with which it would get that now. */
  readonly starved: number;
  constructor(usedMs: number, limitMs: number, starved: number) {
    super(`stopped after ${Math.round(usedMs)} ms of work, ${Math.round(limitMs)} ms allowed`);
    this.usedMs = usedMs;
    this.starved = starved;
  }
}

let slow: number | null = null;

/**
 * How many times slower this machine is than the one the limits were measured on (an Apple M5 Ultra), from 1 to 4. Found
 * out once by a piece of ordinary work, in about 50 ms, at its best of 40 times, when it is compiled and undisturbed.
 */
export function slowness(): number {
  if (slow !== null) return slow;
  const page = new Y.Doc();
  page.getXmlFragment('default').insert(0, Array.from({ length: 500 }, (_, i) => {
    const line = new Y.XmlElement('paragraph');
    line.insert(0, [new Y.XmlText(`line ${i} of an ordinary page`)]);
    return line;
  }));
  const state = Y.encodeStateAsUpdate(page);
  let best = Infinity;
  for (let i = 0; i < 40; i++) {
    const start = cpuMs();
    const copy = new Y.Doc();
    Y.applyUpdate(copy, state);
    Y.encodeStateAsUpdate(copy);
    best = Math.min(best, cpuMs() - start);
  }
  slow = Math.min(MAX_SLOWNESS, Math.max(1, best / MEASURED_ON_MS));
  return slow;
}

export function setSlownessForTest(times: number | null): void {
  slow = times;
}

const script = new vm.Script(`globalThis[Symbol.for('jotbury.limited')]()`);
/** More would not help: a machine that busy cannot serve anybody. */
const MAX_PATIENCE = 20;
/** With patience `limited` may take this long by the clock, in ms of the machine the limits were measured on. Should the
 *  machine no longer be busy then, all of it is work, and nobody else is served meanwhile. */
const PATIENT_MS = 2_000;
const HANDOVER = Symbol.for('jotbury.limited');
const shared = globalThis as unknown as Record<symbol, (() => void) | undefined>;

/**
 * Runs `work`, which must not wait for anything, and stops it when it has used `limitMs` of processor time. Being
 * stopped is no exception inside `work`: no catch or finally of it runs, so it may only change what is thrown away then.
 *
 * Node can only stop by the clock. `patience` says how many times longer than `limitMs` that may take: 1, or more for
 * another try after the machine was too busy (TooMuchWork.starved). Should it no longer be busy then, endless work goes
 * on that much longer, but no longer than PATIENT_MS. Measured: 0.05 to 0.1 ms on top of the work.
 */
export function limited<T>(limitMs: number, work: () => T, patience = 1): T {
  let result!: T;
  shared[HANDOVER] = () => {
    result = work();
  };
  const start = cpuMs();
  try {
    const clockMs = Math.max(limitMs, Math.min(limitMs * patience, PATIENT_MS * slowness()));
    script.runInThisContext({ timeout: Math.ceil(clockMs), displayErrors: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
    const used = cpuMs() - start;
    // Without the time of this thread nobody knows who used it: only a stop with patience is held against the work.
    const starved = used < limitMs * 0.75 || (!perThread() && patience === 1);
    throw new TooMuchWork(used, limitMs, starved ? Math.min(MAX_PATIENCE, (1.5 * patience * limitMs) / used) : 0);
  } finally {
    shared[HANDOVER] = undefined; // or the last document would be kept alive
  }
  const used = cpuMs() - start;
  if (used > limitMs && perThread()) throw new TooMuchWork(used, limitMs, 0);
  return result;
}
