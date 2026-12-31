import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseFormula } from '@jotbury/shared';
import {
  api,
  type DatabaseProperty,
  type DatabaseRow,
  type FormulaValidateResponse,
} from '../api.ts';
import {
  addArg,
  firstEmptyPath,
  fromAst,
  FUNCTIONS,
  functionSpec,
  newFn,
  newOp,
  OPERATORS,
  removeArg,
  setAt,
  toExpression,
  type BinaryOp,
  type Block,
  type Category,
  type FnSpec,
  type Path,
} from '@jotbury/shared/formula-blocks';
import { Popover } from './popover.tsx';
import './formula-editor.css';

export const FORMULA_FUNCTION_REFERENCE: Array<{ name: string; signature: string; description: string }> = [
  { name: 'abs', signature: 'abs(n)', description: 'Absolute value of a number' },
  { name: 'round', signature: 'round(n)', description: 'Round to the nearest integer' },
  { name: 'floor', signature: 'floor(n)', description: 'Round down' },
  { name: 'ceil', signature: 'ceil(n)', description: 'Round up' },
  { name: 'sqrt', signature: 'sqrt(n)', description: 'Square root of a number' },
  { name: 'sign', signature: 'sign(n)', description: 'Sign of a number (-1, 0, or 1)' },
  { name: 'clamp', signature: 'clamp(n, min, max)', description: 'Constrain a number between min and max' },
  { name: 'min', signature: 'min(a, b, …)', description: 'Smallest of up to 10 numbers' },
  { name: 'max', signature: 'max(a, b, …)', description: 'Largest of up to 10 numbers' },
  { name: 'sum', signature: 'sum(list)', description: 'Sum of a number list' },
  { name: 'avg', signature: 'avg(list)', description: 'Average of a number list' },
  { name: 'count', signature: 'count(list)', description: 'Number of items in a list' },
  { name: 'length', signature: 'length(s)', description: 'Length of a string or list' },
  { name: 'concat', signature: 'concat(a, b, …)', description: 'Join strings' },
  { name: 'contains', signature: 'contains(s, sub)', description: 'True if s contains sub' },
  { name: 'startsWith', signature: 'startsWith(s, prefix)', description: 'True if s begins with prefix' },
  { name: 'endsWith', signature: 'endsWith(s, suffix)', description: 'True if s ends with suffix' },
  { name: 'lower', signature: 'lower(s)', description: 'Lowercase' },
  { name: 'upper', signature: 'upper(s)', description: 'Uppercase' },
  { name: 'trim', signature: 'trim(s)', description: 'Remove surrounding spaces' },
  { name: 'replace', signature: 'replace(s, find, with)', description: 'Replace first literal match' },
  { name: 'substring', signature: 'substring(s, start, len?)', description: 'Slice of a string (0-based)' },
  { name: 'join', signature: 'join(list, sep)', description: 'Join a list with a separator' },
  { name: 'toNumber', signature: 'toNumber(v)', description: 'Coerce to a number' },
  { name: 'toString', signature: 'toString(v)', description: 'Coerce to a string' },
  { name: 'empty', signature: 'empty(v)', description: 'True when the value is empty' },
  { name: 'now', signature: 'now()', description: 'Current date and time' },
  { name: 'today', signature: 'today()', description: 'Current date' },
  { name: 'dateAdd', signature: 'dateAdd(d, n, unit)', description: 'Add days|weeks|months|years' },
  { name: 'dateBetween', signature: 'dateBetween(a, b, unit)', description: 'Whole units between two dates' },
  { name: 'formatDate', signature: 'formatDate(d, pattern)', description: 'Pattern: YYYY MM DD HH mm ss' },
  { name: 'year', signature: 'year(d)', description: 'Year of a date' },
  { name: 'month', signature: 'month(d)', description: 'Month of a date (1–12)' },
  { name: 'day', signature: 'day(d)', description: 'Day of a date (1–31)' },
  { name: 'weekday', signature: 'weekday(d)', description: 'ISO weekday (1 = Monday, 7 = Sunday)' },
  { name: 'startOfMonth', signature: 'startOfMonth(d)', description: 'First day of the month' },
  { name: 'endOfMonth', signature: 'endOfMonth(d)', description: 'Last day of the month' },
  { name: 'if', signature: 'if(cond, a, b)', description: 'Ternary' },
  { name: 'and', signature: 'and(a, b)', description: 'Logical and' },
  { name: 'or', signature: 'or(a, b)', description: 'Logical or' },
  { name: 'not', signature: 'not(b)', description: 'Logical not' },
];

