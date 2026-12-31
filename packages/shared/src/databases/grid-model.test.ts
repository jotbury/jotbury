import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { initialState, reduce, type GridState, type Key, type Cell } from './grid-model.ts';

function deepCopy<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

function assertUnmutated(original: GridState, result: ReturnType<typeof reduce>): void {
  assert.deepEqual(original, deepCopy(original), 'input state was mutated');
  assert.notStrictEqual(result.state, original);
}

describe('initialState', () => {
  it('returns focus null, editing false, selectedRow null', () => {
    const s = initialState(5, 3);
    assert.equal(s.rows, 5);
    assert.equal(s.cols, 3);
    assert.equal(s.focus, null);
    assert.equal(s.editing, false);
    assert.equal(s.selectedRow, null);
  });

  it('handles zero rows', () => {
    const s = initialState(0, 1);
    assert.equal(s.rows, 0);
    assert.equal(s.focus, null);
  });

  it('handles one row and one column', () => {
    const s = initialState(1, 1);
    assert.equal(s.rows, 1);
    assert.equal(s.cols, 1);
  });
});

describe('no focus, rows > 0', () => {
  it('ArrowDown focuses { r: 0, c: 0 }', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'ArrowDown' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
    assert.equal(result.effect.type, 'none');
  });

  it('ArrowUp focuses { r: 0, c: 0 }', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'ArrowUp' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('ArrowLeft focuses { r: 0, c: 0 }', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'ArrowLeft' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('ArrowRight focuses { r: 0, c: 0 }', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'ArrowRight' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('Tab focuses { r: 0, c: 0 }', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'Tab', shift: false });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('Tab shift focuses { r: 0, c: 0 }', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'Tab', shift: true });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('Enter focuses { r: 0, c: 0 }', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'Enter', shift: false });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('Delete focuses { r: 0, c: 0 }', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'Delete' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('Char with no focus is unchanged', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'Char', text: 'a' });
    assertUnmutated(copy, result);
    assert.equal(result.state.focus, null);
    assert.equal(result.effect.type, 'none');
  });

  it('Escape with no focus is unchanged', () => {
    const original = initialState(2, 2);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'Escape' });
    assertUnmutated(copy, result);
    assert.equal(result.state.focus, null);
    assert.equal(result.effect.type, 'none');
  });
});

describe('no focus, rows === 0', () => {
  it('ArrowDown returns unchanged', () => {
    const original = initialState(0, 1);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'ArrowDown' });
    assertUnmutated(copy, result);
    assert.equal(result.state.focus, null);
    assert.equal(result.effect.type, 'none');
  });

  it('Char returns unchanged', () => {
    const original = initialState(0, 1);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'Char', text: 'a' });
    assertUnmutated(copy, result);
    assert.equal(result.state.focus, null);
    assert.equal(result.effect.type, 'none');
  });

  it('Escape returns unchanged', () => {
    const original = initialState(0, 1);
    const copy = deepCopy(original);
    const result = reduce(original, { type: 'Escape' });
    assertUnmutated(copy, result);
    assert.equal(result.state.focus, null);
    assert.equal(result.effect.type, 'none');
  });
});

