export interface Cell {
  r: number;
  c: number;
}

export interface GridState {
  rows: number;
  cols: number;
  focus: Cell | null;
  editing: boolean;
  selectedRow: number | null;
}

export type Key =
  | { type: 'ArrowUp' }
  | { type: 'ArrowDown' }
  | { type: 'ArrowLeft' }
  | { type: 'ArrowRight' }
  | { type: 'Tab'; shift: boolean }
  | { type: 'Enter'; shift: boolean }
  | { type: 'Escape' }
  | { type: 'Delete' }
  | { type: 'Char'; text: string };

export type Effect =
  | { type: 'none' }
  | { type: 'commit-edit' }
  | { type: 'cancel-edit' }
  | { type: 'create-row'; focusAfter: Cell }
  | { type: 'clear-cell'; cell: Cell }
  | { type: 'begin-edit'; replace: string | null };

export interface Result {
  state: GridState;
  effect: Effect;
}

export function initialState(rows: number, cols: number): GridState {
  return { rows, cols, focus: null, editing: false, selectedRow: null };
}

function clampRow(r: number, maxRow: number): number {
  return Math.max(0, Math.min(r, maxRow));
}

function clampCol(c: number, maxCol: number): number {
  return Math.max(0, Math.min(c, maxCol));
}

function cloneState(state: GridState): GridState {
  return { ...state };
}

export function reduce(state: GridState, key: Key): Result {
  const s = cloneState(state);

  if (s.focus === null) {
    if (key.type === 'Char' || key.type === 'Escape') {
      return { state: s, effect: { type: 'none' } };
    }
    if (s.rows === 0) {
      return { state: s, effect: { type: 'none' } };
    }
    s.focus = { r: 0, c: 0 };
    return { state: s, effect: { type: 'none' } };
  }

  const { r, c } = s.focus;

  // ---- Editing mode ----
  if (s.editing) {
    switch (key.type) {
      case 'ArrowUp':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'Delete':
      case 'Char':
        return { state: s, effect: { type: 'none' } };

      case 'Enter': {
        if (!key.shift) {
          if (r === s.rows - 1) {
            return {
              state: { ...s, editing: false, focus: { r: s.rows, c } },
              effect: { type: 'create-row', focusAfter: { r: s.rows, c } },
            };
          }
          return {
            state: { ...s, editing: false, focus: { r: r + 1, c } },
            effect: { type: 'commit-edit' },
          };
        } else {
          return {
            state: { ...s, editing: false, focus: { r: clampRow(r - 1, s.rows - 1), c } },
            effect: { type: 'commit-edit' },
          };
        }
      }

      case 'Tab': {
        // The UI saves the open editor first, so every Tab out of an edit carries commit-edit,
        // except at the end of the table where create-row already implies the save.
        const moved = tabMove({ ...s, editing: false }, key.shift);
        return moved.effect.type === 'create-row' ? moved : { state: moved.state, effect: { type: 'commit-edit' } };
      }

      case 'Escape':
        return { state: { ...s, editing: false }, effect: { type: 'cancel-edit' } };
    }
  }

  // ---- Non-editing, focused mode ----
  switch (key.type) {
    case 'ArrowUp':
      return {
        state: { ...s, focus: { r: clampRow(r - 1, s.rows - 1), c }, selectedRow: null },
        effect: { type: 'none' },
      };

    case 'ArrowDown':
      return {
        state: { ...s, focus: { r: clampRow(r + 1, s.rows - 1), c }, selectedRow: null },
        effect: { type: 'none' },
      };

    case 'ArrowLeft':
      return {
        state: { ...s, focus: { r, c: clampCol(c - 1, s.cols - 1) }, selectedRow: null },
        effect: { type: 'none' },
      };

    case 'ArrowRight':
      return {
        state: { ...s, focus: { r, c: clampCol(c + 1, s.cols - 1) }, selectedRow: null },
        effect: { type: 'none' },
      };

    case 'Tab':
      return tabMove(s, key.shift);

    case 'Enter':
      if (!key.shift) {
        return {
          state: { ...s, editing: true },
          effect: { type: 'begin-edit', replace: null },
        };
      } else {
        return {
          state: { ...s, focus: { r: clampRow(r - 1, s.rows - 1), c }, selectedRow: null },
          effect: { type: 'none' },
        };
      }

    case 'Escape':
      if (s.selectedRow === null) {
        return { state: { ...s, selectedRow: r }, effect: { type: 'none' } };
      }
      return { state: { ...s, selectedRow: null }, effect: { type: 'none' } };

    case 'Delete':
      return { state: s, effect: { type: 'clear-cell', cell: { r, c } } };

    case 'Char':
      return {
        state: { ...s, editing: true },
        effect: { type: 'begin-edit', replace: key.text },
      };
  }
}

function tabMove(state: GridState, shift: boolean): Result {
  const { r, c } = state.focus!;

  if (!shift) {
    // Move right
    if (c < state.cols - 1) {
      return {
        state: { ...state, focus: { r, c: c + 1 }, selectedRow: null },
        effect: { type: 'none' },
      };
    }
    // Last column — wrap to next row
    if (r < state.rows - 1) {
      return {
        state: { ...state, focus: { r: r + 1, c: 0 }, selectedRow: null },
        effect: { type: 'none' },
      };
    }
    // Last cell of last row — create a new row
    return {
      state: { ...state, focus: { r: state.rows, c: 0 }, selectedRow: null },
      effect: { type: 'create-row', focusAfter: { r: state.rows, c: 0 } },
    };
  } else {
    // Shift-Tab: move left
    if (c > 0) {
      return {
        state: { ...state, focus: { r, c: c - 1 }, selectedRow: null },
        effect: { type: 'none' },
      };
    }
    // Column 0 — wrap to previous row
    if (r > 0) {
      return {
        state: { ...state, focus: { r: r - 1, c: state.cols - 1 }, selectedRow: null },
        effect: { type: 'none' },
      };
    }
    // First cell of first row — stay put
    return { state, effect: { type: 'none' } };
  }
}
