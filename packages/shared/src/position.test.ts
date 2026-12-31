import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALPHABET, positionAfter, positionsBetween, positionsFor } from './position.ts';

const MIDDLE = '500000000000';
const ascending = (keys: string[]) => keys.every((k, i) => i === 0 || keys[i - 1] < k);

test('a list starts in the middle and an appended key is the same length as the one before it', () => {
  assert.equal(positionAfter(null), MIDDLE);
  const keys = [positionAfter(null)];
  for (let i = 1; i < 5000; i++) keys.push(positionAfter(keys[i - 1]));
  assert.equal(keys[4999].length, 12, 'five thousand appends do not make a key longer');
  assert.ok(ascending(keys));
});

test('an append after an older key of letters, or at the end of the numbers, extends the key once', () => {
  assert.equal(positionAfter('VVV'), `VVV${MIDDLE}`);
  assert.equal(positionAfter(`VVV${MIDDLE}`), 'VVV500001000000');
  assert.equal(positionAfter('999999999999'), `999999999999${MIDDLE}`);
  assert.equal(positionAfter('999998999999'), '999999999999');
  assert.equal(positionAfter('line\nbreak'), `line\nbreak${MIDDLE}`);
});

test('an older key that happens to end in digits is counted on like a new one, whatever is before them', () => {
  assert.equal(positionAfter('a0123456789012'), 'a0123457789012');
  assert.equal(positionAfter('aB12'), `aB12${MIDDLE}`, 'too few digits for a number');
  assert.equal(positionAfter('500000000000000000'), '500000000001000000', 'more digits than a key has');
  assert.equal(positionsBetween('a0123456789012', 'a0123456789014')[0], 'a0123456789013');
  assert.deepEqual(positionsBetween('a0123456789012', 'aB'), ['a0123457789012', `a0123456789012${MIDDLE}`]);
});

test('between two numbered neighbours: the middle first, then a longer key when they touch', () => {
  assert.equal(positionsBetween('500000000000', '500001000000')[0], '500000500000');
  const touching = positionsBetween('500000000000', '500000000001');
  assert.equal(touching[0], '500000000000', 'no number in between: the database refuses this one');
  assert.equal(touching.at(-1), `500000000000${MIDDLE}`);
  assert.deepEqual(positionsBetween('500000000000', `500000000000${MIDDLE}`)[0], '500000000000250000000000');
});

test('next to keys of letters the candidates extend the key before, or take the start of the numbers', () => {
  assert.deepEqual(positionsBetween('V', 'VV'), [`V${MIDDLE}`, `V${MIDDLE}`]);
  assert.deepEqual(positionsBetween(null, 'V'), ['050000000000']);
  assert.deepEqual(positionsBetween('V', null), [`V${MIDDLE}`]);
  assert.deepEqual(positionsBetween(null, null), [MIDDLE]);
  assert.deepEqual(positionsBetween('V', MIDDLE), [`V${MIDDLE}`, `V${MIDDLE}`]);
});

test('before the first key: one step lower, or half way to zero when there is less than a step', () => {
  assert.equal(positionsBetween(null, MIDDLE)[0], '499999000000');
  assert.equal(positionsBetween(null, '000000000008')[0], '000000000004');
});

test('the version before 2026-12-22 has room for four appends after a key made here (it renumbers past 16 characters)', () => {
  assert.equal(positionAfter(null).length + 4, 16);
  assert.equal(Number((10n ** 12n - BigInt(MIDDLE)) / (BigInt(positionAfter(MIDDLE)) - BigInt(MIDDLE))), 500_000, 'appends before a key grows');
});

test('about sixty inserts at one spot fit before the list must be renumbered; the first 19 do not make a key longer', () => {
  const fits = (b: string, a: string) => positionsBetween(b, a).find((k) => k > b && k < a);
  const [before, after] = positionsFor(2);
  const count = (step: (key: string) => string | undefined, start: string) => {
    let n = 0;
    let longest = 0;
    let short = 0;
    for (let key = step(start); key !== undefined && n < 100; key = step(key)) {
      n++;
      longest = Math.max(longest, key.length);
      if (longest === 12) short++;
    }
    return { n, longest, short };
  };
  assert.deepEqual(count((key) => fits(before, key), after), { n: 59, longest: 24, short: 19 }, 'each directly after the same key');
  assert.deepEqual(count((key) => fits(key, after), before), { n: 100, longest: 24, short: 20 }, 'each directly before the same key');
});

test('a renumbered list is ascending, evenly spaced around the middle, and made only of allowed characters', () => {
  assert.deepEqual(positionsFor(0), []);
  assert.deepEqual(positionsFor(1), [MIDDLE]);
  assert.deepEqual(positionsFor(3), ['499999000000', MIDDLE, '500001000000']);
  const many = positionsFor(20000);
  assert.ok(ascending(many));
  assert.equal(new Set(many.map((k) => k.length)).size, 1);
  assert.ok([...many[0]].every((c) => ALPHABET.includes(c)));
});