describe('not editing, cell focused — arrows', () => {
  it('ArrowDown moves down one row, clamped at bottom', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowDown' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 1, c: 0 });
    assert.equal(result.state.selectedRow, null);
  });

  it('ArrowDown on last row stays', () => {
    const s = { rows: 2, cols: 2, focus: { r: 1, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowDown' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 1, c: 0 });
  });

  it('ArrowUp moves up one row, clamped at top', () => {
    const s = { rows: 2, cols: 2, focus: { r: 1, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowUp' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('ArrowUp on first row stays', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowUp' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('ArrowRight moves right one col, clamped at right', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowRight' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 1 });
  });

  it('ArrowRight on last col stays', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 1 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowRight' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 1 });
  });

  it('ArrowLeft moves left one col, clamped at left', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 1 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowLeft' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('ArrowLeft on first col stays', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowLeft' });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });

  it('arrows clear selectedRow', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: 0 };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowDown' });
    assertUnmutated(copy, result);
    assert.equal(result.state.selectedRow, null);
  });

  it('one-column grid: ArrowLeft and ArrowRight stay in col 0', () => {
    const s = { rows: 1, cols: 1, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const r1 = reduce(s, { type: 'ArrowLeft' });
    assert.deepEqual(r1.state.focus, { r: 0, c: 0 });
    const r2 = reduce(s, { type: 'ArrowRight' });
    assert.deepEqual(r2.state.focus, { r: 0, c: 0 });
  });

  it('one-row grid: ArrowUp and ArrowDown stay in row 0', () => {
    const s = { rows: 1, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const r1 = reduce(s, { type: 'ArrowUp' });
    assert.deepEqual(r1.state.focus, { r: 0, c: 0 });
    const r2 = reduce(s, { type: 'ArrowDown' });
    assert.deepEqual(r2.state.focus, { r: 0, c: 0 });
  });
});

describe('not editing — Tab', () => {
  it('Tab moves right one column', () => {
    const s = { rows: 2, cols: 3, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const result = reduce(s, { type: 'Tab', shift: false });
    assert.deepEqual(result.state.focus, { r: 0, c: 1 });
    assert.equal(result.effect.type, 'none');
  });

  it('Tab on last column wraps to next row col 0', () => {
    const s = { rows: 2, cols: 3, focus: { r: 0, c: 2 }, editing: false, selectedRow: null };
    const result = reduce(s, { type: 'Tab', shift: false });
    assert.deepEqual(result.state.focus, { r: 1, c: 0 });
    assert.equal(result.effect.type, 'none');
  });

  it('Tab on last cell of last row returns create-row', () => {
    const s = { rows: 2, cols: 3, focus: { r: 1, c: 2 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Tab', shift: false });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 2, c: 0 });
    assert.equal(result.effect.type, 'create-row');
    const eff = result.effect as { type: 'create-row'; focusAfter: Cell };
    assert.equal(eff.type, 'create-row');
    assert.deepEqual(eff.focusAfter, { r: 2, c: 0 });
  });

  it('Tab shift moves left one column', () => {
    const s = { rows: 2, cols: 3, focus: { r: 0, c: 2 }, editing: false, selectedRow: null };
    const result = reduce(s, { type: 'Tab', shift: true });
    assert.deepEqual(result.state.focus, { r: 0, c: 1 });
    assert.equal(result.effect.type, 'none');
  });

  it('Tab shift on col 0 wraps to prev row last col', () => {
    const s = { rows: 2, cols: 3, focus: { r: 1, c: 0 }, editing: false, selectedRow: null };
    const result = reduce(s, { type: 'Tab', shift: true });
    assert.deepEqual(result.state.focus, { r: 0, c: 2 });
    assert.equal(result.effect.type, 'none');
  });

  it('Tab shift on first cell of first row stays put', () => {
    const s = { rows: 2, cols: 3, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Tab', shift: true });
    assertUnmutated(copy, result);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
    assert.equal(result.effect.type, 'none');
  });

  it('Tab clears selectedRow', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: 0 };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Tab', shift: false });
    assertUnmutated(copy, result);
    assert.equal(result.state.selectedRow, null);
  });
});

describe('not editing — Enter', () => {
  it('Enter (no shift) begins edit with replace null', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Enter', shift: false });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, true);
    assert.equal(result.effect.type, 'begin-edit');
    const eff = result.effect as { type: 'begin-edit'; replace: string | null };
    assert.equal(eff.replace, null);
  });

  it('Enter shift moves up one row, clamped', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Enter', shift: true });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
    assert.equal(result.state.selectedRow, null);
    assert.equal(result.effect.type, 'none');
  });

  it('Enter shift on row 0 stays at row 0', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 1 }, editing: false, selectedRow: null };
    const result = reduce(s, { type: 'Enter', shift: true });
    assert.deepEqual(result.state.focus, { r: 0, c: 1 });
  });

  it('Enter shift on middle row moves up', () => {
    const s = { rows: 3, cols: 2, focus: { r: 1, c: 0 }, editing: false, selectedRow: null };
    const result = reduce(s, { type: 'Enter', shift: true });
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
  });
});

