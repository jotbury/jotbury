// The processor time that the server measures, as a test wants it to be, whatever this machine is doing meanwhile.
// After mock.restoreAll() the real time counts again.
import { mock } from 'node:test';
import * as Y from 'yjs';
import { Attempt } from '../../src/collab/page-cost.ts';
import { slowness } from '../../src/collab/work-limit.ts';

type Used = ReturnType<typeof process.threadCpuUsage>;
const measured = (change: (now: Used, first: Used) => Used) => {
  const real = process.threadCpuUsage;
  const first = real.call(process);
  return mock.method(process, 'threadCpuUsage', () => change(real.call(process), first));
};

/** From here on only `share` of what is used is measured, as on a machine that others use too. */
export function busyMachine(share: number): () => void {
  const part = (now: number, first: number) => first + (now - first) * share;
  const spy = measured((now, first) => ({ user: part(now.user, first.user), system: part(now.system, first.system) }));
  return () => spy.mock.restore();
}

/** From here on every copy of a page takes that many ms longer, in ms of the machine the limits were measured on. */
export function copyingTakes(ms: () => number): void {
  let more = 0;
  measured(({ user, system }) => ({ user: user + more, system }));
  const { copy } = Attempt.prototype;
  mock.method(Attempt.prototype, 'copy', function (this: Attempt, work: () => unknown) {
    return copy.call(this, () => {
      const result = work();
      more += ms() * 1000 * slowness();
      return result;
    });
  } as never);
}

/** From here on processor time is counted, not measured: each time that Yjs writes down or takes in a part of a document costs
 *  `ms`, and reading one eight times as much, about as it really is. The same work costs the same then, however often this
 *  machine is interrupted in it. */
export function everyPartTakes(ms: number): () => void {
  let used = 0;
  const count = (on: object, name: string, times: number) => {
    const real = Reflect.get(on, name) as (...args: unknown[]) => unknown;
    Reflect.set(on, name, function (this: unknown, ...args: unknown[]) {
      used += times * ms * 1000;
      return real.apply(this, args);
    });
    return () => Reflect.set(on, name, real);
  };
  const counted = [
    count(Y.Item.prototype, 'write', 1),
    count(Y.Item.prototype, 'integrate', 1),
    count(Y.XmlElement.prototype, 'getAttributes', 8),
    count(Y.XmlText.prototype, 'toDelta', 8),
  ];
  const spy = measured((_now, first) => ({ user: first.user + used, system: first.system }));
  return () => {
    for (const end of counted) end();
    spy.mock.restore();
  };
}
