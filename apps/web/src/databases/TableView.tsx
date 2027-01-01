import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FOOTER_KIND_LABELS,
  MAX_BULK_UPDATE_ROWS,
  PROPERTY_TYPES,
  ROLLUP_FNS,
  areAllRowsSelected,
  buildPagePath,
  buildTsv,
  canChangePropertyType,
  coerceClipboardValue,
  formatCellForClipboard,
  formatFooterValue,
  getValidFooterKinds,
  groupRows,
  groupValueForKey,
  moveColumn,
  orderedSelectedIds,
  parseTsv,
  pruneRowSelection,
  reorderVisibleColumns,
  rollupMissesProperty,
  rollupProperties,
  selectAllRows,
  selectRowRange,
  toggleRowSelection,
  type FooterKind,
  type PropertyType,
  type RelationConfig,
  type RollupConfig,
  type RollupFn,
  type RowColors,
  type ViewConfig,
} from '@jotbury/shared';
import { api } from '../api.ts';
import type {
  DatabaseProperty,
  DatabaseRow,
  DatabaseSummary,
  ViewGroupHeader,
  WorkspaceMemberItem,
} from '../api.ts';
import { CellEditor, OptionPill, isComputedPropertyType } from './CellEditor.tsx';
import { autoFitWidth, defaultColumnWidth, dropSpot, type DropSpot } from '@jotbury/shared';
import { FormulaEditorPopover } from './FormulaEditorPopover.tsx';
import { reduce, type Cell, type GridState, type Key, type Result } from '@jotbury/shared';
import { Popover } from './popover.tsx';
import {
  ChevronDownIcon,
  DragHandleIcon,
  MoreIcon,
  PlusIcon,
  PropertyTypeIcon,
  TrashIcon,
} from './icons.tsx';
import { movedRow } from './live-order.ts';
import { PROPERTY_TYPE_LABELS, getOrderedProperties, getVisibleProperties, rollupFnLabel, todayIso } from './utils.ts';
import './formula-editor.css';

const ADDABLE_PROPERTY_TYPES: PropertyType[] = PROPERTY_TYPES.filter(
  (t) => t !== 'title',
);

let measureCanvas: HTMLCanvasElement | null = null;

function getTextMeasurer(sampleEl: Element | null): (text: string) => number {
  if (typeof document === 'undefined') {
    return (text: string) => text.length * 7.5;
  }
  try {
    if (!measureCanvas) {
      measureCanvas = document.createElement('canvas');
    }
    const ctx = measureCanvas.getContext('2d');
    if (!ctx) {
      return (text: string) => text.length * 7.5;
    }
    if (sampleEl) {
      const style = getComputedStyle(sampleEl);
      if (style.fontSize && style.fontFamily) {
        ctx.font = `${style.fontWeight || 'normal'} ${style.fontSize} ${style.fontFamily}`;
      }
    }
    return (text: string) => ctx.measureText(text).width;
  } catch {
    return (text: string) => text.length * 7.5;
  }
}


function mapEventToKey(e: React.KeyboardEvent): Key | null {
  switch (e.key) {
    case 'ArrowUp':
      return { type: 'ArrowUp' };
    case 'ArrowDown':
      return { type: 'ArrowDown' };
    case 'ArrowLeft':
      return { type: 'ArrowLeft' };
    case 'ArrowRight':
      return { type: 'ArrowRight' };
    case 'Tab':
      return { type: 'Tab', shift: e.shiftKey };
    case 'Enter':
      return { type: 'Enter', shift: e.shiftKey };
    case 'Escape':
      return { type: 'Escape' };
    case 'Delete':
    case 'Backspace':
      return { type: 'Delete' };
    default:
      if (e.key.length === 1) {
        return { type: 'Char', text: e.key };
      }
      return null;
  }
}