describe('not editing — Escape', () => {
  it('Escape with no selectedRow sets selectedRow to focus row', () => {
    const s = { rows: 2, cols: 2, focus: { r: 1, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Escape' });
    assertUnmutated(copy, result);
    assert.equal(result.state.selectedRow, 1);
    assert.equal(result.state.focus?.r, 1);
    assert.equal(result.effect.type, 'none');
  });

  it('Escape with selectedRow null on row 0 sets selectedRow to 0', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const result = reduce(s, { type: 'Escape' });
    assert.equal(result.state.selectedRow, 0);
  });

  it('Escape with selectedRow set clears it', () => {
    const s = { rows: 2, cols: 2, focus: { r: 1, c: 0 }, editing: false, selectedRow: 1 };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Escape' });
    assertUnmutated(copy, result);
    assert.equal(result.state.selectedRow, null);
    assert.equal(result.effect.type, 'none');
  });

  it('Escape toggles: set then clear', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const r1 = reduce(s, { type: 'Escape' });
    assert.equal(r1.state.selectedRow, 0);
    const r2 = reduce(r1.state, { type: 'Escape' });
    assert.equal(r2.state.selectedRow, null);
  });
});

describe('not editing — Delete', () => {
  it('Delete returns clear-cell for focused cell', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 1 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Delete' });
    assertUnmutated(copy, result);
    assert.equal(result.state.focus?.r, 0);
    assert.equal(result.state.focus?.c, 1);
    assert.equal(result.effect.type, 'clear-cell');
    const eff = result.effect as { type: 'clear-cell'; cell: Cell };
    assert.deepEqual(eff.cell, { r: 0, c: 1 });
  });

  it('Delete does not change focus or editing', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: 0 };
    const result = reduce(s, { type: 'Delete' });
    assert.equal(result.state.selectedRow, 0);
    assert.equal(result.state.editing, false);
  });
});

describe('not editing — Char', () => {
  it('Char begins edit with replace = text', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Char', text: 'x' });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, true);
    assert.equal(result.effect.type, 'begin-edit');
    const eff = result.effect as { type: 'begin-edit'; replace: string | null };
    assert.equal(eff.replace, 'x');
  });
});

describe('editing mode — Enter', () => {
  it('Enter (no shift) commits edit and moves down', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Enter', shift: false });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 1, c: 0 });
    assert.equal(result.effect.type, 'commit-edit');
  });

  it('Enter (no shift) on last row returns create-row', () => {
    const s = { rows: 2, cols: 2, focus: { r: 1, c: 0 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Enter', shift: false });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 2, c: 0 });
    assert.equal(result.effect.type, 'create-row');
    const eff = result.effect as { type: 'create-row'; focusAfter: Cell };
    assert.deepEqual(eff.focusAfter, { r: 2, c: 0 });
  });

  it('Enter shift commits edit and moves up', () => {
    const s = { rows: 2, cols: 2, focus: { r: 1, c: 0 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Enter', shift: true });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
    assert.equal(result.effect.type, 'commit-edit');
  });

  it('Enter shift on row 0 commits and stays', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'Enter', shift: true });
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
    assert.equal(result.effect.type, 'commit-edit');
  });

  it('Enter no-shift on one-row grid returns create-row', () => {
    const s = { rows: 1, cols: 2, focus: { r: 0, c: 1 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Enter', shift: false });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 1, c: 1 });
    assert.equal(result.effect.type, 'create-row');
  });
});

describe('editing mode — Tab', () => {
  it('Tab commits edit and moves right', () => {
    const s = { rows: 2, cols: 3, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Tab', shift: false });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 0, c: 1 });
    assert.equal(result.effect.type, 'commit-edit');
  });

  it('Tab commits edit and wraps to next row', () => {
    const s = { rows: 2, cols: 3, focus: { r: 0, c: 2 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'Tab', shift: false });
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 1, c: 0 });
    assert.equal(result.effect.type, 'commit-edit');
  });

  it('Tab commits edit on last cell returns create-row', () => {
    const s = { rows: 2, cols: 3, focus: { r: 1, c: 2 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Tab', shift: false });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 2, c: 0 });
    assert.equal(result.effect.type, 'create-row');
  });

  it('Tab shift commits edit and moves left', () => {
    const s = { rows: 2, cols: 3, focus: { r: 0, c: 2 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'Tab', shift: true });
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 0, c: 1 });
    assert.equal(result.effect.type, 'commit-edit');
  });

  it('Tab shift commits edit and wraps to prev row', () => {
    const s = { rows: 2, cols: 3, focus: { r: 1, c: 0 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'Tab', shift: true });
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 0, c: 2 });
    assert.equal(result.effect.type, 'commit-edit');
  });

  it('Tab shift on first cell commits and stays', () => {
    const s = { rows: 2, cols: 3, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Tab', shift: true });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 0, c: 0 });
    assert.equal(result.effect.type, 'commit-edit');
  });
});

