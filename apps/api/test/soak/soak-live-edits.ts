// Runs the time limit of live editing (src/collab/work-limit.ts) a great many times: ordinary edits on eight pages at once,
// and attacks that are stopped at any moment between them. All the time the memory is nearly full and other threads work.
// One of our servers crashed once for a reason that was never found, and V8 rarely has to stop a script, so this looks
// for a crash, for memory or threads that keep growing, and for a stop that changes what later edits do.
//
// Started by soak-live-edits.sh. Arguments: calls, MB of other data, and that every how manieth call is an attack. Without
// any it does nothing: `node --test` starts every file in this folder.
import { pbkdf2 } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzip } from 'node:zlib';
import * as Y from 'yjs';

if (process.argv.length < 3) process.exit(0);
const { encodeIntegratedState } = await import('../../src/collab/rooms.ts');
const { takeIn } = await import('../../src/collab/take-in.ts');
const { validateYDoc } = await import('../../src/collab/validate.ts');
const { limited, TooMuchWork } = await import('../../src/collab/work-limit.ts');
const { paragraph } = await import('../helpers/collab-room.ts');
const { ordinaryBatch } = await import('../helpers/ordinary-batch.ts');
const { ATTACKS, pageOf } = await import('../helpers/yjs-attacks.ts');

const [calls, otherMb, every] = [1_000_000, 150, 20].map((usual, i) => Number(process.argv[2 + i] ?? usual));

const threads = () => (process.platform === 'linux' ? Number(/Threads:\s+(\d+)/.exec(readFileSync('/proc/self/status', 'utf8'))![1]) : 0);
const mb = (bytes: number) => Math.round(bytes / 1e6);
const expected = ordinaryBatch();
const attacks = [...Object.values(ATTACKS).map((attack) => attack(4_000)), pageOf(3_000)];

/** About 1 MB of small objects. They are replaced all the time, so that the garbage collector always has something to do. */
const small = () => Array.from({ length: 8_000 }, (_, i) => ({ i, s: `x${i}`, a: [i, i + 1] }));
const other = Array.from({ length: otherMb }, small);

let [done, stopped, again, checked, wrong] = [0, 0, 0, 0, 0];
const start = Date.now();
function report(): void {
  const { rss, heapUsed, external } = process.memoryUsage();
  const seconds = Math.round((Date.now() - start) / 1000);
  console.log(JSON.stringify({ seconds, calls: done, stopped, again, checked, wrong, rssMb: mb(rss), heapMb: mb(heapUsed), externalMb: mb(external), threads: threads() }));
}
function isWrong(what: string): void {
  wrong += 1;
  console.log(`WRONG after ${done} calls: ${what}`);
}

/** What a page does with a batch: a copy of the page, the edits, and reading the result. */
function attempt(doc: Y.Doc, update: Uint8Array, limitMs: number, patience: number): string {
  const copy = new Y.Doc();
  try {
    return limited(limitMs, () => {
      Y.applyUpdate(copy, encodeIntegratedState(doc));
      takeIn(copy, update, 'client');
      Y.encodeStateAsUpdate(copy);
      validateYDoc(copy);
      return copy.getXmlFragment('default').toString();
    }, patience);
  } finally {
    copy.destroy();
  }
}

function attack(doc: Y.Doc): void {
  try {
    attempt(doc, attacks[Math.floor(Math.random() * attacks.length)], 0.1 + Math.random() * 3, 1);
  } catch (err) {
    if (!(err instanceof TooMuchWork)) throw err;
    stopped += 1;
  }
}

/** An edit is never refused. When the machine was too busy for it, it is tried again, as in a room. */
function edit(doc: Y.Doc, update: Uint8Array): string {
  for (let patience = 1; ; ) {
    try {
      return attempt(doc, update, 2_000, patience);
    } catch (err) {
      if (!(err instanceof TooMuchWork) || err.starved === 0) throw err;
      again += 1;
      patience = err.starved;
    }
  }
}

async function page(no: number): Promise<void> {
  const lines = 5 + no * 5;
  const first = pageOf(lines, 100 + no);
  let doc = new Y.Doc();
  const typist = new Y.Doc();
  for (const each of [doc, typist]) Y.applyUpdate(each, first);
  let sent!: Uint8Array;
  typist.on('update', (update: Uint8Array) => (sent = update));
  const root = typist.getXmlFragment('default');
  for (let n = 1; done < calls; n++) {
    done += 1;
    if (n % every === 0) attack(doc);
    else {
      if (n % 7 !== 0) ((root.get(n % root.length) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'k');
      else typist.transact(() => {
        root.insert(0, [paragraph(`line ${n}`)]);
        root.delete(root.length - 1, 1);
      });
      const shown = edit(doc, sent);
      takeIn(doc, sent, 'server');
      if (shown !== doc.getXmlFragment('default').toString() || shown !== root.toString()) isWrong(`page ${no}, edit ${n}`);
    }
    if (n % 400 === 0) {
      doc.destroy(); // the last person leaves, and somebody opens the page again
      doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(typist));
    }
    if (done % 40 === 0) other[Math.floor(Math.random() * other.length)] = small();
    if (done % 1_000 === 0) {
      checked += 1;
      if (ordinaryBatch() !== expected) isWrong('the same edits do not give the same page any more');
    }
    if (done % 50_000 === 0) report();
    if (n % 4 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
}

let over = false;
/** Passwords being checked and files being packed, on other threads. */
async function otherThreads(): Promise<void> {
  while (!over) {
    await Promise.all([
      new Promise<void>((resolve) => pbkdf2('a', 'b', 2_000, 32, 'sha256', () => resolve())),
      new Promise<void>((resolve) => gzip(Buffer.alloc(200_000, 7), () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 5)),
    ]);
  }
}

console.log(`Node ${process.version}, ${process.platform} ${process.arch}, time of one thread: ${typeof process.threadCpuUsage}`);
report();
const noise = [otherThreads(), otherThreads()];
await Promise.all(Array.from({ length: 8 }, (_, no) => page(no)));
over = true;
await Promise.all(noise);
report();
console.log(wrong === 0 && stopped > 0 ? 'PASS' : 'FAIL');
process.exit(wrong === 0 && stopped > 0 ? 0 : 1);