const DEBOUNCE_MS = 400;
const MAX_HISTORY = 30;
const CATEGORIES: readonly Category[] = ['Maths', 'Text', 'Dates', 'Logic'];

interface Recipe {
  id: string;
  label: string;
  block: Block | null;
}

function pathsEqual(a: Path | null, b: Path | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function slotLabelForFn(spec: FnSpec | undefined, index: number): string {
  if (!spec || spec.slots.length === 0) return 'value';
  return spec.slots[Math.min(index, spec.slots.length - 1)] ?? 'value';
}

function slotLabelAt(root: Block | null, path: Path): string {
  if (path.length === 0) return 'formula';
  let cur: Block | null = root;
  for (let i = 0; i < path.length - 1; i++) {
    if (!cur) return 'value';
    const idx = path[i];
    if (cur.t === 'op') cur = idx === 0 ? cur.left : cur.right;
    else if (cur.t === 'neg') cur = cur.operand;
    else if (cur.t === 'fn') cur = cur.args[idx] ?? null;
    else return 'value';
  }
  if (!cur) return 'value';
  const last = path[path.length - 1];
  if (cur.t === 'op') return last === 0 ? 'left' : 'right';
  if (cur.t === 'neg') return 'number';
  if (cur.t === 'fn') return slotLabelForFn(functionSpec(cur.name), last);
  return 'value';
}

function blockFromDragId(raw: string): Block | null {
  if (raw.startsWith('prop:')) {
    const name = raw.slice(5);
    return name ? { t: 'prop', name } : null;
  }
  if (raw.startsWith('fn:')) {
    return newFn(raw.slice(3));
  }
  if (raw.startsWith('op:')) {
    const op = raw.slice(3) as BinaryOp;
    return OPERATORS.some((o) => o.op === op) ? newOp(op) : null;
  }
  if (raw === 'num') return { t: 'num', value: 0 };
  if (raw === 'text') return { t: 'text', value: '' };
  if (raw === 'bool') return { t: 'bool', value: true };
  return null;
}

function tryBlocksFromExpression(raw: string):
  | { ok: true; block: Block | null }
  | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, block: null };
  const parsed = parseFormula(trimmed);
  if (!parsed.ok) return { ok: false, reason: parsed.error };
  const conv = fromAst(parsed.ast);
  if (!conv.ok) return { ok: false, reason: conv.reason };
  return { ok: true, block: conv.block };
}

function buildRecipes(properties: DatabaseProperty[]): Recipe[] {
  const usable = properties.filter((p) => p.type !== 'formula');
  const numProps = usable.filter((p) => p.type === 'number');
  const dateProps = usable.filter((p) => p.type === 'date');
  const textProps = usable.filter((p) => p.type === 'text');
  const recipes: Recipe[] = [];

  if (numProps.length >= 2) {
    recipes.push({
      id: 'mul',
      label: `${numProps[0].name} × ${numProps[1].name}`,
      block: {
        t: 'op',
        op: '*',
        left: { t: 'prop', name: numProps[0].name },
        right: { t: 'prop', name: numProps[1].name },
      },
    });
  }
  if (dateProps.length >= 1) {
    recipes.push({
      id: 'days-until',
      label: `Days until ${dateProps[0].name}`,
      block: {
        t: 'fn',
        name: 'dateBetween',
        args: [
          { t: 'fn', name: 'today', args: [] },
          { t: 'prop', name: dateProps[0].name },
          { t: 'text', value: 'days' },
        ],
      },
    });
  }
  if (textProps.length >= 2) {
    recipes.push({
      id: 'concat',
      label: `Join ${textProps[0].name} and ${textProps[1].name}`,
      block: {
        t: 'fn',
        name: 'concat',
        args: [
          { t: 'prop', name: textProps[0].name },
          { t: 'text', value: ' ' },
          { t: 'prop', name: textProps[1].name },
        ],
      },
    });
  }
  recipes.push({ id: 'blank', label: 'Blank', block: null });
  return recipes.slice(0, 4);
}