describe('editing mode — Escape', () => {
  it('Escape cancels edit, focus stays', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 1 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'Escape' });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, false);
    assert.deepEqual(result.state.focus, { r: 0, c: 1 });
    assert.equal(result.effect.type, 'cancel-edit');
  });
});

describe('editing mode — arrows, Delete, Char are no-op', () => {
  it('ArrowUp while editing is no-op', () => {
    const s = { rows: 2, cols: 2, focus: { r: 1, c: 0 }, editing: true, selectedRow: null };
    const copy = deepCopy(s);
    const result = reduce(s, { type: 'ArrowUp' });
    assertUnmutated(copy, result);
    assert.equal(result.state.editing, true);
    assert.deepEqual(result.state.focus, { r: 1, c: 0 });
    assert.equal(result.effect.type, 'none');
  });

  it('ArrowDown while editing is no-op', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'ArrowDown' });
    assert.equal(result.state.editing, true);
    assert.equal(result.effect.type, 'none');
  });

  it('ArrowLeft while editing is no-op', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 1 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'ArrowLeft' });
    assert.equal(result.state.editing, true);
    assert.equal(result.effect.type, 'none');
  });

  it('ArrowRight while editing is no-op', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'ArrowRight' });
    assert.equal(result.state.editing, true);
    assert.equal(result.effect.type, 'none');
  });

  it('Delete while editing is no-op', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'Delete' });
    assert.equal(result.state.editing, true);
    assert.equal(result.effect.type, 'none');
  });

  it('Char while editing is no-op', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const result = reduce(s, { type: 'Char', text: 'x' });
    assert.equal(result.state.editing, true);
    assert.equal(result.effect.type, 'none');
  });
});

describe('no mutation of input', () => {
  it('reduce never mutates the input state object', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    const keys: Key[] = [
      { type: 'ArrowDown' },
      { type: 'ArrowUp' },
      { type: 'ArrowLeft' },
      { type: 'ArrowRight' },
      { type: 'Tab', shift: false },
      { type: 'Tab', shift: true },
      { type: 'Enter', shift: false },
      { type: 'Enter', shift: true },
      { type: 'Escape' },
      { type: 'Delete' },
      { type: 'Char', text: 'x' },
    ];
    for (const k of keys) {
      const before = deepCopy(s);
      reduce(s, k);
      assert.deepEqual(s, before, `mutated on key ${k.type}`);
    }
  });

  it('editing state is also never mutated', () => {
    const s = { rows: 2, cols: 2, focus: { r: 0, c: 0 }, editing: true, selectedRow: null };
    const keys: Key[] = [
      { type: 'ArrowUp' },
      { type: 'ArrowDown' },
      { type: 'ArrowLeft' },
      { type: 'ArrowRight' },
      { type: 'Tab', shift: false },
      { type: 'Tab', shift: true },
      { type: 'Enter', shift: false },
      { type: 'Enter', shift: true },
      { type: 'Escape' },
      { type: 'Delete' },
      { type: 'Char', text: 'x' },
    ];
    for (const k of keys) {
      const before = deepCopy(s);
      reduce(s, k);
      assert.deepEqual(s, before, `mutated editing on key ${k.type}`);
    }
  });
});