export function TableView({
  databaseId,
  properties,
  rows,
  countedRows,
  groups,
  viewConfig,
  canEdit,
  locked = false,
  members,
  workspaceDatabases,
  relationRowTitles,
  colorsOf = null,
  onLinkTitles,
  onEditing,
  onUpdateCell,
  onCreateRow,
  onDeleteRow,
  onDuplicateRow,
  onBulkUpdateRows,
  onReorderRows,
  onOpenRow,
  onOpenRowInCentre,
  onCreateProperty,
  onUpdateProperty,
  onDeleteProperty,
  onHideProperty,
  onSortProperty,
  onResizeColumn,
  onReorderColumns,
  onChangeFrozenColumns,
  onToggleWrapCells,
  footerValues = {},
  footerTruncated = false,
  footerLoading = false,
  onChangeFooter,
}: {
  databaseId: string;
  properties: DatabaseProperty[];
  rows: DatabaseRow[];
  /** The loaded rows when `groups` arrived. */
  countedRows: DatabaseRow[];
  groups?: ViewGroupHeader[] | null;
  viewConfig: ViewConfig;
  canEdit: boolean;
  /** "Lock database": columns cannot be added, changed or rearranged; cells follow canEdit. */
  locked?: boolean;
  members: WorkspaceMemberItem[];
  workspaceDatabases: DatabaseSummary[];
  relationRowTitles: ReadonlyMap<string, string>;
  colorsOf?: ((row: DatabaseRow) => RowColors) | null;
  onLinkTitles: (titles: Record<string, string>) => void;
  onEditing?: (on: boolean) => void;
  onUpdateCell: (rowId: string, propId: string, value: unknown, opts?: { keepalive: boolean }) => Promise<void>;
  onCreateRow: (initialValues?: Record<string, unknown>) => Promise<void>;
  onDeleteRow?: (rowId: string) => Promise<void>;
  onDuplicateRow?: (rowId: string) => Promise<DatabaseRow | null>;
  onBulkUpdateRows?: (pageIds: string[], values: Record<string, unknown>) => Promise<void>;
  onReorderRows: (rowId: string, spot: DropSpot) => Promise<void>;
  onOpenRow: (row: DatabaseRow) => void;
  onOpenRowInCentre?: (row: DatabaseRow) => void;
  onCreateProperty: (input: {
    name: string;
    type: PropertyType;
    config?: Record<string, unknown>;
    createBack?: boolean;
  }) => Promise<void>;
  onUpdateProperty: (
    propId: string,
    patch: { name?: string; type?: PropertyType; config?: Record<string, unknown> },
  ) => Promise<void>;
  onDeleteProperty: (propId: string) => Promise<void>;
  onHideProperty: (propId: string) => void;
  onSortProperty: (propId: string, direction: 'asc' | 'desc') => void;
  onResizeColumn: (propId: string, width: number) => void;
  onReorderColumns?: (nextOrder: string[]) => void;
  onChangeFrozenColumns?: (count: number) => void;
  onToggleWrapCells?: (wrap: boolean) => void;
  footerValues?: Record<string, number | string | null>;
  footerTruncated?: boolean;
  footerLoading?: boolean;
  onChangeFooter?: (propId: string, kind: FooterKind | null) => void;
}) {
  const visibleProps = useMemo(
    () => getVisibleProperties(properties, viewConfig),
    [properties, viewConfig],
  );

  const canShape = canEdit && !locked;
  /** In a sorted view a row can only stay where it is dropped if the sort may be removed. */
  const canReorder = canEdit && (canShape || !viewConfig.sorts?.length);
  const [focusedCell, setFocusedCell] = useState<Cell | null>(null);
  const [editingCell, setEditingCell] = useState<Cell | null>(null);
  const [selectedRow, setSelectedRow] = useState<number | null>(null);
  const [editSeed, setEditSeed] = useState<{ r: number; c: number; text: string } | null>(null);
  const [headerMenuPropId, setHeaderMenuPropId] = useState<string | null>(null);
  const [addPropOpen, setAddPropOpen] = useState(false);
  const [formulaEditPropId, setFormulaEditPropId] = useState<string | null>(null);
  const [localWidths, setLocalWidths] = useState<Record<string, number>>({});
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [dragOverRowId, setDragOverRowId] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null);
  const [bulkPropOpen, setBulkPropOpen] = useState(false);
  const [bulkPropId, setBulkPropId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [rowMenu, setRowMenu] = useState<{ row: DatabaseRow; x: number; y: number } | null>(null);
  const [rowMenuCopied, setRowMenuCopied] = useState(false);
  const [highlightedRowId, setHighlightedRowId] = useState<string | null>(null);
  const [cellSelectionAnchor, setCellSelectionAnchor] = useState<Cell | null>(null);
  const [cellSelectionEnd, setCellSelectionEnd] = useState<Cell | null>(null);
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [colDrag, setColDrag] = useState<{ propId: string; fromIdx: number; overIdx: number } | null>(null);
  const [isScrolledHorizontally, setIsScrolledHorizontally] = useState(false);
  const [footerMenuPropId, setFooterMenuPropId] = useState<string | null>(null);
  const headerCheckboxRef = useRef<HTMLInputElement>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pasteNoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextHeaderClickRef = useRef(false);

  const groupProp = useMemo(() => {
    const pid = viewConfig.groupBy?.propertyId;
    return pid ? properties.find((p) => p.id === pid) ?? null : null;
  }, [properties, viewConfig.groupBy]);

  const visibleGroups = useMemo(() => {
    if (!groupProp) return null;
    return groupRows({
      groupProp,
      rows,
      countedRows,
      groups,
      members,
      hideEmpty: viewConfig.groupBy?.hideEmpty === true,
    }).visibleGroups;
  }, [groupProp, rows, countedRows, groups, members, viewConfig.groupBy]);

  const visualRows = useMemo(() => {
    if (!visibleGroups) return rows;
    const out: DatabaseRow[] = [];
    for (const g of visibleGroups) {
      const gid = g.key ?? '__null__';
      if (!collapsedGroups.has(gid)) {
        out.push(...g.rows);
      }
    }
    return out;
  }, [visibleGroups, rows, collapsedGroups]);

  const visualRowIds = useMemo(() => visualRows.map((r) => r.id), [visualRows]);
  const [prevRowIds, setPrevRowIds] = useState<readonly string[]>(visualRowIds);
  const pendingMoveFocusRef = useRef(false);
  const rowIdsChanged =
    prevRowIds.length !== visualRowIds.length ||
    prevRowIds.some((id, i) => id !== visualRowIds[i]);

  if (rowIdsChanged) {
    const before = prevRowIds;
    const after = visualRowIds;
    const moveCell = (cell: Cell | null): Cell | null => {
      if (!cell) return null;
      const nextR = movedRow(cell.r, before, after);
      return nextR === null ? null : nextR === cell.r ? cell : { r: nextR, c: cell.c };
    };
    const nextFocused = moveCell(focusedCell);
    const nextEditing = moveCell(editingCell);
    const nextSeed = editSeed
      ? (() => {
          const nextR = movedRow(editSeed.r, before, after);
          return nextR === null ? null : nextR === editSeed.r ? editSeed : { ...editSeed, r: nextR };
        })()
      : null;
    const nextSelectedRow = selectedRow === null ? null : movedRow(selectedRow, before, after);

    let nextAnchor = cellSelectionAnchor;
    let nextEnd = cellSelectionEnd;
    if (cellSelectionAnchor && cellSelectionEnd) {
      const aR = movedRow(cellSelectionAnchor.r, before, after);
      const eR = movedRow(cellSelectionEnd.r, before, after);
      if (aR === null || eR === null || aR - eR !== cellSelectionAnchor.r - cellSelectionEnd.r) {
        nextAnchor = null;
        nextEnd = null;
      } else if (aR !== cellSelectionAnchor.r || eR !== cellSelectionEnd.r) {
        nextAnchor = { r: aR, c: cellSelectionAnchor.c };
        nextEnd = { r: eR, c: cellSelectionEnd.c };
      }
    } else if (cellSelectionAnchor || cellSelectionEnd) {
      nextAnchor = null;
      nextEnd = null;
    }

    setPrevRowIds(after);
    if (nextFocused !== focusedCell) {
      setFocusedCell(nextFocused);
      if (nextFocused && nextEditing === null) {
        pendingMoveFocusRef.current = true;
      }
    }
    if (nextEditing !== editingCell) setEditingCell(nextEditing);
    if (nextSeed !== editSeed) setEditSeed(nextSeed);
    if (nextSelectedRow !== selectedRow) setSelectedRow(nextSelectedRow);
    if (nextAnchor !== cellSelectionAnchor) setCellSelectionAnchor(nextAnchor);
    if (nextEnd !== cellSelectionEnd) setCellSelectionEnd(nextEnd);
  }

  const allRowsSelected = useMemo(
    () => areAllRowsSelected(selectedIds, visualRowIds),
    [selectedIds, visualRowIds],
  );
  const editableBulkProps = useMemo(
    () => properties.filter((p) => p.type !== 'title' && !isComputedPropertyType(p.type)),
    [properties],
  );

  useEffect(() => {
    setSelectedIds((prev) => {
      const next = pruneRowSelection(prev, visualRowIds);
      return next.size === prev.size ? prev : next;
    });
  }, [visualRowIds]);

  useEffect(() => {
    if (!headerCheckboxRef.current) return;
    headerCheckboxRef.current.indeterminate = selectedIds.size > 0 && !allRowsSelected;
  }, [selectedIds.size, allRowsSelected]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (pasteNoteTimerRef.current) clearTimeout(pasteNoteTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (selectedIds.size === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !editingCell && !bulkPropOpen && !rowMenu) {
        e.preventDefault();
        setSelectedIds(new Set());
        setSelectionAnchorId(null);
        setBulkError(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedIds.size, editingCell, bulkPropOpen, rowMenu]);

  useEffect(() => {
    if (rowMenu) setRowMenuCopied(false);
  }, [rowMenu]);

  function toggleGroupCollapsed(groupId: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }

  const gridRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<Cell | null>(null);
  const isEditingCell = editingCell !== null;

  useEffect(() => {
    if (!isEditingCell) {
      setEditSeed(null);
    }
  }, [isEditingCell]);

  useEffect(() => {
    onEditing?.(isEditingCell);
  }, [onEditing, isEditingCell]);

  useEffect(() => {
    return () => {
      onEditing?.(false);
    };
  }, [onEditing]);

  useEffect(() => {
    if (!pendingMoveFocusRef.current) return;
    pendingMoveFocusRef.current = false;
    if (isEditingCell || !focusedCell) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.hasAttribute('data-cell') && gridRef.current?.contains(active)) {
      focusDomCell(focusedCell.r, focusedCell.c);
    }
  }, [focusedCell, isEditingCell, visualRowIds]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending && visualRows.length > pending.r) {
      pendingFocusRef.current = null;
      setFocusedCell(pending);
      setEditingCell(null);
      setSelectedRow(null);
      requestAnimationFrame(() => {
        focusDomCell(pending.r, pending.c);
      });
    }
  }, [visualRows.length]);

  const getColWidth = useCallback(
    (prop: DatabaseProperty) => {
      if (localWidths[prop.id] !== undefined) return localWidths[prop.id];
      const saved = viewConfig.propertyWidths?.[prop.id];
      if (typeof saved === 'number') return saved;
      return defaultColumnWidth(prop.type);
    },
    [localWidths, viewConfig.propertyWidths],
  );

  const frozenCount = Math.max(0, Math.min(5, viewConfig.frozenColumns ?? 0, visibleProps.length));
  const wrapCells = viewConfig.wrapCells === true;
  const allOrderedIds = useMemo(
    () => getOrderedProperties(properties, viewConfig).map((p) => p.id),
    [properties, viewConfig],
  );
  const visiblePropIds = useMemo(() => visibleProps.map((p) => p.id), [visibleProps]);
  const membersNameMap = useMemo(
    () => new Map(members.map((m) => [m.userId, m.user.name])),
    [members],
  );

  const frozenLeftOffsets = useMemo(() => {
    const offsets: number[] = [];
    let acc = 52; // width of .db-row-handle-cell / .db-row-handle-spacer
    for (let i = 0; i < frozenCount; i++) {
      offsets.push(acc);
      const p = visibleProps[i];
      if (p) acc += getColWidth(p);
    }
    return offsets;
  }, [frozenCount, visibleProps, getColWidth]);

  function getSelectedCellRange(): { rMin: number; rMax: number; cMin: number; cMax: number } | null {
    if (cellSelectionAnchor && cellSelectionEnd) {
      return {
        rMin: Math.min(cellSelectionAnchor.r, cellSelectionEnd.r),
        rMax: Math.max(cellSelectionAnchor.r, cellSelectionEnd.r),
        cMin: Math.min(cellSelectionAnchor.c, cellSelectionEnd.c),
        cMax: Math.max(cellSelectionAnchor.c, cellSelectionEnd.c),
      };
    }
    if (!focusedCell) return null;
    return {
      rMin: focusedCell.r,
      rMax: focusedCell.r,
      cMin: focusedCell.c,
      cMax: focusedCell.c,
    };
  }

  function startColumnDrag(e: React.PointerEvent, prop: DatabaseProperty, colIdx: number) {
    if (!canShape || !onReorderColumns || e.button !== 0 || e.ctrlKey) return;
    const startX = e.clientX;
    let dragging = false;
    let currentOverIdx = colIdx;

    const onMove = (ev: PointerEvent) => {
      if (!dragging && Math.abs(ev.clientX - startX) < 5) return;
      dragging = true;
      const grid = gridRef.current;
      if (!grid) return;
      const headers = Array.from(grid.querySelectorAll<HTMLElement>('.db-table-th[data-col-idx]'));
      let bestIdx = colIdx;
      for (const h of headers) {
        const idx = Number(h.dataset.colIdx);
        if (!Number.isInteger(idx)) continue;
        const rect = h.getBoundingClientRect();
        const mid = rect.left + rect.width / 2;
        if (ev.clientX >= rect.left && ev.clientX <= rect.right) {
          bestIdx = ev.clientX < mid ? idx : idx;
          break;
        }
        if (ev.clientX > rect.right) {
          bestIdx = idx;
        }
      }
      currentOverIdx = Math.max(0, Math.min(visibleProps.length - 1, bestIdx));
      setColDrag({ propId: prop.id, fromIdx: colIdx, overIdx: currentOverIdx });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (dragging) {
        suppressNextHeaderClickRef.current = true;
        setColDrag(null);
        if (currentOverIdx !== colIdx) {
          const nextOrder = reorderVisibleColumns(
            allOrderedIds,
            visiblePropIds,
            colIdx,
            currentOverIdx,
          );
          onReorderColumns(nextOrder);
        }
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function handleHeaderKeyDown(e: React.KeyboardEvent, prop: DatabaseProperty, colIdx: number) {
    if (!canShape || !onReorderColumns) return;
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const targetIdx = e.key === 'ArrowLeft' ? colIdx - 1 : colIdx + 1;
    const nextVisible = moveColumn(visiblePropIds, colIdx, targetIdx);
    const moved = nextVisible.some((id, idx) => id !== visiblePropIds[idx]);
    if (!moved) return;
    const nextOrder = reorderVisibleColumns(
      allOrderedIds,
      visiblePropIds,
      colIdx,
      targetIdx,
    );
    onReorderColumns(nextOrder);
    requestAnimationFrame(() => {
      const btn = gridRef.current?.querySelector<HTMLElement>(
        `.db-table-th[data-col-id="${prop.id}"] .db-th-btn`,
      );
      btn?.focus();
    });
  }

  function showPasteNote(msg: string) {
    setPasteNote(msg);
    if (pasteNoteTimerRef.current) clearTimeout(pasteNoteTimerRef.current);
    pasteNoteTimerRef.current = setTimeout(() => {
      setPasteNote(null);
    }, 5000);
  }

  function handleCopyCells() {
    const range = getSelectedCellRange();
    if (!range || !navigator.clipboard?.writeText) return;
    const matrix: string[][] = [];
    for (let r = range.rMin; r <= range.rMax; r++) {
      const row = visualRows[r];
      if (!row) continue;
      const line: string[] = [];
      for (let c = range.cMin; c <= range.cMax; c++) {
        const prop = visibleProps[c];
        if (!prop) {
          line.push('');
          continue;
        }
        const val = prop.type === 'title' ? row.title : row.values[prop.id];
        line.push(formatCellForClipboard(prop, val, membersNameMap, relationRowTitles));
      }
      matrix.push(line);
    }
    if (matrix.length > 0) {
      void navigator.clipboard.writeText(buildTsv(matrix)).catch(() => {});
    }
  }

  async function handlePasteCells() {
    if (!canEdit) return;
    const range = getSelectedCellRange();
    if (!range || !navigator.clipboard?.readText) return;
    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      return;
    }
    const parsed = parseTsv(text);
    if (parsed.length === 0) return;

    const isSingleSource = parsed.length === 1 && (parsed[0]?.length ?? 0) === 1;
    const hasBlockSelection = range.rMax > range.rMin || range.cMax > range.cMin;

    let failedCount = 0;
    const updates: Promise<void>[] = [];

    if (isSingleSource && hasBlockSelection) {
      const raw = parsed[0]![0]!;
      for (let r = range.rMin; r <= range.rMax; r++) {
        const row = visualRows[r];
        if (!row) continue;
        for (let c = range.cMin; c <= range.cMax; c++) {
          const prop = visibleProps[c];
          if (!prop) continue;
          const coerced = coerceClipboardValue(prop, raw, { today: todayIso() });
          if (coerced.ok) {
            updates.push(onUpdateCell(row.id, prop.id, coerced.value));
          } else if (!coerced.skip) {
            failedCount++;
          }
        }
      }
    } else {
      for (let dr = 0; dr < parsed.length; dr++) {
        const r = range.rMin + dr;
        const row = visualRows[r];
        if (!row) break;
        const srcRow = parsed[dr]!;
        for (let dc = 0; dc < srcRow.length; dc++) {
          const c = range.cMin + dc;
          const prop = visibleProps[c];
          if (!prop) break;
          const coerced = coerceClipboardValue(prop, srcRow[dc]!, { today: todayIso() });
          if (coerced.ok) {
            updates.push(onUpdateCell(row.id, prop.id, coerced.value));
          } else if (!coerced.skip) {
            failedCount++;
          }
        }
      }
    }

    if (updates.length > 0) {
      await Promise.allSettled(updates);
    }
    if (failedCount > 0) {
      showPasteNote(
        failedCount === 1
          ? '1 cell could not be pasted'
          : `${failedCount} cells could not be pasted`,
      );
    }
  }

  function startColumnResize(e: React.PointerEvent, prop: DatabaseProperty) {
    if (!canEdit) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = getColWidth(prop);
    let latestW = startW;

    const onMove = (ev: PointerEvent) => {
      latestW = Math.max(80, Math.min(720, Math.round(startW + (ev.clientX - startX))));
      setLocalWidths((prev) => ({ ...prev, [prop.id]: latestW }));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (latestW !== startW) {
        onResizeColumn(prop.id, latestW);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function autoFitColumn(
    e: React.MouseEvent,
    prop: DatabaseProperty,
    colIdx: number,
  ) {
    if (!canEdit) return;
    e.preventDefault();
    e.stopPropagation();
    const grid = gridRef.current;
    const cellEls = grid?.querySelectorAll(`[data-cell$="-${colIdx}"]`);
    const samples = cellEls
      ? Array.from(cellEls, (el) => (el.textContent ?? '').trim())
      : [];
    const sampleEl =
      cellEls?.[0] ?? grid?.querySelector('[data-cell]') ?? grid ?? null;
    const measure = getTextMeasurer(sampleEl);
    const width = autoFitWidth(prop.type, prop.name, samples, measure);
    if (width !== getColWidth(prop)) {
      setLocalWidths((prev) => ({ ...prev, [prop.id]: width }));
      onResizeColumn(prop.id, width);
    }
  }

  function handleGridKeyDown(e: React.KeyboardEvent) {
    if (!focusedCell) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && editingCell === null) {
      const lower = e.key.toLowerCase();
      if (lower === 'd') {
        const row = visualRows[focusedCell.r];
        if (row && canEdit && onDuplicateRow) {
          e.preventDefault();
          void handleDuplicateSingleRow(row);
        }
        return;
      }
      if (lower === 'c') {
        const target = e.target;
        if (target instanceof HTMLElement && target.hasAttribute('data-cell')) {
          e.preventDefault();
          handleCopyCells();
        }
        return;
      }
      if (lower === 'v') {
        const target = e.target;
        if (target instanceof HTMLElement && target.hasAttribute('data-cell')) {
          e.preventDefault();
          void handlePasteCells();
        }
        return;
      }
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('.db-popover')) return;
    const isCell = target.hasAttribute('data-cell');
    const isInlineInput =
      target instanceof HTMLInputElement && target.classList.contains('db-inline-input');
    if (!isCell && !isInlineInput) return;

    const key = mapEventToKey(e);
    if (!key) return;

    const isEditing = editingCell !== null;
    if (isEditing && key.type !== 'Tab' && key.type !== 'Enter' && key.type !== 'Escape') {
      return;
    }

    if (
      !isEditing &&
      e.shiftKey &&
      (key.type === 'ArrowUp' ||
        key.type === 'ArrowDown' ||
        key.type === 'ArrowLeft' ||
        key.type === 'ArrowRight')
    ) {
      e.preventDefault();
      const anchor = cellSelectionAnchor ?? focusedCell;
      const dr = key.type === 'ArrowUp' ? -1 : key.type === 'ArrowDown' ? 1 : 0;
      const dc = key.type === 'ArrowLeft' ? -1 : key.type === 'ArrowRight' ? 1 : 0;
      const nextR = Math.max(0, Math.min(visualRows.length - 1, focusedCell.r + dr));
      const nextC = Math.max(0, Math.min(visibleProps.length - 1, focusedCell.c + dc));
      const nextCell = { r: nextR, c: nextC };
      setCellSelectionAnchor(anchor);
      setCellSelectionEnd(nextCell);
      setFocusedCell(nextCell);
      focusDomCell(nextR, nextC);
      return;
    }

    if (!isEditing) {
      setCellSelectionAnchor(null);
      setCellSelectionEnd(null);
    }

    if (selectedRow !== null && key.type === 'Delete' && isCell) {
      e.preventDefault();
      if (canEdit && onDeleteRow) {
        void handleDeleteSelectedRow();
      }
      return;
    }

    const state: GridState = {
      rows: visualRows.length,
      cols: visibleProps.length,
      focus: focusedCell,
      editing: isEditing,
      selectedRow,
    };
    const result: Result = reduce(state, key);

    e.preventDefault();

    if (!canEdit) {
      const isAllowedReadOnly =
        key.type === 'ArrowUp' ||
        key.type === 'ArrowDown' ||
        key.type === 'ArrowLeft' ||
        key.type === 'ArrowRight' ||
        (key.type === 'Tab' && result.effect.type !== 'create-row') ||
        (key.type === 'Escape' && !isEditing);
      if (!isAllowedReadOnly) return;
    }

    const { effect } = result;
    const nextFocus = result.state.focus;

    if (effect.type === 'create-row') {
      if (isEditing) {
        (document.activeElement as HTMLElement | null)?.blur();
      }
      pendingFocusRef.current = { r: visualRows.length, c: effect.focusAfter.c };
      setSelectedRow(result.state.selectedRow);
      setEditingCell(null);
      void onCreateRow();
      return;
    }

    if (effect.type === 'begin-edit') {
      const row = visualRows[focusedCell.r];
      const prop = visibleProps[focusedCell.c];
      if (!canEdit || !row || !prop || isComputedPropertyType(prop.type)) {
        return;
      }
      setSelectedRow(result.state.selectedRow);
      setFocusedCell(nextFocus);
      if (prop.type === 'checkbox') {
        const val = row.values[prop.id];
        setEditingCell(null);
        void onUpdateCell(row.id, prop.id, !(val === true));
        return;
      }
      setEditSeed(
        effect.replace === null
          ? null
          : { r: focusedCell.r, c: focusedCell.c, text: effect.replace },
      );
      setEditingCell(nextFocus);
      return;
    }

    setSelectedRow(result.state.selectedRow);
    setFocusedCell(nextFocus);
    setEditingCell(result.state.editing ? nextFocus : null);

    switch (effect.type) {
      case 'none': {
        const focusChanged =
          nextFocus !== null &&
          (nextFocus.r !== focusedCell.r || nextFocus.c !== focusedCell.c);
        if (focusChanged && !result.state.editing) {
          focusDomCell(nextFocus.r, nextFocus.c);
        }
        break;
      }
      case 'commit-edit': {
        (document.activeElement as HTMLElement | null)?.blur();
        if (nextFocus) {
          focusDomCell(nextFocus.r, nextFocus.c);
        }
        break;
      }
      case 'cancel-edit': {
        setEditingCell(null);
        if (nextFocus) {
          focusDomCell(nextFocus.r, nextFocus.c);
        }
        break;
      }
      case 'clear-cell': {
        if (!canEdit) break;
        const row = visualRows[effect.cell.r];
        const prop = visibleProps[effect.cell.c];
        if (
          row &&
          prop &&
          prop.type !== 'title' &&
          !isComputedPropertyType(prop.type) &&
          prop.type !== 'checkbox'
        ) {
          void onUpdateCell(row.id, prop.id, null);
        }
        break;
      }
    }
  }

  function focusDomCell(r: number, c: number) {
    const el = gridRef.current?.querySelector<HTMLElement>(
      `[data-cell="${r}-${c}"]`,
    );
    el?.focus();
  }

  function clearMultiSelection() {
    setSelectedIds(new Set());
    setSelectionAnchorId(null);
    setBulkPropOpen(false);
    setBulkPropId(null);
    setBulkError(null);
  }

  function handleRowCheckboxClick(e: React.MouseEvent, rowId: string) {
    e.stopPropagation();
    setBulkError(null);
    if (e.shiftKey) {
      setSelectedIds((prev) => selectRowRange(prev, visualRowIds, selectionAnchorId, rowId));
    } else {
      setSelectedIds((prev) => toggleRowSelection(prev, rowId));
    }
    setSelectionAnchorId(rowId);
  }

  function handleToggleSelectAll() {
    setBulkError(null);
    setSelectedIds((prev) => selectAllRows(prev, visualRowIds));
    setSelectionAnchorId(null);
  }

  async function handleBulkSetProperty(propId: string, value: unknown) {
    if (!canEdit || !onBulkUpdateRows || selectedIds.size === 0 || selectedIds.size > MAX_BULK_UPDATE_ROWS) {
      return;
    }
    setBulkBusy(true);
    setBulkError(null);
    try {
      const ids = orderedSelectedIds(selectedIds, visualRowIds);
      await onBulkUpdateRows(ids, { [propId]: value });
      setBulkPropOpen(false);
      setBulkPropId(null);
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : 'Bulk update failed.');
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleBulkDuplicate() {
    if (!canEdit || !onDuplicateRow || selectedIds.size === 0 || bulkBusy) return;
    setBulkBusy(true);
    setBulkError(null);
    try {
      const ids = orderedSelectedIds(selectedIds, visualRowIds);
      for (const id of ids) {
        await onDuplicateRow(id);
      }
      clearMultiSelection();
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleBulkDelete() {
    if (!canEdit || !onDeleteRow || selectedIds.size === 0 || bulkBusy) return;
    setBulkBusy(true);
    setBulkError(null);
    try {
      const ids = orderedSelectedIds(selectedIds, visualRowIds);
      for (const id of ids) {
        await onDeleteRow(id);
      }
      clearMultiSelection();
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleDuplicateSingleRow(row: DatabaseRow) {
    if (!canEdit || !onDuplicateRow) return;
    const created = await onDuplicateRow(row.id);
    if (created) {
      setHighlightedRowId(created.id);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedRowId((cur) => (cur === created.id ? null : cur));
      }, 2000);
      requestAnimationFrame(() => {
        const el = gridRef.current?.querySelector<HTMLElement>(`[data-row-id="${created.id}"]`);
        el?.scrollIntoView({ block: 'nearest' });
      });
    }
  }

  function handleCopyRowLink(rowId: string) {
    const url = `${window.location.origin}${buildPagePath(rowId)}`;
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(url)
      .then(() => {
        setRowMenuCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setRowMenuCopied(false);
          setRowMenu(null);
        }, 700);
      })
      .catch(() => {
        // Silent fallback if clipboard access is denied.
      });
  }

  function handleClearSelection() {
    setSelectedRow(null);
    if (focusedCell) {
      focusDomCell(focusedCell.r, focusedCell.c);
    }
  }

  async function handleDeleteSelectedRow() {
    if (!canEdit || !onDeleteRow || selectedRow === null) return;
    const row = visualRows[selectedRow];
    if (!row) return;
    const deletedIdx = selectedRow;
    const col = focusedCell?.c ?? 0;
    await onDeleteRow(row.id);
    setSelectedRow(null);
    const remainingCount = visualRows.length - 1;
    if (remainingCount > 0) {
      const nextR = Math.min(deletedIdx, remainingCount - 1);
      const nextC = Math.min(col, Math.max(0, visibleProps.length - 1));
      const nextFocus: Cell = { r: nextR, c: nextC };
      setFocusedCell(nextFocus);
      setEditingCell(null);
      requestAnimationFrame(() => {
        focusDomCell(nextFocus.r, nextFocus.c);
      });
    } else {
      setFocusedCell(null);
      setEditingCell(null);
    }
  }

  function handleRowDrop(targetRowId: string) {
    const spot = canReorder && dragRowId ? dropSpot(rows.map((r) => r.id), dragRowId, targetRowId) : null;
    if (spot) void onReorderRows(dragRowId!, spot);
    setDragRowId(null);
    setDragOverRowId(null);
  }

  function renderDataRow(row: DatabaseRow, rIdx: number) {
    const isMultiSelected = selectedIds.has(row.id);
    const isHighlighted = highlightedRowId === row.id;
    const rowColors = colorsOf ? colorsOf(row) : null;
    return (
      <div
        key={row.id}
        data-row-id={row.id}
        data-rule-bg={rowColors?.row ?? undefined}
        role="row"
        aria-rowindex={rIdx + 2}
        aria-selected={isMultiSelected || selectedRow === rIdx}
        className={`db-table-row db-table-data-row ${dragOverRowId === row.id ? 'is-drag-over' : ''} ${isMultiSelected || selectedRow === rIdx ? 'is-row-selected' : ''} ${isHighlighted ? 'is-row-highlighted' : ''}`}
        draggable={canReorder}
        onContextMenu={(e) => {
          e.preventDefault();
          setRowMenu({ row, x: e.clientX, y: e.clientY });
        }}
        onDragStart={(e) => {
          if (!canReorder) return;
          setDragRowId(row.id);
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', row.id);
        }}
        onDragOver={(e) => {
          if (!canReorder || !dragRowId || dragRowId === row.id) return;
          e.preventDefault();
          setDragOverRowId(row.id);
        }}
        onDragLeave={() => {
          if (dragOverRowId === row.id) setDragOverRowId(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          handleRowDrop(row.id);
        }}
        onDragEnd={() => {
          setDragRowId(null);
          setDragOverRowId(null);
        }}
      >
        <div
          className={`db-row-handle-cell ${selectedIds.size > 0 ? 'has-selection' : ''} ${frozenCount > 0 ? 'is-frozen-handle' : ''}`}
        >
          <input
            type="checkbox"
            className="db-row-checkbox"
            checked={isMultiSelected}
            aria-label={`Select ${row.title || 'Untitled'}`}
            onClick={(e) => handleRowCheckboxClick(e, row.id)}
            onChange={() => {}}
          />
          {canReorder && (
            <span
              className="db-row-drag-handle"
              title="Drag to reorder"
              aria-hidden="true"
            >
              <DragHandleIcon size={13} />
            </span>
          )}
          <button
            type="button"
            className="db-row-menu-trigger"
            aria-label={`Row actions for ${row.title || 'Untitled'}`}
            aria-haspopup="menu"
            aria-expanded={rowMenu?.row.id === row.id}
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              setRowMenu({ row, x: rect.right + 4, y: rect.top });
            }}
          >
            <MoreIcon size={12} />
          </button>
        </div>
        {visibleProps.map((prop, cIdx) => {
          const width = getColWidth(prop);
          const isEditing = editingCell?.r === rIdx && editingCell?.c === cIdx;
          const isFocused = focusedCell?.r === rIdx && focusedCell?.c === cIdx;
          const val = prop.type === 'title' ? row.title : row.values[prop.id];
          const isFrozen = cIdx < frozenCount;
          const isFrozenLast = isFrozen && cIdx === frozenCount - 1;
          const isColDragging = colDrag?.propId === prop.id;
          const selRange = getSelectedCellRange();
          const isInBlock =
            selRange !== null &&
            (selRange.rMax > selRange.rMin || selRange.cMax > selRange.cMin) &&
            rIdx >= selRange.rMin &&
            rIdx <= selRange.rMax &&
            cIdx >= selRange.cMin &&
            cIdx <= selRange.cMax;

          return (
            <div
              key={prop.id}
              role="gridcell"
              aria-colindex={cIdx + 1}
              tabIndex={isFocused || (focusedCell === null && rIdx === 0 && cIdx === 0) ? 0 : -1}
              data-cell={`${rIdx}-${cIdx}`}
              data-rule-bg={rowColors?.cells[prop.id]}
              className={`db-table-td ${isEditing ? 'is-editing' : ''} ${isFrozen ? 'is-frozen' : ''} ${isFrozenLast ? 'is-frozen-last' : ''} ${isFrozenLast && isScrolledHorizontally ? 'is-scrolled' : ''} ${isColDragging ? 'is-col-dragging' : ''} ${isInBlock ? 'is-cell-selected' : ''}`}
              style={{
                width,
                minWidth: width,
                ...(isFrozen ? { left: frozenLeftOffsets[cIdx] } : {}),
              }}
              onMouseDown={(e) => {
                if (e.shiftKey && focusedCell) {
                  e.preventDefault();
                  setCellSelectionAnchor((prev) => prev ?? focusedCell);
                  setCellSelectionEnd({ r: rIdx, c: cIdx });
                  setFocusedCell({ r: rIdx, c: cIdx });
                  focusDomCell(rIdx, cIdx);
                } else {
                  setCellSelectionAnchor(null);
                  setCellSelectionEnd(null);
                }
              }}
              onFocus={() => {
                setFocusedCell({ r: rIdx, c: cIdx });
                if (selectedRow !== null && selectedRow !== rIdx) {
                  setSelectedRow(null);
                }
              }}
            >
              <CellEditor
                property={prop}
                rowId={row.id}
                value={val}
                canEdit={canEdit}
                editing={isEditing}
                initialText={
                  editSeed && editSeed.r === rIdx && editSeed.c === cIdx
                    ? editSeed.text
                    : null
                }
                onStartEdit={() => setEditingCell({ r: rIdx, c: cIdx })}
                onStopEdit={() =>
                  // Only this cell's own editor may close its edit: a save that finishes late (after Tab moved on and the
                  // next cell is already being edited) must not cancel the new edit.
                  setEditingCell((cur) => (cur && cur.r === rIdx && cur.c === cIdx ? null : cur))
                }
                onCommit={(nextVal) => onUpdateCell(row.id, prop.id, nextVal)}
                onLeave={(nextVal) => onUpdateCell(row.id, prop.id, nextVal, { keepalive: true })}
                onUpdateProperty={
                  canShape
                    ? (propId, patch) => onUpdateProperty(propId, patch)
                    : undefined
                }
                members={members}
                relationRowTitles={relationRowTitles}
                onLinkTitles={onLinkTitles}
                onOpenRow={prop.type === 'title' ? () => onOpenRow(row) : undefined}
              />
            </div>
          );
        })}
      </div>
    );
  }

  let groupedRowOffset = 0;
  const bulkProp = bulkPropId ? properties.find((p) => p.id === bulkPropId) ?? null : null;
  const overBulkLimit = selectedIds.size > MAX_BULK_UPDATE_ROWS;

  return (
    <div
      className="db-table-scroll"
      onScroll={(e) => {
        const scrolled = e.currentTarget.scrollLeft > 0;
        if (scrolled !== isScrolledHorizontally) {
          setIsScrolledHorizontally(scrolled);
        }
      }}
    >
      {pasteNote && (
        <div className="db-paste-note" role="status" aria-live="polite">
          <span>{pasteNote}</span>
          <button
            type="button"
            className="db-link-btn"
            onClick={() => setPasteNote(null)}
          >
            Dismiss
          </button>
        </div>
      )}
      {selectedIds.size > 0 ? (
        <div className="db-bulk-bar-wrap">
          <div className="db-bulk-bar" role="toolbar" aria-label="Selected rows actions">
            <span className="db-bulk-count">
              {selectedIds.size === 1 ? '1 row selected' : `${selectedIds.size} rows selected`}
            </span>
            {canEdit && onBulkUpdateRows && (
              <div className="db-popover-anchor">
                <button
                  type="button"
                  className="db-bulk-btn"
                  disabled={overBulkLimit || bulkBusy}
                  aria-expanded={bulkPropOpen}
                  onClick={() => {
                    setBulkPropOpen((o) => !o);
                    setBulkPropId(null);
                    setBulkError(null);
                  }}
                >
                  Set property
                </button>
                {bulkPropOpen && (
                  <Popover onDismiss={() => { setBulkPropOpen(false); setBulkPropId(null); }} placement="bottom-start" className="db-popover db-bulk-prop-popover" role="dialog" aria-label="Set property on selected rows">
                    {!bulkProp ? (
                      <div className="db-popover-list">
                        {editableBulkProps.length === 0 ? (
                          <div className="db-popover-empty">No editable properties.</div>
                        ) : (
                          editableBulkProps.map((prop) => (
                            <button
                              key={prop.id}
                              type="button"
                              className="db-menu-item"
                              onClick={() => setBulkPropId(prop.id)}
                            >
                              <PropertyTypeIcon type={prop.type} size={13} className="db-prop-icon" />
                              <span>{prop.name}</span>
                            </button>
                          ))
                        )}
                      </div>
                    ) : (
                      <div className="db-bulk-editor-wrap">
                        <div className="db-popover-head">
                          <button
                            type="button"
                            className="db-link-btn"
                            onClick={() => setBulkPropId(null)}
                          >
                            Back
                          </button>
                          <span className="db-popover-title">{bulkProp.name}</span>
                        </div>
                        <CellEditor
                          property={bulkProp}
                          value={bulkProp.type === 'checkbox' ? false : null}
                          canEdit={true}
                          editing={true}
                          onStartEdit={() => {}}
                          onStopEdit={() => {
                            if (bulkProp.type !== 'checkbox') {
                              setBulkPropOpen(false);
                              setBulkPropId(null);
                            }
                          }}
                          onCommit={(val) => void handleBulkSetProperty(bulkProp.id, val)}
                          onUpdateProperty={
                            canShape ? (propId, patch) => onUpdateProperty(propId, patch) : undefined
                          }
                          members={members}
                          relationRowTitles={relationRowTitles}
                          onLinkTitles={onLinkTitles}
                        />
                      </div>
                    )}
                  </Popover>
                )}
              </div>
            )}
            {overBulkLimit && (
              <span className="db-bulk-limit-note">
                Limit {MAX_BULK_UPDATE_ROWS} for Set property
              </span>
            )}
            {canEdit && onDuplicateRow && (
              <button
                type="button"
                className="db-bulk-btn"
                disabled={bulkBusy}
                onClick={() => void handleBulkDuplicate()}
              >
                Duplicate
              </button>
            )}
            {canEdit && onDeleteRow && (
              <button
                type="button"
                className="db-bulk-btn"
                disabled={bulkBusy}
                onClick={() => void handleBulkDelete()}
              >
                Delete
              </button>
            )}
            <button
              type="button"
              className="db-bulk-btn"
              disabled={bulkBusy}
              onClick={clearMultiSelection}
            >
              Clear
            </button>
          </div>
          {bulkError && (
            <div className="db-inline-error" role="alert">
              {bulkError}
            </div>
          )}
        </div>
      ) : (
        selectedRow !== null && (
          <div className="db-selection-bar" role="toolbar" aria-label="Selection">
            <span>1 selected</span>
            {canEdit && onDeleteRow && (
              <button
                type="button"
                className="db-btn-sm db-btn-danger"
                aria-label="Delete selected row"
                onClick={() => void handleDeleteSelectedRow()}
              >
                Delete
              </button>
            )}
            <button
              type="button"
              className="db-icon-btn"
              aria-label="Clear selection"
              onClick={handleClearSelection}
            >
              ×
            </button>
          </div>
        )
      )}
      <div
        ref={gridRef}
        className={`db-table-grid ${wrapCells ? 'is-wrap-cells' : ''}`}
        role="grid"
        aria-rowcount={visualRows.length + 1}
        aria-colcount={visibleProps.length}
        onKeyDown={handleGridKeyDown}
      >
        {/* Header row */}
        <div className="db-table-row db-table-header-row" role="row" aria-rowindex={1}>
          <div
            className={`db-row-handle-spacer ${selectedIds.size > 0 ? 'has-selection' : ''} ${frozenCount > 0 ? 'is-frozen-handle' : ''}`}
          >
            <input
              ref={headerCheckboxRef}
              type="checkbox"
              className="db-row-checkbox db-header-checkbox"
              checked={allRowsSelected}
              disabled={visualRows.length === 0}
              aria-label="Select all rows"
              onChange={handleToggleSelectAll}
            />
          </div>
          {visibleProps.map((prop, colIdx) => {
            const width = getColWidth(prop);
            const menuOpen = headerMenuPropId === prop.id;
            const isFrozen = colIdx < frozenCount;
            const isFrozenLast = isFrozen && colIdx === frozenCount - 1;
            const isDraggingThis = colDrag?.propId === prop.id;
            const showInsLeft =
              colDrag !== null &&
              colDrag.overIdx === colIdx &&
              colDrag.overIdx < colDrag.fromIdx;
            const showInsRight =
              colDrag !== null &&
              colDrag.overIdx === colIdx &&
              colDrag.overIdx > colDrag.fromIdx;

            return (
              <div
                key={prop.id}
                role="columnheader"
                aria-colindex={colIdx + 1}
                data-col-id={prop.id}
                data-col-idx={colIdx}
                className={`db-table-th ${isFrozen ? 'is-frozen' : ''} ${isFrozenLast ? 'is-frozen-last' : ''} ${isFrozenLast && isScrolledHorizontally ? 'is-scrolled' : ''} ${isDraggingThis ? 'is-col-dragging' : ''} ${showInsLeft ? 'is-col-insert-left' : ''} ${showInsRight ? 'is-col-insert-right' : ''}`}
                style={{
                  width,
                  minWidth: width,
                  ...(isFrozen ? { left: frozenLeftOffsets[colIdx] } : {}),
                }}
                onContextMenu={(e) => {
                  // Ignore contextmenu events bubbling from the portaled menu itself.
                  if (locked || !(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
                  e.preventDefault();
                  setHeaderMenuPropId(prop.id);
                }}
              >
                <button
                  type="button"
                  className="db-th-btn"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onPointerDown={(e) => startColumnDrag(e, prop, colIdx)}
                  onKeyDown={(e) => handleHeaderKeyDown(e, prop, colIdx)}
                  onClick={() => {
                    if (suppressNextHeaderClickRef.current) {
                      suppressNextHeaderClickRef.current = false;
                      return;
                    }
                    if (locked) return;
                    setHeaderMenuPropId(menuOpen ? null : prop.id);
                  }}
                >
                  <PropertyTypeIcon type={prop.type} size={13} className="db-prop-icon" />
                  <span className="db-th-name">{prop.name}</span>
                </button>
                {canShape && (
                  <div
                    className="db-col-resizer"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={`Resize ${prop.name}`}
                    title="Double-click to fit"
                    onPointerDown={(e) => startColumnResize(e, prop)}
                    onDoubleClick={(e) => autoFitColumn(e, prop, colIdx)}
                  />
                )}
                {menuOpen && (
                  <ColumnHeaderMenu
                    property={prop}
                    colIdx={colIdx}
                    frozenCount={frozenCount}
                    wrapCells={wrapCells}
                    canEdit={canEdit}
                    onRename={async (name) => {
                      await onUpdateProperty(prop.id, { name });
                      setHeaderMenuPropId(null);
                    }}
                    onChangeType={async (type) => {
                      await onUpdateProperty(prop.id, { type });
                      setHeaderMenuPropId(null);
                    }}
                    onEditFormula={
                      prop.type === 'formula'
                        ? () => {
                            setHeaderMenuPropId(null);
                            setFormulaEditPropId(prop.id);
                          }
                        : undefined
                    }
                    rollupTargetDatabaseId={rollupTargetId(properties, (prop.config as Partial<RollupConfig> | null)?.relationPropertyId)}
                    onChangeRollupProperty={async (targetPropertyId) => {
                      await onUpdateProperty(prop.id, { config: { ...prop.config, targetPropertyId } });
                      setHeaderMenuPropId(null);
                    }}
                    onSort={(dir) => {
                      onSortProperty(prop.id, dir);
                      setHeaderMenuPropId(null);
                    }}
                    onFreezeUpTo={
                      onChangeFrozenColumns && colIdx < 5
                        ? (count) => {
                            onChangeFrozenColumns(count);
                            setHeaderMenuPropId(null);
                          }
                        : undefined
                    }
                    onToggleWrap={
                      onToggleWrapCells
                        ? () => {
                            onToggleWrapCells(!wrapCells);
                            setHeaderMenuPropId(null);
                          }
                        : undefined
                    }
                    onHide={() => {
                      onHideProperty(prop.id);
                      setHeaderMenuPropId(null);
                    }}
                    onDelete={async () => {
                      await onDeleteProperty(prop.id);
                      setHeaderMenuPropId(null);
                    }}
                    onClose={() => setHeaderMenuPropId(null)}
                  />
                )}
              </div>
            );
          })}
          {canShape && (
            <div className="db-table-th db-th-add-wrap">
              <button
                type="button"
                className="db-th-add-btn"
                aria-label="Add property"
                title="Add property"
                onClick={() => setAddPropOpen((o) => !o)}
              >
                <PlusIcon size={14} />
              </button>
              {addPropOpen && (
                <AddPropertyPopover
                  databaseId={databaseId}
                  properties={properties}
                  workspaceDatabases={workspaceDatabases}
                  onCreate={async (input) => {
                    await onCreateProperty(input);
                    setAddPropOpen(false);
                  }}
                  onClose={() => setAddPropOpen(false)}
                />
              )}
            </div>
          )}
        </div>

        {/* Data rows */}
        {visibleGroups ? (
          visibleGroups.length === 0 ? (
            <div className="db-empty-state">
              <p className="db-empty-title">No rows match the current view.</p>
              {canEdit && (
                <button
                  type="button"
                  className="db-btn-sm db-btn-primary"
                  onClick={() => void onCreateRow()}
                >
                  <PlusIcon size={13} />
                  <span>New row</span>
                </button>
              )}
            </div>
          ) : (
            visibleGroups.map((group) => {
              const gid = group.key ?? '__null__';
              const isCollapsed = collapsedGroups.has(gid);
              return (
                <div key={gid} className="db-table-group" role="rowgroup" aria-label={group.label}>
                  <div className="db-table-group-header">
                    <button
                      type="button"
                      className="db-table-group-toggle"
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleGroupCollapsed(gid)}
                    >
                      <ChevronDownIcon
                        size={12}
                        className={`db-table-group-chevron${isCollapsed ? ' is-collapsed' : ''}`}
                      />
                      <OptionPill name={group.label} color={group.color} />
                      <span className="db-board-col-count">{group.count}</span>
                    </button>
                  </div>
                  {!isCollapsed && (
                    <>
                      {group.rows.map((row) => renderDataRow(row, groupedRowOffset++))}
                      {canEdit && groupProp && (
                        <div className="db-table-group-footer">
                          <button
                            type="button"
                            className="db-table-new-row-btn"
                            onClick={() =>
                              void onCreateRow({
                                [groupProp.id]: groupValueForKey(groupProp.type, group.key),
                              })
                            }
                          >
                            <PlusIcon size={13} />
                            <span>New</span>
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })
          )
        ) : rows.length === 0 ? (
          <div className="db-empty-state">
            <p className="db-empty-title">No rows match the current view.</p>
            {canEdit && (
              <button
                type="button"
                className="db-btn-sm db-btn-primary"
                onClick={() => void onCreateRow()}
              >
                <PlusIcon size={13} />
                <span>New row</span>
              </button>
            )}
          </div>
        ) : (
          rows.map((row, rIdx) => renderDataRow(row, rIdx))
        )}

        {/* "+ New", directly below the last row */}
        {canEdit && !visibleGroups && rows.length > 0 && (
          <div className="db-table-footer">
            <button
              type="button"
              className="db-table-new-row-btn"
              onClick={() => void onCreateRow()}
            >
              <PlusIcon size={13} />
              <span>New</span>
            </button>
          </div>
        )}

        {/* Footer calculation row */}
        {visibleProps.length > 0 && (
          <div className="db-table-row db-table-footer-calc" role="row" aria-label="Column calculations">
            <div className={`db-row-handle-spacer ${frozenCount > 0 ? 'is-frozen-handle' : ''}`} />
            {visibleProps.map((prop, cIdx) => {
              const width = getColWidth(prop);
              const kind = viewConfig.footers?.[prop.id] ?? null;
              const isFrozen = cIdx < frozenCount;
              const isFrozenLast = isFrozen && cIdx === frozenCount - 1;
              const validKinds = getValidFooterKinds(prop.type, prop.config);
              const menuOpen = footerMenuPropId === prop.id;
              const val = footerValues[prop.id];
              const label = kind
                ? footerLoading
                  ? '…'
                  : formatFooterValue(kind, val, {
                      propertyType: prop.type,
                      truncated: footerTruncated,
                    })
                : '';

              return (
                <div
                  key={prop.id}
                  role="gridcell"
                  aria-colindex={cIdx + 1}
                  className={`db-table-td db-footer-td ${isFrozen ? 'is-frozen' : ''} ${isFrozenLast ? 'is-frozen-last' : ''} ${isFrozenLast && isScrolledHorizontally ? 'is-scrolled' : ''}`}
                  style={{
                    width,
                    minWidth: width,
                    ...(isFrozen ? { left: frozenLeftOffsets[cIdx] } : {}),
                  }}
                >
                  {canEdit && onChangeFooter ? (
                    <div className="db-popover-anchor db-footer-cell-wrap">
                      <button
                        type="button"
                        className={`db-footer-btn ${kind ? 'has-value' : ''}`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        aria-label={`Calculate ${prop.name}`}
                        onClick={() => setFooterMenuPropId(menuOpen ? null : prop.id)}
                      >
                        <span className={footerLoading && kind ? 'db-footer-loading' : ''}>
                          {label || 'Calculate'}
                        </span>
                      </button>
                      {menuOpen && (
                        <Popover
                          onDismiss={() => setFooterMenuPropId(null)}
                          placement="top-start"
                          className="db-popover db-footer-menu"
                          role="menu"
                          aria-label={`Calculation for ${prop.name}`}
                        >
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={kind === null}
                            className={`db-menu-item ${kind === null ? 'is-active' : ''}`}
                            onClick={() => {
                              onChangeFooter(prop.id, null);
                              setFooterMenuPropId(null);
                            }}
                          >
                            None
                          </button>
                          {validKinds.map((k) => (
                            <button
                              key={k}
                              type="button"
                              role="menuitemradio"
                              aria-checked={kind === k}
                              className={`db-menu-item ${kind === k ? 'is-active' : ''}`}
                              onClick={() => {
                                onChangeFooter(prop.id, k);
                                setFooterMenuPropId(null);
                              }}
                            >
                              {FOOTER_KIND_LABELS[k]}
                            </button>
                          ))}
                        </Popover>
                      )}
                    </div>
                  ) : (
                    <span className={`db-footer-static ${footerLoading && kind ? 'db-footer-loading' : ''}`}>
                      {label}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {formulaEditPropId &&
        (() => {
          const fp = properties.find((x) => x.id === formulaEditPropId);
          return fp ? (
            // The builder is large: it hangs from its own point near the top of the window, not from the table,
            // whose height would otherwise squash it.
            <div className="db-formula-anchor">
              <FormulaEditorPopover
                databaseId={databaseId}
                property={fp}
                properties={properties}
                onSave={async (expression) => {
                  await onUpdateProperty(fp.id, { config: { expression } });
                }}
                onClose={() => setFormulaEditPropId(null)}
              />
            </div>
          ) : null;
        })()}

      {rowMenu && (
        <span
          aria-hidden="true"
          style={{ position: 'fixed', top: rowMenu.y, left: rowMenu.x, width: 0, height: 0 }}
        >
          <Popover
            onDismiss={() => setRowMenu(null)}
            placement="bottom-start"
            className="db-popover db-row-menu"
            role="menu"
            aria-label="Row actions"
          >
          <button
            type="button"
            role="menuitem"
            className="db-menu-item db-row-menu-item"
            onClick={() => {
              const target = rowMenu.row;
              setRowMenu(null);
              onOpenRow(target);
            }}
          >
            <span>Open</span>
            <span className="db-menu-shortcut">Enter</span>
          </button>
          {canEdit && onDuplicateRow && (
            <button
              type="button"
              role="menuitem"
              className="db-menu-item db-row-menu-item"
              onClick={() => {
                const target = rowMenu.row;
                setRowMenu(null);
                void handleDuplicateSingleRow(target);
              }}
            >
              <span>Duplicate</span>
              <span className="db-menu-shortcut">Cmd+D</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="db-menu-item db-row-menu-item"
            onClick={() => handleCopyRowLink(rowMenu.row.id)}
          >
            <span>{rowMenuCopied ? 'Copied' : 'Copy link to row'}</span>
          </button>
          {onOpenRowInCentre && (
            <button
              type="button"
              role="menuitem"
              className="db-menu-item db-row-menu-item"
              onClick={() => {
                const target = rowMenu.row;
                setRowMenu(null);
                onOpenRowInCentre(target);
              }}
            >
              <span>Open in centre peek</span>
            </button>
          )}
          {canEdit && onDeleteRow && (
            <>
              <hr className="db-row-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="db-menu-item db-row-menu-item db-menu-danger"
                onClick={() => {
                  const targetId = rowMenu.row.id;
                  setRowMenu(null);
                  void onDeleteRow(targetId);
                }}
              >
                <span>Delete</span>
              </button>
            </>
          )}
          </Popover>
        </span>
      )}
    </div>
  );
}

/** The database that the rows of a rollup come from: the one its relation links to. */
function rollupTargetId(properties: DatabaseProperty[], relationPropertyId: string | undefined): string | undefined {
  const relation = properties.find((p) => p.id === relationPropertyId);
  return (relation?.config as Partial<RelationConfig> | undefined)?.targetDatabaseId;
}

/** The properties of the related database that a calculation can work with; null until they are known. */
function useRollupProperties(targetDatabaseId: string | undefined, fn: RollupFn | undefined) {
  const [loaded, setLoaded] = useState<{ databaseId: string; properties: DatabaseProperty[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wanted = fn !== undefined && rollupMissesProperty({ fn }) ? targetDatabaseId : undefined;
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    setError(null);
    api
      .getDatabase(wanted)
      .then((target) => {
        if (!cancelled) setLoaded({ databaseId: wanted, properties: target.properties });
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the related database.');
      });
    return () => {
      cancelled = true;
    };
  }, [wanted]);
  const choices = fn && wanted && loaded?.databaseId === wanted ? rollupProperties(fn, loaded.properties) : null;
  return { needed: wanted !== undefined, choices, error };
}

/** The property a rollup works on. `value` is undefined when none is chosen, or when the chosen one is gone. */
function RollupPropertySelect({
  choices,
  value,
  onChange,
}: {
  choices: DatabaseProperty[] | null;
  value: string | undefined;
  onChange: (propertyId: string) => void;
}) {
  return (
    <label className="db-field-label">
      <span>Property</span>
      <select className="db-select-sm" value={value ?? ''} disabled={choices === null} onChange={(e) => onChange(e.target.value)}>
        {value === undefined && (
          <option value="" disabled>
            {choices === null ? 'Loading…' : choices.length === 0 ? 'No matching properties' : 'Choose a property'}
          </option>
        )}
        {choices?.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function ColumnHeaderMenu({
  property,
  colIdx,
  frozenCount,
  wrapCells,
  canEdit,
  onRename,
  onChangeType,
  onSort,
  onFreezeUpTo,
  onToggleWrap,
  onHide,
  onDelete,
  onEditFormula,
  rollupTargetDatabaseId,
  onChangeRollupProperty,
  onClose,
}: {
  property: DatabaseProperty;
  colIdx: number;
  frozenCount: number;
  wrapCells: boolean;
  canEdit: boolean;
  onRename: (name: string) => Promise<void>;
  onChangeType: (type: PropertyType) => Promise<void>;
  onSort: (dir: 'asc' | 'desc') => void;
  onFreezeUpTo?: (count: number) => void;
  onToggleWrap?: () => void;
  onHide: () => void;
  onDelete: () => Promise<void>;
  onEditFormula?: () => void;
  /** Only for a rollup: the database its relation links to. */
  rollupTargetDatabaseId: string | undefined;
  onChangeRollupProperty: (targetPropertyId: string) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [nameDraft, setNameDraft] = useState(property.name);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const rollup = property.type === 'rollup' ? (property.config as Partial<RollupConfig>) : null;
  const rollupChoice = useRollupProperties(canEdit ? rollupTargetDatabaseId : undefined, rollup?.fn);
  const [rollupError, setRollupError] = useState<string | null>(null);

  const compatibleTypes = ADDABLE_PROPERTY_TYPES.filter(
    (t) => t !== property.type && canChangePropertyType(property.type, t),
  );

  return (
    <Popover ref={ref} onDismiss={onClose} placement="bottom-start" className="db-popover db-col-menu" role="menu" aria-label={`${property.name} options`}>
      {canEdit && (
        <form
          className="db-col-rename-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (nameDraft.trim() && nameDraft.trim() !== property.name) {
              void onRename(nameDraft.trim());
            } else {
              onClose();
            }
          }}
        >
          <input
            type="text"
            className="db-input-sm"
            value={nameDraft}
            aria-label="Property name"
            onChange={(e) => setNameDraft(e.target.value)}
          />
        </form>
      )}
      <div className="db-col-menu-type">
        <PropertyTypeIcon type={property.type} size={12} />
        <span>{PROPERTY_TYPE_LABELS[property.type]}</span>
      </div>
      {canEdit && compatibleTypes.length > 0 && (
        <div className="db-col-menu-section">
          <span className="db-col-menu-label">Change type</span>
          {compatibleTypes.map((t) => (
            <button
              key={t}
              type="button"
              role="menuitem"
              className="db-menu-item"
              onClick={() => void onChangeType(t)}
            >
              <PropertyTypeIcon type={t} size={13} />
              <span>{PROPERTY_TYPE_LABELS[t]}</span>
            </button>
          ))}
        </div>
      )}
      {canEdit && property.type === 'formula' && onEditFormula && (
        <div className="db-col-menu-section">
          <button
            type="button"
            role="menuitem"
            className="db-menu-item"
            onClick={onEditFormula}
          >
            Edit formula
          </button>
        </div>
      )}
      {rollup && rollupChoice.needed && (
        <div className="db-col-menu-section">
          <RollupPropertySelect
            choices={rollupChoice.choices}
            value={rollupChoice.choices?.find((p) => p.id === rollup.targetPropertyId)?.id}
            onChange={(id) => {
              setRollupError(null);
              onChangeRollupProperty(id).catch((err) =>
                setRollupError(err instanceof Error ? err.message : 'Could not change property.'),
              );
            }}
          />
          {(rollupError ?? rollupChoice.error) && (
            <div className="db-inline-error" role="alert">
              {rollupError ?? rollupChoice.error}
            </div>
          )}
        </div>
      )}
      <div className="db-col-menu-section">
        <button
          type="button"
          role="menuitem"
          className="db-menu-item"
          onClick={() => onSort('asc')}
        >
          Sort ascending
        </button>
        <button
          type="button"
          role="menuitem"
          className="db-menu-item"
          onClick={() => onSort('desc')}
        >
          Sort descending
        </button>
        {canEdit && (onFreezeUpTo || onToggleWrap) && (
          <>
            {onFreezeUpTo && (
              <button
                type="button"
                role="menuitem"
                className="db-menu-item db-row-menu-item"
                onClick={() =>
                  onFreezeUpTo(frozenCount === colIdx + 1 ? 0 : colIdx + 1)
                }
              >
                <span>
                  {frozenCount === colIdx + 1
                    ? 'Unfreeze columns'
                    : 'Freeze up to this column'}
                </span>
                <span className="db-menu-shortcut">{property.name}</span>
              </button>
            )}
            {onToggleWrap && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={wrapCells}
                className="db-menu-item db-row-menu-item"
                onClick={onToggleWrap}
              >
                <span>Wrap cell text</span>
                <span className="db-menu-shortcut">{wrapCells ? 'On' : 'Off'}</span>
              </button>
            )}
          </>
        )}
        {canEdit && property.type !== 'title' && (
          <button
            type="button"
            role="menuitem"
            className="db-menu-item"
            onClick={onHide}
          >
            Hide in view
          </button>
        )}
      </div>
      {canEdit && property.type !== 'title' && (
        <div className="db-col-menu-section">
          {!confirmDelete ? (
            <button
              type="button"
              role="menuitem"
              className="db-menu-item db-menu-danger"
              onClick={() => setConfirmDelete(true)}
            >
              <TrashIcon size={13} />
              <span>Delete property</span>
            </button>
          ) : (
            <div className="db-inline-confirm">
              <span>Delete property and all values?</span>
              <div className="db-inline-confirm-btns">
                <button type="button" className="db-btn-sm" onClick={() => setConfirmDelete(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="db-btn-sm db-btn-danger"
                  onClick={() => void onDelete()}
                >
                  Delete
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </Popover>
  );
}

export function AddPropertyPopover({
  databaseId,
  properties,
  workspaceDatabases,
  onCreate,
  onClose,
}: {
  databaseId: string;
  properties: DatabaseProperty[];
  workspaceDatabases: DatabaseSummary[];
  onCreate: (input: {
    name: string;
    type: PropertyType;
    config?: Record<string, unknown>;
    createBack?: boolean;
  }) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const [name, setName] = useState('');
  const [type, setType] = useState<PropertyType>('text');
  const [targetDbId, setTargetDbId] = useState(
    workspaceDatabases.find((d) => d.id !== databaseId)?.id ?? workspaceDatabases[0]?.id ?? '',
  );
  const [createBack, setCreateBack] = useState(true);
  const relationProps = properties.filter((p) => p.type === 'relation');
  const [rollupRelId, setRollupRelId] = useState(relationProps[0]?.id ?? '');
  const [rollupFn, setRollupFn] = useState<RollupFn>('count');
  const [rollupPropId, setRollupPropId] = useState('');
  const rollupChoice = useRollupProperties(
    type === 'rollup' ? rollupTargetId(properties, rollupRelId) : undefined,
    rollupFn,
  );
  const rollupProp = rollupChoice.choices?.find((p) => p.id === rollupPropId) ?? rollupChoice.choices?.[0];
  const [formulaExpr, setFormulaExpr] = useState('');
  const [formulaCheck, setFormulaCheck] = useState<{ ok: boolean; resultType?: string; error?: string } | null>(null);
  const [formulaChecking, setFormulaChecking] = useState(false);
  const [autoPrefix, setAutoPrefix] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (type !== 'formula') return;
    if (formulaExpr.trim() === '') {
      setFormulaCheck(null);
      return;
    }
    let cancelled = false;
    setFormulaChecking(true);
    const t = window.setTimeout(() => {
      api
        .validateFormula(databaseId, { expression: formulaExpr })
        .then((res) => {
          if (!cancelled)
            setFormulaCheck(res.ok ? { ok: true, resultType: res.resultType } : { ok: false, error: res.error });
        })
        .catch((err) => {
          if (!cancelled)
            setFormulaCheck({ ok: false, error: err instanceof Error ? err.message : 'Validation failed' });
        })
        .finally(() => {
          if (!cancelled) setFormulaChecking(false);
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [type, formulaExpr, databaseId]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim() || PROPERTY_TYPE_LABELS[type];
    setBusy(true);
    setError(null);
    try {
      let config: Record<string, unknown> | undefined;
      if (type === 'relation') {
        if (!targetDbId) {
          setError('Select a target database.');
          setBusy(false);
          return;
        }
        config = { targetDatabaseId: targetDbId, limit: 'many' };
      } else if (type === 'rollup') {
        if (!rollupRelId) {
          setError('Create a relation property before adding a rollup.');
          setBusy(false);
          return;
        }
        if (rollupChoice.needed && !rollupProp) {
          setError('The related database has no property for this calculation.');
          setBusy(false);
          return;
        }
        config = { relationPropertyId: rollupRelId, targetPropertyId: rollupProp?.id ?? null, fn: rollupFn };
      } else if (type === 'status') {
        config = {
          options: [
            { id: crypto.randomUUID(), name: 'Not started', color: 'gray', group: 'not_started' },
            { id: crypto.randomUUID(), name: 'In progress', color: 'blue', group: 'in_progress' },
            { id: crypto.randomUUID(), name: 'Done', color: 'green', group: 'done' },
          ],
        };
      } else if (type === 'formula') {
        if (formulaExpr.trim() === '') {
          setError('Enter a formula expression.');
          setBusy(false);
          return;
        }
        if (formulaCheck !== null && !formulaCheck.ok) {
          setError(formulaCheck.error ?? 'The formula is not valid yet.');
          setBusy(false);
          return;
        }
        config = { expression: formulaExpr.trim() };
      } else if (type === 'autonumber') {
        config = { prefix: autoPrefix.slice(0, 12) };
      }
      await onCreate({
        name: trimmed,
        type,
        config,
        ...(type === 'relation' ? { createBack } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add property.');
      setBusy(false);
    }
  }

  return (
    <Popover
      onDismiss={onClose}
      ref={ref}
      as="form"
      placement="bottom-start"
      className="db-popover db-add-prop-popover"
      onSubmit={(e) => void submit(e)}
    >
      <div className="db-popover-head">
        <span className="db-popover-title">New property</span>
      </div>
      <label className="db-field-label">
        <span>Name</span>
        <input
          type="text"
          className="db-input-sm"
          placeholder={PROPERTY_TYPE_LABELS[type]}
          value={name}
          autoFocus
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="db-field-label">
        <span>Type</span>
        <select
          className="db-select-sm"
          value={type}
          onChange={(e) => setType(e.target.value as PropertyType)}
        >
          {ADDABLE_PROPERTY_TYPES.map((t) => (
            <option key={t} value={t}>
              {PROPERTY_TYPE_LABELS[t]}
            </option>
          ))}
        </select>
      </label>

      {type === 'relation' && (
        <>
          <label className="db-field-label">
            <span>Related database</span>
            <select
              className="db-select-sm"
              value={targetDbId}
              onChange={(e) => setTargetDbId(e.target.value)}
            >
              {workspaceDatabases.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <label className="db-checkbox-label">
            <input
              type="checkbox"
              checked={createBack}
              onChange={(e) => setCreateBack(e.target.checked)}
            />
            <span>Two-way relation</span>
          </label>
        </>
      )}

      {type === 'rollup' && (
        <>
          <label className="db-field-label">
            <span>Relation</span>
            <select
              className="db-select-sm"
              value={rollupRelId}
              onChange={(e) => {
                setError(null);
                setRollupRelId(e.target.value);
              }}
            >
              {relationProps.length === 0 ? (
                <option value="">No relations yet</option>
              ) : (
                relationProps.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))
              )}
            </select>
          </label>
          <label className="db-field-label">
            <span>Calculate</span>
            <select
              className="db-select-sm"
              value={rollupFn}
              onChange={(e) => {
                setError(null);
                setRollupFn(e.target.value as RollupFn);
              }}
            >
              {ROLLUP_FNS.map((fn) => (
                <option key={fn} value={fn}>
                  {rollupFnLabel(fn)}
                </option>
              ))}
            </select>
          </label>
          {rollupChoice.needed && (
            <RollupPropertySelect choices={rollupChoice.choices} value={rollupProp?.id} onChange={setRollupPropId} />
          )}
        </>
      )}

      {type === 'formula' && (
        <>
          <label className="db-field-label">
            <span>Expression</span>
            <textarea
              className="db-formula-textarea"
              rows={3}
              spellCheck={false}
              placeholder='e.g. prop("Price") * prop("Qty")'
              value={formulaExpr}
              onChange={(e) => setFormulaExpr(e.target.value)}
            />
          </label>
          <div className="db-formula-status" aria-live="polite">
            {formulaChecking ? (
              <span className="db-formula-validating">Checking…</span>
            ) : formulaCheck === null ? (
              <span className="db-formula-hint">Start typing to validate.</span>
            ) : formulaCheck.ok ? (
              <span className="db-formula-ok">Valid · returns {formulaCheck.resultType}</span>
            ) : (
              <span className="db-formula-err">{formulaCheck.error}</span>
            )}
          </div>
        </>
      )}

      {type === 'autonumber' && (
        <label className="db-field-label">
          <span>Prefix (optional, max 12 chars)</span>
          <input
            type="text"
            className="db-input-sm"
            maxLength={12}
            placeholder="ID"
            value={autoPrefix}
            onChange={(e) => setAutoPrefix(e.target.value)}
          />
        </label>
      )}

      {(error ?? rollupChoice.error) && (
        <div className="db-inline-error" role="alert">
          {error ?? rollupChoice.error}
        </div>
      )}
      <div className="db-popover-footer">
        <button type="button" className="db-btn-sm" onClick={onClose}>
          Cancel
        </button>
        <button
          type="submit"
          className="db-btn-sm db-btn-primary"
          disabled={
            busy ||
            (type === 'formula' && formulaExpr.trim() === '') ||
            (type === 'rollup' && rollupChoice.needed && rollupChoice.choices === null)
          }
        >
          {busy ? 'Adding…' : 'Add property'}
        </button>
      </div>
    </Popover>
  );
}