export function FormulaEditorPopover({
  databaseId,
  property,
  properties,
  onSave,
  onClose,
}: {
  databaseId: string;
  property: DatabaseProperty;
  properties: DatabaseProperty[];
  onSave: (expression: string) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initialRaw = (property.config as { expression?: unknown } | undefined)?.expression;
  const savedExpr = typeof initialRaw === 'string' ? initialRaw : '';

  const initialParsed = useMemo(() => tryBlocksFromExpression(savedExpr), [savedExpr]);

  const [mode, setMode] = useState<'blocks' | 'text'>(initialParsed.ok ? 'blocks' : 'text');
  const [root, setRoot] = useState<Block | null>(initialParsed.ok ? initialParsed.block : null);
  const [selected, setSelected] = useState<Path | null>(
    initialParsed.ok ? firstEmptyPath(initialParsed.block) : [],
  );
  const [history, setHistory] = useState<string[]>([]);
  const [fallbackReason, setFallbackReason] = useState<string | null>(
    initialParsed.ok ? null : `This formula uses something blocks cannot show: ${initialParsed.reason}`,
  );
  const [search, setSearch] = useState('');
  const [dragOverPath, setDragOverPath] = useState<Path | null>(null);

  // Text-mode state (preserved from previous editor)
  const [expr, setExpr] = useState(savedExpr);
  const [caret, setCaret] = useState(0);
  const [validation, setValidation] = useState<FormulaValidateResponse | null>(null);
  const [validating, setValidating] = useState(false);
  const [showFunctions, setShowFunctions] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Blocks-mode live row preview state
  const [rows, setRows] = useState<DatabaseRow[] | null>(null);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [rowResults, setRowResults] = useState<Record<string, FormulaValidateResponse>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [blocksValidForExpr, setBlocksValidForExpr] = useState<string | null>(null);
  const [blocksValidating, setBlocksValidating] = useState(false);
  const reqCounterRef = useRef(0);

  const exprResult = useMemo(() => toExpression(root), [root]);
  const blockExprText = exprResult.ok ? exprResult.text : null;

  // Fetch first 3 rows once on open.
  useEffect(() => {
    let cancelled = false;
    api
      .listRows(databaseId, { limit: 3 })
      .then((res) => {
        if (!cancelled) setRows(res.items);
      })
      .catch((err) => {
        if (!cancelled) {
          setRows([]);
          setRowsError(err instanceof Error ? err.message : 'Could not load rows.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [databaseId]);

  // Blocks-mode debounced validation across the 3 preview rows.
  useEffect(() => {
    if (mode !== 'blocks') return;
    if (blockExprText === null) {
      reqCounterRef.current += 1;
      setRowResults({});
      setServerError(null);
      setBlocksValidForExpr(null);
      setBlocksValidating(false);
      return;
    }
    if (rows === null) return;

    const reqId = ++reqCounterRef.current;
    const textToCheck = blockExprText;
    setBlocksValidating(true);
    setServerError(null);

    const timer = window.setTimeout(() => {
      if (rows.length === 0) {
        api
          .validateFormula(databaseId, { expression: textToCheck })
          .then((res) => {
            if (reqCounterRef.current !== reqId) return;
            setRowResults({});
            if (res.ok) {
              setServerError(null);
              setBlocksValidForExpr(textToCheck);
            } else {
              setServerError(res.error ?? 'Formula is not valid.');
              setBlocksValidForExpr(null);
            }
          })
          .catch((err) => {
            if (reqCounterRef.current !== reqId) return;
            setServerError(err instanceof Error ? err.message : 'Validation failed');
            setBlocksValidForExpr(null);
          })
          .finally(() => {
            if (reqCounterRef.current === reqId) setBlocksValidating(false);
          });
        return;
      }

      Promise.all(
        rows.map((row) =>
          api
            .validateFormula(databaseId, { expression: textToCheck, rowId: row.id })
            .then((res) => ({ rowId: row.id, res }))
            .catch((err) => ({
              rowId: row.id,
              res: {
                ok: false,
                error: err instanceof Error ? err.message : 'Validation failed',
              } as FormulaValidateResponse,
            })),
        ),
      )
        .then((entries) => {
          if (reqCounterRef.current !== reqId) return;
          const nextMap: Record<string, FormulaValidateResponse> = {};
          let firstErr: string | null = null;
          let allOk = true;
          for (const entry of entries) {
            nextMap[entry.rowId] = entry.res;
            if (!entry.res.ok) {
              allOk = false;
              if (!firstErr) firstErr = entry.res.error ?? 'Formula is not valid.';
            }
          }
          setRowResults(nextMap);
          setServerError(allOk ? null : firstErr);
          setBlocksValidForExpr(allOk ? textToCheck : null);
        })
        .finally(() => {
          if (reqCounterRef.current === reqId) setBlocksValidating(false);
        });
    }, DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [mode, blockExprText, rows, databaseId]);

  const applyBlockChange = useCallback(
    (nextRoot: Block | null, nextSelected?: Path | null) => {
      setHistory((prev) => [...prev.slice(-(MAX_HISTORY - 1)), JSON.stringify(root)]);
      setRoot(nextRoot);
      setSelected(nextSelected !== undefined ? nextSelected : firstEmptyPath(nextRoot));
      setError(null);
    },
    [root],
  );

  function handleUndo() {
    if (history.length === 0) return;
    const prevSnapshot = history[history.length - 1];
    setHistory((prev) => prev.slice(0, -1));
    const parsed = JSON.parse(prevSnapshot) as Block | null;
    setRoot(parsed);
    setSelected(firstEmptyPath(parsed));
    setError(null);
  }

  function insertPiece(piece: Block) {
    const target = selected !== null ? selected : firstEmptyPath(root);
    const path = target !== null ? target : [];
    const next = setAt(root, path, piece);
    applyBlockChange(next, firstEmptyPath(next));
  }

  function dropPieceAt(path: Path, rawDragId: string) {
    const piece = blockFromDragId(rawDragId);
    if (!piece) return;
    const next = setAt(root, path, piece);
    applyBlockChange(next, firstEmptyPath(next));
  }

  const canApplyBlocks =
    blockExprText !== null &&
    !blocksValidating &&
    blocksValidForExpr === blockExprText &&
    serverError === null;

  const applyAndCloseBlocks = useCallback(
    async (fromOutsideClick: boolean) => {
      if (busy) return;
      let allowed = canApplyBlocks;
      if (!allowed && blockExprText !== null && serverError === null && (blocksValidating || blocksValidForExpr !== blockExprText)) {
        // Done (or a click away) came before the check that runs after a short pause: check this formula now.
        setBusy(true);
        try {
          const res = await api.validateFormula(databaseId, { expression: blockExprText });
          allowed = res.ok;
          if (!res.ok) setError(res.error ?? 'Formula is not valid.');
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Validation failed');
        }
        setBusy(false);
      }
      if (!allowed || blockExprText === null) {
        if (fromOutsideClick) onClose();
        return;
      }
      if (blockExprText === savedExpr.trim()) {
        onClose();
        return;
      }
      setBusy(true);
      setError(null);
      try {
        await onSave(blockExprText);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not save the formula.');
        setBusy(false);
      }
    },
    [busy, canApplyBlocks, blockExprText, serverError, blocksValidating, blocksValidForExpr, databaseId, savedExpr, onSave, onClose],
  );

  const outsideClickRef = useRef<() => void>(() => onClose());
  outsideClickRef.current = () => {
    if (mode === 'blocks') {
      void applyAndCloseBlocks(true);
    } else {
      onClose();
    }
  };

  // Text-mode debounced validation (preserved)
  const runValidation = useCallback(
    (text: string) => {
      setValidating(true);
      api
        .validateFormula(databaseId, { expression: text })
        .then(setValidation)
        .catch((err) =>
          setValidation({
            ok: false,
            error: err instanceof Error ? err.message : 'Validation failed',
          }),
        )
        .finally(() => setValidating(false));
    },
    [databaseId],
  );

  useEffect(() => {
    if (mode !== 'text') return;
    if (expr.trim() === '') {
      setValidation(null);
      return;
    }
    const t = window.setTimeout(() => runValidation(expr), DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [mode, expr, runValidation]);

  // Autocomplete for prop("...") at the caret: match a trailing `prop(<partial name>`.
  const propMatch = /prop\(\s*["']?([A-Za-z0-9 _\-]*)$/.exec(expr.slice(0, caret));
  const propSuggestions = propMatch
    ? properties
        .filter((p) => p.type !== 'formula')
        .filter((p) => p.name.toLowerCase().startsWith(propMatch[1].toLowerCase()))
        .slice(0, 8)
    : [];

  function applyPropCompletion(name: string) {
    if (!propMatch) return;
    const before = expr.slice(0, caret - propMatch[0].length);
    const inserted = `prop("${name}") `;
    const next = before + inserted;
    setExpr(next);
    const pos = next.length;
    setCaret(pos);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  }

  async function saveText() {
    setBusy(true);
    setError(null);
    try {
      await onSave(expr.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the formula.');
      setBusy(false);
    }
  }

  function switchToTextMode() {
    setExpr(blockExprText ?? '');
    setFallbackReason(null);
    setError(null);
    setMode('text');
  }

  function switchToBlocksMode() {
    const parsed = tryBlocksFromExpression(expr);
    if (!parsed.ok) {
      setFallbackReason(`Cannot show this as blocks: ${parsed.reason}`);
      return;
    }
    setFallbackReason(null);
    setError(null);
    setRoot(parsed.block);
    setSelected(firstEmptyPath(parsed.block));
    setMode('blocks');
  }

  const columnProps = useMemo(
    () =>
      properties.filter(
        (p) => p.type !== 'formula' && !(p.type === 'title' && p.id === property.id),
      ),
    [properties, property.id],
  );
  const recipes = useMemo(() => buildRecipes(properties), [properties]);

  const query = search.trim().toLowerCase();
  const matches = (label: string, desc: string) =>
    query === '' || label.toLowerCase().includes(query) || desc.toLowerCase().includes(query);

  const filteredCols = columnProps.filter((p) => matches(p.name, p.type));
  const valueItems: Array<{ dragId: string; label: string; desc: string; block: Block }> = [
    { dragId: 'num', label: 'A number', desc: 'Enter a number', block: { t: 'num', value: 0 } },
    { dragId: 'text', label: 'Some text', desc: 'Enter text', block: { t: 'text', value: '' } },
    { dragId: 'bool', label: 'Yes or No', desc: 'True or false', block: { t: 'bool', value: true } },
  ];
  const filteredValues = valueItems.filter((v) => matches(v.label, v.desc));
  const filteredOps = OPERATORS.filter((o) => matches(o.label, o.desc));

  function renderSlot(node: Block | null, path: Path, label: string) {
    const isSelected = pathsEqual(selected, path);
    const isDragOver = pathsEqual(dragOverPath, path);

    if (node === null) {
      const displayLabel = path.length === 0 ? 'Drop a piece here, or pick a recipe' : label;
      return (
        <button
          type="button"
          className={`db-fb-slot-empty${isSelected ? ' is-selected' : ''}${isDragOver ? ' is-drag-over' : ''}`}
          aria-label={`Empty slot: ${label}`}
          onClick={(e) => {
            e.stopPropagation();
            setSelected(path);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!pathsEqual(dragOverPath, path)) setDragOverPath(path);
          }}
          onDragLeave={(e) => {
            e.stopPropagation();
            if (pathsEqual(dragOverPath, path)) setDragOverPath(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragOverPath(null);
            dropPieceAt(path, e.dataTransfer.getData('text/plain'));
          }}
        >
          {displayLabel}
        </button>
      );
    }

    const inner = renderBlock(node, path);
    if (path.length === 0) {
      return (
        <div
          className={`db-fb-slot-root${isDragOver ? ' is-drag-over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            if (!pathsEqual(dragOverPath, path)) setDragOverPath(path);
          }}
          onDragLeave={() => {
            if (pathsEqual(dragOverPath, path)) setDragOverPath(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOverPath(null);
            dropPieceAt(path, e.dataTransfer.getData('text/plain'));
          }}
        >
          {inner}
          <button
            type="button"
            className="db-fb-clear"
            aria-label={`Clear ${label}`}
            onClick={(e) => {
              e.stopPropagation();
              applyBlockChange(null, []);
            }}
          >
            ×
          </button>
        </div>
      );
    }

    return (
      <div
        className={`db-fb-slot-filled${isSelected ? ' is-selected' : ''}${isDragOver ? ' is-drag-over' : ''}`}
        aria-label={`Slot: ${label}`}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!pathsEqual(dragOverPath, path)) setDragOverPath(path);
        }}
        onDragLeave={(e) => {
          e.stopPropagation();
          if (pathsEqual(dragOverPath, path)) setDragOverPath(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setDragOverPath(null);
          dropPieceAt(path, e.dataTransfer.getData('text/plain'));
        }}
      >
        {inner}
        <button
          type="button"
          className="db-fb-clear"
          aria-label={`Clear ${label}`}
          onClick={(e) => {
            e.stopPropagation();
            const next = setAt(root, path, null);
            applyBlockChange(next, path);
          }}
        >
          ×
        </button>
      </div>
    );
  }

  function renderBlock(block: Block, path: Path) {
    switch (block.t) {
      case 'prop':
        return <span className="db-fb-chip-prop">{block.name}</span>;
      case 'num':
        return (
          <input
            type="number"
            className="db-fb-input-num"
            aria-label="Number value"
            value={Number.isFinite(block.value) ? block.value : 0}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              const raw = e.target.value;
              const num = raw === '' ? 0 : Number(raw);
              if (!Number.isFinite(num)) return;
              applyBlockChange(setAt(root, path, { t: 'num', value: num }), selected);
            }}
          />
        );
      case 'text':
        return (
          <input
            type="text"
            className="db-fb-input-text"
            aria-label="Text value"
            placeholder="text"
            value={block.value}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              applyBlockChange(setAt(root, path, { t: 'text', value: e.target.value }), selected);
            }}
          />
        );
      case 'bool':
        return (
          <select
            className="db-fb-select-bool"
            aria-label="Yes or No value"
            value={block.value ? 'true' : 'false'}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              applyBlockChange(
                setAt(root, path, { t: 'bool', value: e.target.value === 'true' }),
                selected,
              );
            }}
          >
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        );
      case 'op':
        return (
          <span className="db-fb-op">
            {renderSlot(block.left, path.concat(0), 'left')}
            <span className="db-fb-op-sym">{block.op}</span>
            {renderSlot(block.right, path.concat(1), 'right')}
          </span>
        );
      case 'neg':
        return (
          <span className="db-fb-neg">
            <span className="db-fb-op-sym">-</span>
            {renderSlot(block.operand, path.concat(0), 'number')}
          </span>
        );
      case 'fn': {
        const spec = functionSpec(block.name);
        const isVariadic = spec ? spec.maxArgs > spec.minArgs : false;
        const canAdd = spec ? block.args.length < spec.maxArgs : false;
        return (
          <span className="db-fb-fn">
            <strong className="db-fb-fn-name">{spec?.label ?? block.name}</strong>
            {block.args.map((arg, idx) => {
              const slotLabel = slotLabelForFn(spec, idx);
              const argPath = path.concat(idx);
              const canRemoveSlot = spec ? idx >= spec.minArgs && arg === null : false;
              return (
                <span key={idx} className="db-fb-fn-arg">
                  {renderSlot(arg, argPath, slotLabel)}
                  {canRemoveSlot && (
                    <button
                      type="button"
                      className="db-fb-remove-arg"
                      aria-label={`Remove ${slotLabel} slot`}
                      onClick={(e) => {
                        e.stopPropagation();
                        const next = removeArg(root, path, idx);
                        applyBlockChange(next, firstEmptyPath(next));
                      }}
                    >
                      ×
                    </button>
                  )}
                </span>
              );
            })}
            {isVariadic && canAdd && (
              <button
                type="button"
                className="db-fb-add-arg"
                aria-label={`Add ${spec?.label ?? block.name} argument`}
                onClick={(e) => {
                  e.stopPropagation();
                  const next = addArg(root, path);
                  applyBlockChange(next, firstEmptyPath(next));
                }}
              >
                +
              </button>
            )}
          </span>
        );
      }
    }
  }

  const preview = validation?.ok ? validation.preview : null;
  const firstEmpty = exprResult.ok ? null : exprResult.emptyPath;
  const firstEmptyLabel = firstEmpty ? slotLabelAt(root, firstEmpty) : '';

  return (
    <Popover
      ref={ref}
      onDismiss={(reason) => (reason === 'outside' ? outsideClickRef.current() : onClose())}
      placement="bottom-start"
      className="db-popover db-formula-popover"
      role="dialog"
      aria-label={`Formula for ${property.name}`}
    >
      <div className="db-popover-head db-formula-head">
        <span className="db-popover-title">Formula · {property.name}</span>
        <div className="db-formula-head-actions">
          <button
            type="button"
            className="db-btn-sm"
            onClick={mode === 'blocks' ? switchToTextMode : switchToBlocksMode}
          >
            {mode === 'blocks' ? 'Edit as text' : 'Edit as blocks'}
          </button>
          {mode === 'blocks' && (
            <>
              <button
                type="button"
                className="db-btn-sm"
                disabled={history.length === 0}
                onClick={handleUndo}
              >
                Undo
              </button>
              <button
                type="button"
                className="db-btn-sm db-btn-primary"
                disabled={busy}
                onClick={() => void applyAndCloseBlocks(false)}
              >
                {busy ? 'Saving…' : 'Done'}
              </button>
            </>
          )}
        </div>
      </div>

      {fallbackReason && (
        <div className="db-formula-fallback-note" role="status">
          {fallbackReason}
        </div>
      )}

      {mode === 'blocks' ? (
        <>
          <div className="db-formula-bar">
            <span className="db-formula-fx" aria-hidden="true">
              fx
            </span>
            <div className="db-formula-canvas" role="group" aria-label="Formula">
              {renderSlot(root, [], 'formula')}
            </div>
          </div>

          <div className="db-formula-columns">
            <div className="db-formula-picker">
              <input
                type="search"
                className="db-popover-search"
                aria-label="Search pieces"
                placeholder="Search pieces…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />

              {query === '' && (
                <div className="db-formula-section">
                  <div className="db-formula-section-title">Start from a recipe</div>
                  <div className="db-formula-recipes">
                    {recipes.map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        className="db-btn-sm"
                        onClick={() => applyBlockChange(r.block, firstEmptyPath(r.block))}
                      >
                        {r.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {filteredCols.length > 0 && (
                <div className="db-formula-section">
                  <div className="db-formula-section-title">Your columns</div>
                  {filteredCols.map((col) => (
                    <button
                      key={col.id}
                      type="button"
                      className="db-formula-picker-row"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/plain', `prop:${col.name}`);
                        e.dataTransfer.effectAllowed = 'copy';
                      }}
                      onClick={() => insertPiece({ t: 'prop', name: col.name })}
                    >
                      <strong>{col.name}</strong>{' '}
                      <span>{col.type}</span>
                    </button>
                  ))}
                </div>
              )}

              {filteredValues.length > 0 && (
                <div className="db-formula-section">
                  <div className="db-formula-section-title">Values</div>
                  {filteredValues.map((v) => (
                    <button
                      key={v.dragId}
                      type="button"
                      className="db-formula-picker-row"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/plain', v.dragId);
                        e.dataTransfer.effectAllowed = 'copy';
                      }}
                      onClick={() => insertPiece(v.block)}
                    >
                      <strong>{v.label}</strong>{' '}
                      <span>{v.desc}</span>
                    </button>
                  ))}
                </div>
              )}

              {filteredOps.length > 0 && (
                <div className="db-formula-section">
                  <div className="db-formula-section-title">Operators</div>
                  {filteredOps.map((op) => (
                    <button
                      key={op.op}
                      type="button"
                      className="db-formula-picker-row"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/plain', `op:${op.op}`);
                        e.dataTransfer.effectAllowed = 'copy';
                      }}
                      onClick={() => insertPiece(newOp(op.op))}
                    >
                      <strong>{op.label}</strong>{' '}
                      <em className="db-formula-op-symbol">{op.op}</em>{' '}
                      <span>{op.desc}</span>
                    </button>
                  ))}
                </div>
              )}

              {CATEGORIES.map((cat) => {
                const fns = FUNCTIONS.filter((f) => f.category === cat && matches(f.label, f.desc));
                if (fns.length === 0) return null;
                return (
                  <div key={cat} className="db-formula-section">
                    <div className="db-formula-section-title">{cat}</div>
                    {fns.map((fn) => (
                      <button
                        key={fn.name}
                        type="button"
                        className="db-formula-picker-row"
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData('text/plain', `fn:${fn.name}`);
                          e.dataTransfer.effectAllowed = 'copy';
                        }}
                        onClick={() => {
                          const block = newFn(fn.name);
                          if (block) insertPiece(block);
                        }}
                      >
                        <strong>{fn.label}</strong>{' '}
                        <span>{fn.desc}</span>
                      </button>
                    ))}
                  </div>
                );
              })}
            </div>

            <div className="db-formula-preview-col">
              <div className="db-formula-section-title">Answer for your rows</div>
              {rows === null ? (
                <div className="db-formula-hint">Loading rows…</div>
              ) : rows.length === 0 ? (
                <div className="db-formula-hint">Add a row to see an answer.</div>
              ) : (
                <table className="db-formula-preview-table">
                  <thead>
                    <tr>
                      <th>Row</th>
                      <th>Answer</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const res = blockExprText !== null ? rowResults[row.id] : undefined;
                      return (
                        <tr key={row.id}>
                          <td className="db-formula-row-title">{row.title || 'Untitled'}</td>
                          <td className="db-formula-row-answer">
                            {blockExprText === null ? null : res === undefined ? (
                              <span className="db-formula-hint">{blocksValidating ? '…' : ''}</span>
                            ) : res.ok ? (
                              res.preview !== null && res.preview !== undefined ? (
                                String(res.preview)
                              ) : (
                                <span className="db-formula-hint">—</span>
                              )
                            ) : (
                              <span className="db-formula-cell-err">
                                {res.error ?? 'Error'}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              {rowsError && (
                <div className="db-formula-err" role="alert">
                  {rowsError}
                </div>
              )}

              {blockExprText === null ? (
                <div className="db-formula-hint" role="status">
                  Fill the highlighted slot{firstEmptyLabel ? `: ${firstEmptyLabel}` : ''}
                </div>
              ) : serverError ? (
                <div className="db-formula-err" role="alert">
                  {serverError}
                </div>
              ) : blocksValidating ? (
                <div className="db-formula-validating" role="status">
                  Checking…
                </div>
              ) : blocksValidForExpr === blockExprText ? (
                <div className="db-formula-ok" role="status">
                  Looks good. Every row has an answer.
                </div>
              ) : null}

              {error && (
                <div className="db-inline-error" role="alert">
                  {error}
                </div>
              )}
            </div>
          </div>
        </>
      ) : (
        <>
          <textarea
            ref={textareaRef}
            className="db-formula-textarea"
            rows={4}
            spellCheck={false}
            placeholder='e.g. prop("Price") * prop("Qty")'
            value={expr}
            aria-label="Formula expression"
            onChange={(e) => {
              setExpr(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onClick={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          />
          {propSuggestions.length > 0 && (
            <div className="db-formula-suggest" role="listbox" aria-label="Property names">
              {propSuggestions.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="option"
                  aria-selected="false"
                  className="db-formula-suggest-item"
                  onClick={() => applyPropCompletion(p.name)}
                >
                  {p.name}
                </button>
              ))}
            </div>
          )}

          <div className="db-formula-status" aria-live="polite">
            {validating ? (
              <span className="db-formula-validating">Checking…</span>
            ) : validation === null ? (
              <span className="db-formula-hint">Start typing to validate.</span>
            ) : validation.ok ? (
              <span className="db-formula-ok">
                Valid · returns {validation.resultType}
                {preview !== null && preview !== undefined && (
                  <span className="db-formula-preview"> → {String(preview)}</span>
                )}
              </span>
            ) : (
              <span className="db-formula-err">
                {validation.error}
                {validation.position !== undefined && ` (position ${validation.position})`}
              </span>
            )}
          </div>

          <div className="db-formula-tabs">
            <button
              type="button"
              className={`db-formula-tab${showFunctions ? ' active' : ''}`}
              aria-pressed={showFunctions}
              onClick={() => setShowFunctions((v) => !v)}
            >
              Functions
            </button>
          </div>

          {showFunctions && (
            <div className="db-formula-list" role="listbox" aria-label="Functions">
              {FORMULA_FUNCTION_REFERENCE.map((f) => (
                <div key={f.name} className="db-formula-list-item">
                  <code>{f.signature}</code>
                  <span>{f.description}</span>
                </div>
              ))}
            </div>
          )}

          {error && (
            <div className="db-inline-error" role="alert">
              {error}
            </div>
          )}
          <div className="db-popover-footer">
            <button type="button" className="db-btn-sm" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="db-btn-sm db-btn-primary"
              disabled={busy || expr.trim() === '' || (validation !== null && !validation.ok)}
              onClick={() => void saveText()}
            >
              {busy ? 'Saving…' : 'Save formula'}
            </button>
          </div>
        </>
      )}
    </Popover>
  );
}
