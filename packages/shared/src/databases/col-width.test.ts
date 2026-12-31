import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  MIN_COLUMN_WIDTH,
  MAX_COLUMN_WIDTH,
  defaultColumnWidth,
  clampColumnWidth,
  autoFitWidth,
} from './col-width.ts';

const measure = (s: string): number => s.length * 8;

describe('MIN_COLUMN_WIDTH / MAX_COLUMN_WIDTH', () => {
  it('exports 80 and 720', () => {
    assert.equal(MIN_COLUMN_WIDTH, 80);
    assert.equal(MAX_COLUMN_WIDTH, 720);
  });
});

describe('defaultColumnWidth', () => {
  it('title → 260', () => assert.equal(defaultColumnWidth('title'), 260));
  it('text → 220', () => assert.equal(defaultColumnWidth('text'), 220));
  it('number → 120', () => assert.equal(defaultColumnWidth('number'), 120));
  it('checkbox → 80', () => assert.equal(defaultColumnWidth('checkbox'), 80));
  it('select → 160', () => assert.equal(defaultColumnWidth('select'), 160));
  it('multi_select → 200', () => assert.equal(defaultColumnWidth('multi_select'), 200));
  it('status → 150', () => assert.equal(defaultColumnWidth('status'), 150));
  it('date → 170', () => assert.equal(defaultColumnWidth('date'), 170));
  it('person → 170', () => assert.equal(defaultColumnWidth('person'), 170));
  it('url → 220', () => assert.equal(defaultColumnWidth('url'), 220));
  it('email → 220', () => assert.equal(defaultColumnWidth('email'), 220));
  it('phone → 150', () => assert.equal(defaultColumnWidth('phone'), 150));
  it('relation → 200', () => assert.equal(defaultColumnWidth('relation'), 200));
  it('rollup → 150', () => assert.equal(defaultColumnWidth('rollup'), 150));
  it('formula → 170', () => assert.equal(defaultColumnWidth('formula'), 170));
  it('autonumber → 110', () => assert.equal(defaultColumnWidth('autonumber'), 110));
  it('created_time → 170', () => assert.equal(defaultColumnWidth('created_time'), 170));
  it('last_edited_time → 170', () => assert.equal(defaultColumnWidth('last_edited_time'), 170));
  it('created_by → 150', () => assert.equal(defaultColumnWidth('created_by'), 150));
  it('last_edited_by → 150', () => assert.equal(defaultColumnWidth('last_edited_by'), 150));
  it('empty string → 170', () => assert.equal(defaultColumnWidth(''), 170));
  it('unknown string → 170', () => assert.equal(defaultColumnWidth('fancy_type'), 170));
});

describe('clampColumnWidth', () => {
  it('rounds 79.6 → 80', () => assert.equal(clampColumnWidth(79.6), 80));
  it('rounds 720.4 → 720', () => assert.equal(clampColumnWidth(720.4), 720));
  it('clamps below MIN to 80', () => assert.equal(clampColumnWidth(50), 80));
  it('clamps above MAX to 720', () => assert.equal(clampColumnWidth(800), 720));
  it('NaN → 170', () => assert.equal(clampColumnWidth(NaN), 170));
  it('Infinity → 170', () => assert.equal(clampColumnWidth(Infinity), 170));
  it('-Infinity → 170', () => assert.equal(clampColumnWidth(-Infinity), 170));
  it('exact 80 stays 80', () => assert.equal(clampColumnWidth(80), 80));
  it('exact 720 stays 720', () => assert.equal(clampColumnWidth(720), 720));
});

describe('autoFitWidth', () => {
  it('header wider than content', () => {
    const w = autoFitWidth('text', 'AVeryLongHeader', ['short'], measure);
    assert.equal(w, 172);
  });

  it('content wider than header', () => {
    const w = autoFitWidth('text', 'Hi', ['xxxxxxxxxxxxxxxxxxxx'], measure);
    assert.equal(w, 188);
  });

  it('empty samples list → content is 0, uses header', () => {
    const w = autoFitWidth('text', 'Header', [], measure);
    assert.equal(w, 120);
  });

  it('empty string sample treated as 0 wide (no +28)', () => {
    const w = autoFitWidth('text', 'H', [''], measure);
    assert.equal(w, 120);
  });

  it('non-empty sample gets +28', () => {
    const w = autoFitWidth('text', 'H', ['x'], measure);
    assert.equal(w, 120);
  });

  it('sample at index 49 counts', () => {
    const samples = Array<string>(49).fill('');
    samples[49] = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const w = autoFitWidth('text', 'H', samples, measure);
    assert.equal(w, 480);
  });

  it('sample at index 50 is ignored', () => {
    const samples = Array<string>(51).fill('');
    samples[50] = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const w = autoFitWidth('text', 'H', samples, measure);
    assert.ok(w < 480);
  });

  it('measure returning NaN is treated as 0', () => {
    const badMeasure = (_: string): number => NaN;
    const w = autoFitWidth('text', 'H', ['x'], badMeasure);
    assert.equal(w, 120);
  });

  it('non-title type capped at 480', () => {
    const long = 'x'.repeat(100);
    const w = autoFitWidth('text', 'H', [long], measure);
    assert.equal(w, 480);
  });

  it('title type can reach MAX_COLUMN_WIDTH', () => {
    const long = 'x'.repeat(200);
    const w = autoFitWidth('title', 'H', [long], measure);
    assert.equal(w, 720);
  });

  it('checkbox lower bound is 80 (Math.min(80,120))', () => {
    const w = autoFitWidth('checkbox', 'H', [], measure);
    assert.equal(w, 80);
  });

  it('text lower bound is 120 (Math.min(220,120))', () => {
    const w = autoFitWidth('text', 'H', [], measure);
    assert.equal(w, 120);
  });

  it('number lower bound is 120 (Math.min(120,120))', () => {
    const w = autoFitWidth('number', 'H', [], measure);
    assert.equal(w, 120);
  });

  it('autonumber lower bound is 110 (Math.min(110,120))', () => {
    const w = autoFitWidth('autonumber', 'H', [], measure);
    assert.equal(w, 110);
  });
});

describe('defaultColumnWidth ignores inherited object keys', () => {
  it('returns the fallback for names that exist on Object.prototype', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      assert.equal(defaultColumnWidth(name), 170, name);
    }
  });
});