describe('scripted keyboard scenarios', () => {
  it('Tab five times then once more in 2x3 grid', () => {
    // Start with focus already on (0,0) — first Tab would otherwise just set focus
    let s: GridState = { rows: 2, cols: 3, focus: { r: 0, c: 0 }, editing: false, selectedRow: null };
    // Tab 5 times: (0,0)->(0,1)->(0,2)->(1,0)->(1,1)->(1,2)
    for (let i = 0; i < 5; i++) {
      s = reduce(s, { type: 'Tab', shift: false }).state;
    }
    assert.deepEqual(s.focus, { r: 1, c: 2 });
    // 6th Tab from last cell creates a row
    const result = reduce(s, { type: 'Tab', shift: false });
    assert.equal(result.effect.type, 'create-row');
    const eff = result.effect as { type: 'create-row'; focusAfter: Cell };
    assert.deepEqual(eff.focusAfter, { r: 2, c: 0 });
    assert.deepEqual(result.state.focus, { r: 2, c: 0 });
  });

  it('typing then Enter on last row creates a new row', () => {
    let s = initialState(1, 2);
    // First Tab to focus (0,0)
    s = reduce(s, { type: 'Tab', shift: false }).state;
    // Type 'a' to begin editing
    s = reduce(s, { type: 'Char', text: 'a' }).state;
    assert.equal(s.editing, true);
    // Enter on last (and only) row should create a new row
    const result = reduce(s, { type: 'Enter', shift: false });
    assert.equal(result.effect.type, 'create-row');
    const eff = result.effect as { type: 'create-row'; focusAfter: Cell };
    assert.deepEqual(eff.focusAfter, { r: 1, c: 0 });
    assert.equal(result.state.editing, false);
  });

  it('full scenario: focus, navigate, edit, commit, create row', () => {
    let s = initialState(2, 3);
    // No focus: ArrowDown focuses (0,0)
    s = reduce(s, { type: 'ArrowDown' }).state;
    assert.deepEqual(s.focus, { r: 0, c: 0 });

    // Move to (0,1)
    s = reduce(s, { type: 'ArrowRight' }).state;
    assert.deepEqual(s.focus, { r: 0, c: 1 });

    // Start editing with 'x'
    const r1 = reduce(s, { type: 'Char', text: 'x' });
    assert.equal(r1.state.editing, true);
    assert.deepEqual(r1.effect, { type: 'begin-edit', replace: 'x' });
    s = r1.state;

    // Commit and move down
    const r2 = reduce(s, { type: 'Enter', shift: false });
    assert.equal(r2.effect.type, 'commit-edit');
    assert.deepEqual(r2.state.focus, { r: 1, c: 1 });
    s = r2.state;

    // Escape to select row
    const r3 = reduce(s, { type: 'Escape' });
    assert.equal(r3.state.selectedRow, 1);
    s = r3.state;

    // Escape again to deselect
    const r4 = reduce(s, { type: 'Escape' });
    assert.equal(r4.state.selectedRow, null);
    s = r4.state;

    // Delete clears the cell
    const r5 = reduce(s, { type: 'Delete' });
    assert.equal(r5.effect.type, 'clear-cell');
    const clearEff = r5.effect as { type: 'clear-cell'; cell: Cell };
    assert.deepEqual(clearEff.cell, { r: 1, c: 1 });
  });
});
