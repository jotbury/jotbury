import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GROUPABLE_PROPERTY_TYPES,
  MAX_ROW_SEARCH_LENGTH,
  dropSpot,
  isDateCapableProperty,
  moveItem,
  rowColorer,
  usableColorRules,
  viewDateProperties,
  type ColorRule,
  type DropSpot,
  type PropertyType,
  type RowColors,
  type SortItem,
  type TimelineZoom,
  type UnsavedView,
  type ViewConfig,
  type ViewFilterNode,
  type ViewGroupBy,
  type ViewType,
} from '@jotbury/shared';
import {
  ApiError,
  api,
  type DatabaseDetail,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseSummary,
  type DatabaseView,
  type Page,
  type ViewGroupHeader,
  type WorkspaceMemberItem,
} from '../api.ts';
import { BoardView } from './BoardView.tsx';
import { ColorRulesPopover } from './ColorRulesPopover.ts';
import { CsvImportDialog } from './CsvImportDialog.tsx';
import { CalendarView } from './CalendarView.tsx';
import { Popover } from './popover.tsx';
import { RowPeek } from './RowPeek.tsx';
import { TableView } from './TableView.tsx';
import { ViewNameField } from './ViewNameField.ts';
import { TimelineView } from './TimelineView.tsx';
import {
  FilterPopover,
  GroupPopover,
  PropertiesPopover,
  SortPopover,
} from './ViewPopovers.tsx';
import {
  CheckIcon,
  ChevronDownIcon,
  ColorIcon,
  DatabaseIcon,
  EyeIcon,
  FilterIcon,
  GroupIcon,
  MoreIcon,
  PlusIcon,
  SearchIcon,
  SortIcon,
  TrashIcon,
  ViewTypeIcon,
} from './icons.tsx';
import { OrderAsks, cellChangesOrder } from './live-order.ts';
import { MadeRows, readById, rowsWithMade } from './made-rows.ts';
import { firstPeriod, isOnTimeline, loadPeriodRows, loadRows, type ShownPeriod } from './periods.ts';
import { RemoveSortDialog } from './RemoveSortDialog.ts';
import { asksTheSame, settingsOf, stillUnsaved } from './unsaved-view.ts';
import { SEARCH_PAUSE_MS, VIEW_TYPE_LABELS, todayIso } from './utils.ts';
import { useSaveBeforeLeaving } from '../leaving.ts';
import { fieldAfter, TypedTitle, type PageHeaderPatch } from '../typed-title.ts';
import '../editor/edit1/colors.css';
import './databases.css';
import './step4-table.css';

/** How long after the last change of a view's settings it is acted upon. */
const SETTINGS_PAUSE_MS = 280;

const CREATABLE_VIEW_TYPES: ViewType[] = ['table', 'board', 'timeline', 'calendar'];

type ActivePopover = 'filter' | 'sort' | 'group' | 'colors' | 'properties' | 'add-view' | 'new-menu' | 'more' | null;
type PopoverSource = 'toolbar' | 'chip';

function countFilterRules(node: ViewFilterNode | null | undefined): number {
  if (!node) return 0;
  if ('and' in node) return node.and.reduce((sum, child) => sum + countFilterRules(child), 0);
  if ('or' in node) return node.or.reduce((sum, child) => sum + countFilterRules(child), 0);
  return 1;
}

export interface DatabaseContentProps {
  databaseId: string;
  workspaceId?: string;
  initialViewId?: string | null;
  allPages: Page[];
  onDatabaseUpdated?: (db: DatabaseDetail) => void;
  onOpenPage?: (pageId: string) => void;
  variant: 'full' | 'inline';
  readOnly?: boolean;
  /** "Lock database": properties and views cannot change. Defaults to what the database reported when loaded. */
  locked?: boolean;
}

export function DatabaseContent({
  databaseId,
  workspaceId,
  initialViewId = null,
  allPages,
  onDatabaseUpdated,
  onOpenPage,
  variant,
  readOnly = false,
  locked,
}: DatabaseContentProps) {
  const [db, setDb] = useState<DatabaseDetail | null>(null);
  const canEdit = Boolean(db?.canWrite) && !readOnly;
  const schemaLocked = locked ?? Boolean(db?.locked);
  // Properties, views and the database's own name and description. Row data follows canEdit.
  const canEditSchema = canEdit && !schemaLocked;
  const resolvedWorkspaceId = workspaceId ?? db?.workspaceId ?? '';
  const [views, setViews] = useState<DatabaseView[]>([]);
  const [activeViewId, setActiveViewId] = useState<string | null>(initialViewId);
  const [rows, setRows] = useState<DatabaseRow[]>([]);
  // Rows shown last here while the server has others before them that are not loaded yet (appendRowPage).
  const lateRowIds = useRef(new Set<string>());
  // The rows made in the open view, and those of them on the screen that the counts of the server leave out.
  const [madeRows] = useState(() => new MadeRows());
  const notCounted = useRef(new Set<string>());
  const [groups, setGroups] = useState<ViewGroupHeader[] | null>(null);
  // How many rows have no date (timeline). A new object with every answer, like `groups`.
  const [undatedTotal, setUndatedTotal] = useState<{ count: number } | null>(null);
  // The days the calendar or timeline on the screen shows, once it has moved from the ones it opened with.
  const [movedPeriod, setMovedPeriod] = useState<ShownPeriod | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [members, setMembers] = useState<WorkspaceMemberItem[]>([]);
  const [meId, setMeId] = useState('');
  const [workspaceDbs, setWorkspaceDbs] = useState<DatabaseSummary[]>([]);
  const [relationTitles, setRelationTitles] = useState<Map<string, string>>(new Map());

  const [initialLoading, setInitialLoading] = useState(true);
  // Starts true so the first paint shows a loading state instead of a flash of "No rows match".
  const [rowsLoading, setRowsLoading] = useState(true);
  // The view (or database, without views) whose rows have arrived at least once.
  const [shownRowsOf, setShownRowsOf] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [titleDraft, setTitleDraft] = useState('');
  const [typedTitle] = useState(() => new TypedTitle());
  const [descDraft, setDescDraft] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  // What the rows are searched for: the text in the box once the typing pauses, at once when the box is cleared.
  const [appliedSearch, setAppliedSearch] = useState('');
  const [activePopover, setActivePopover] = useState<ActivePopover>(null);
  const [popoverSource, setPopoverSource] = useState<PopoverSource>('toolbar');
  const [peekRowId, setPeekRowId] = useState<string | null>(null);
  // The open row as last seen: it stays open when a search or a reload leaves it out of the rows.
  const [peekCopy, setPeekCopy] = useState<DatabaseRow | null>(null);
  const [peekModeOverride, setPeekModeOverride] = useState<'side' | 'centre' | null>(null);
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [footerValues, setFooterValues] = useState<Record<string, number | string | null>>({});
  const [footerTruncated, setFooterTruncated] = useState(false);
  const [footerLoading, setFooterLoading] = useState(false);

  async function exportCsv() {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const blob = await api.exportDatabaseCsv(databaseId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(db?.name ?? 'database').replace(/[^A-Za-z0-9 _-]/g, '_')}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setExporting(false);
    }
  }

  // View tab actions
  const [tabMenuViewId, setTabMenuViewId] = useState<string | null>(null);
  const [renamingViewId, setRenamingViewId] = useState<string | null>(null);
  const [dragViewId, setDragViewId] = useState<string | null>(null);

  // Add view popover state
  const [newViewType, setNewViewType] = useState<ViewType>('table');
  const [newViewName, setNewViewName] = useState('');

  const patchViewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingViewSave = useRef<{ viewId: string; merge: ReturnType<typeof settingsOf> } | null>(null);
  /** Settled once the server has answered the last save of a view's settings. */
  const viewSave = useRef<Promise<unknown>>(Promise.resolve());

  // The filter and the sorts that this person has changed in a view and not saved for everyone, by view. The ref is
  // ahead of the state: whoever changes them can ask for the rows at once.
  const [changedByMe, setChangedByMe] = useState<Record<string, UnsavedView | null>>({});
  const changedByMeRef = useRef(changedByMe);
  const setChangedIn = useCallback((viewId: string, changed: UnsavedView | null) => {
    changedByMeRef.current = { ...changedByMeRef.current, [viewId]: changed };
    setChangedByMe(changedByMeRef.current);
  }, []);
  const savedViews = useRef(views);
  savedViews.current = views;
  const canEditSchemaRef = useRef(canEditSchema);
  canEditSchemaRef.current = canEditSchema;
  /** What a view is asked for by this person instead of its saved filter and sorts. Nothing when they may not change it. */
  const unsavedIn = useCallback((viewId: string): UnsavedView | null => {
    const saved = savedViews.current.find((v) => v.id === viewId);
    return saved && canEditSchemaRef.current ? stillUnsaved(saved.config, changedByMeRef.current[viewId]) : null;
  }, []);
  const askTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [savingForAll, setSavingForAll] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);

  const flushPendingViewSave = useCallback(() => {
    if (patchViewTimer.current) {
      clearTimeout(patchViewTimer.current);
      patchViewTimer.current = null;
    }
    const pending = pendingViewSave.current;
    if (!pending) return;
    pendingViewSave.current = null;
    api
      .updateView(pending.viewId, { merge: pending.merge }, { keepalive: true })
      .catch(() => {
        // Ignore errors when flushing on page unload / view switch.
      });
  }, []);

  useEffect(() => {
    const handlePageHide = () => {
      flushPendingViewSave();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingViewSave();
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushPendingViewSave();
    };
  }, [flushPendingViewSave]);

  useEffect(() => {
    return () => {
      flushPendingViewSave();
      if (askTimer.current) clearTimeout(askTimer.current);
      changedByMeRef.current = {};
      setChangedByMe({});
    };
  }, [databaseId, flushPendingViewSave]);

  /** Titles of linked rows: they come with the rows that link to them, and from the picker. */
  const rememberLinkTitles = useCallback((titles: Record<string, string>) => {
    setRelationTitles((prev) => new Map([...prev, ...Object.entries(titles)]));
  }, []);

  // Load database metadata, views, members, and workspace databases.
  const loadDatabase = useCallback(async () => {
    setInitialLoading(true);
    setError(null);
    try {
      const [detail, viewList] = await Promise.all([
        api.getDatabase(databaseId),
        api.listViews(databaseId),
      ]);
      const targetWsId = workspaceId ?? detail.workspaceId;
      const [memberList, dbList] = await Promise.all([
        api.listMembers(targetWsId).catch(() => [] as WorkspaceMemberItem[]),
        api.listDatabases(targetWsId).catch(() => [] as DatabaseSummary[]),
      ]);

      const resolvedCanEdit = detail.canWrite && !readOnly && !detail.locked;

      let ensuredViews = viewList;
      if (ensuredViews.length === 0 && resolvedCanEdit) {
        // Best effort: a failure here (e.g. 403 for a page-level viewer) must not hide the rows.
        try {
          const created = await api.createView(databaseId, {
            name: 'All items',
            type: 'table',
            config: { v: 1 },
          });
          ensuredViews = [created];
        } catch {
          ensuredViews = viewList;
        }
      }

      setDb(detail);
      setTitleDraft(detail.name);
      setDescDraft(detail.description ?? '');
      setViews(ensuredViews);
      setActiveViewId((cur) => {
        if (cur && ensuredViews.some((v) => v.id === cur)) return cur;
        if (initialViewId && ensuredViews.some((v) => v.id === initialViewId)) return initialViewId;
        return ensuredViews[0]?.id ?? null;
      });
      setMembers(memberList);
      setWorkspaceDbs(dbList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load database.');
    } finally {
      setInitialLoading(false);
    }
  }, [databaseId, workspaceId, initialViewId, readOnly]);

  useEffect(() => {
    setPeekRowId(null);
    setPeekModeOverride(null);
    setSearchQuery('');
    setActivePopover(null);
    void loadDatabase();
  }, [loadDatabase]);

  useEffect(() => {
    const text = searchQuery.trim();
    const timer = setTimeout(() => setAppliedSearch(text), text ? SEARCH_PAUSE_MS : 0);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Fetch rows for the active view (or fallback to listRows if no views exist for a viewer).
  // Read through refs: a delayed save calls back with the view and the search of when it was made.
  const activeViewIdRef = useRef(activeViewId);
  activeViewIdRef.current = activeViewId;
  const appliedSearchRef = useRef(appliedSearch);
  appliedSearchRef.current = appliedSearch;
  const openedView = views.find((v) => v.id === activeViewId) ?? null;
  const period = movedPeriod && movedPeriod.type === openedView?.type ? movedPeriod : firstPeriod(openedView);
  const periodRef = useRef(period);
  periodRef.current = period;
  const showPeriod = useCallback((next: ShownPeriod) => {
    setMovedPeriod((cur) => (cur?.type === next.type && cur.from === next.from && cur.to === next.to ? cur : next));
  }, []);
  const propertiesRef = useRef<DatabaseProperty[]>([]);
  propertiesRef.current = db?.properties ?? [];
  const rowsLengthRef = useRef(rows.length);
  rowsLengthRef.current = rows.length;
  const rowsRequest = useRef(0);
  /** What the rows on screen answer: view (or database, without views), search and period; null once its settings were changed. */
  const rowsAnswer = useRef<string | null>(null);
  /** What was unsaved in the filter and the sorts when the rows on screen were asked for: "Load more" goes on with that. */
  const rowsUnsaved = useRef<UnsavedView | null>(null);
  /** The message of the last failed load, which the next good one takes away. */
  const rowsError = useRef<string | null>(null);
  const fetchRows = useCallback(
    async (viewId: string | null, cursor?: string, settingsChanged = false, atLeast = 0) => {
      if (viewId !== activeViewIdRef.current) return; // another view has been opened, and reads its own rows
      if (settingsChanged) rowsAnswer.current = null;
      const request = ++rowsRequest.current;
      const isLatest = () => request === rowsRequest.current; // an older answer never replaces a newer one
      const search = appliedSearchRef.current || undefined;
      const shown = viewId ? periodRef.current : null;
      const unsaved = cursor ? rowsUnsaved.current : viewId ? unsavedIn(viewId) : null;
      const asked = JSON.stringify([viewId ?? databaseId, search, shown, unsaved]);
      setRowsLoading(true);
      const showPage = (items: DatabaseRow[], missing: string[] = [], kept: DatabaseRow[] | null = null) => {
        if (!cursor) lateRowIds.current = new Set(missing);
        setRows((prev) => rowsWithMade(prev, items, { first: !cursor, late: lateRowIds.current, missing, kept }));
      };
      try {
        if (viewId) {
          const read = (query: Parameters<typeof api.listViewRows>[1]) => api.listViewRows(viewId, { ...query, search }, unsaved);
          const res = shown ? await loadPeriodRows(read, shown, cursor, isLatest) : await loadRows(read, cursor, atLeast, isLatest);
          if (!res || !isLatest()) return;
          const missing = madeRows.missingFrom(res.items, !cursor, search ?? '');
          const [kept, counted] = await Promise.all([
            readById(missing, (ids) => api.listRows(databaseId, { ids, limit: ids.length })),
            // One that meets the filter by now can be on a page that is not loaded yet; then the server has counted it.
            readById(res.nextCursor ? missing : [], (ids) => read({ ids, limit: ids.length })),
          ]);
          if (!isLatest()) return;
          notCounted.current = new Set(missing);
          for (const row of counted?.items ?? []) notCounted.current.delete(row.id);
          rememberLinkTitles({ ...res.linkTitles, ...kept?.linkTitles });
          const dates = shown?.type === 'timeline' ? viewDateProperties('timeline', res.view.config, propertiesRef.current) : null;
          showPage(res.items, missing, kept && (dates && shown ? kept.items.filter((row) => isOnTimeline(row, dates, shown)) : kept.items));
          setGroups(res.groups);
          setUndatedTotal(res.total === null ? null : { count: res.total });
          setNextCursor(res.nextCursor);
        } else {
          const res = await api.listRows(databaseId, { limit: 100, cursor, search });
          if (!isLatest()) return;
          rememberLinkTitles(res.linkTitles);
          showPage(res.items);
          setGroups(null);
          setUndatedTotal(null);
          setNextCursor(res.nextCursor);
        }
        setShownRowsOf(viewId ?? databaseId);
        rowsAnswer.current = asked;
        rowsUnsaved.current = unsaved;
        setError((shown) => (shown === rowsError.current ? null : shown));
      } catch (err) {
        if (!isLatest()) return;
        rowsError.current = err instanceof Error ? err.message : 'Could not load rows.';
        setError(rowsError.current);
        // Rows that answer something else (another view, search, period, or settings from before a change) would pass for
        // this answer, and so would those of a view that the server refuses. When it only cannot answer now (a restart,
        // too many requests, no connection), the rows that were asked for stay.
        const refused = err instanceof ApiError && [400, 403, 404].includes(err.status);
        if (!cursor && (refused || rowsAnswer.current !== asked)) {
          setRows([]);
          setGroups(null);
          setUndatedTotal(null);
          setNextCursor(null);
        }
      } finally {
        if (isLatest()) setRowsLoading(false);
      }
    },
    [databaseId, rememberLinkTitles, madeRows, unsavedIn],
  );

  const fetchRowsRef = useRef(fetchRows);
  fetchRowsRef.current = fetchRows;
  const orderAsksRef = useRef<OrderAsks | null>(null);
  if (orderAsksRef.current === null) {
    orderAsksRef.current = new OrderAsks(
      () => {
        const viewId = activeViewIdRef.current;
        if (!viewId) return;
        const answers = orderAsksRef.current?.asking();
        void fetchRowsRef.current(viewId, undefined, false, rowsLengthRef.current).finally(() => orderAsksRef.current?.answered(answers));
      },
      () => {
        rowsRequest.current++;
        setRowsLoading(false);
      },
    );
  }
  const orderAsks = orderAsksRef.current;
  const handleTableEditing = useCallback((on: boolean) => {
    orderAsks.editing(on);
  }, [orderAsks]);

  useEffect(() => {
    madeRows.clear();
    orderAsks.clear();
  }, [activeViewId, madeRows, orderAsks]); // the view is opened anew

  useEffect(() => {
    if (initialLoading || !db) return;
    void fetchRows(activeViewId);
  }, [initialLoading, db?.id, activeViewId, appliedSearch, period?.type, period?.from, period?.to, fetchRows]);

  // The rows that were loaded when the counts of the server arrived: what it counted beyond them is still to be loaded.
  const counted = useRef({ groups, undatedTotal, rows });
  if (counted.current.groups !== groups || counted.current.undatedTotal !== undatedTotal) {
    counted.current = { groups, undatedTotal, rows: rows.filter((row) => !notCounted.current.has(row.id)) };
  }
  const countedRows = counted.current.rows;

  const activeView = useMemo(
    () => views.find((v) => v.id === activeViewId) ?? null,
    [views, activeViewId],
  );
  const unsaved = useMemo(
    () => (activeView && canEditSchema ? stillUnsaved(activeView.config, changedByMe[activeView.id]) : null),
    [activeView, canEditSchema, changedByMe],
  );
  useEffect(() => {
    let alive = true;
    api
      .whoAmI()
      .then((r) => {
        if (alive) setMeId(r.user.id);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  /** The settings of the open view as this person sees it. */
  const activeConfig = useMemo<ViewConfig>(() => ({ ...(activeView?.config ?? { v: 1 }), ...unsaved }), [activeView, unsaved]);
  const colorRules = useMemo(
    () => usableColorRules(activeConfig.colorRules, db?.properties ?? []),
    [activeConfig.colorRules, db?.properties],
  );
  const today = todayIso();
  const colorsOf = useMemo<((row: DatabaseRow) => RowColors) | null>(
    () =>
      colorRules.length > 0 && db
        ? rowColorer(colorRules, db.properties, {
            userId: meId,
            today,
            startOfDay: (day) => new Date(`${day}T00:00:00`).toISOString(),
          })
        : null,
    [colorRules, db?.properties, meId, today],
  );

  const footersKey = useMemo(
    () => JSON.stringify(activeConfig.footers ?? {}),
    [activeConfig.footers],
  );
  const filterKey = useMemo(
    () => JSON.stringify(activeConfig.filter ?? null),
    [activeConfig.filter],
  );

  useEffect(() => {
    if (initialLoading || !db || activeView?.type !== 'table') return;
    const footers = activeConfig.footers;
    if (!footers || Object.keys(footers).length === 0) {
      setFooterValues({});
      setFooterTruncated(false);
      setFooterLoading(false);
      return;
    }
    let cancelled = false;
    setFooterLoading(true);
    const timer = setTimeout(() => {
      api
        .computeFooters(db.id, {
          viewId: activeView?.id,
          ...(unsaved?.filter !== undefined ? { unsaved: { filter: unsaved.filter } } : {}),
          footers,
        })
        .then((res) => {
          if (cancelled) return;
          setFooterValues(res.values);
          setFooterTruncated(res.truncated === true);
        })
        .catch(() => {
          if (cancelled) return;
          setFooterValues({});
          setFooterTruncated(false);
        })
        .finally(() => {
          if (!cancelled) setFooterLoading(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [initialLoading, db?.id, activeView?.id, activeView?.type, footersKey, filterKey, rows]);

  // Include current database rows in relationTitles for self-relations.
  const allRelationTitles = useMemo(() => {
    const merged = new Map(relationTitles);
    for (const r of rows) merged.set(r.id, r.title || 'Untitled');
    return merged;
  }, [relationTitles, rows]);

  const listedPeekRow = useMemo(
    () => (peekRowId ? rows.find((r) => r.id === peekRowId) ?? null : null),
    [rows, peekRowId],
  );
  useEffect(() => {
    if (listedPeekRow) setPeekCopy(listedPeekRow);
  }, [listedPeekRow]);
  const peekRow = listedPeekRow ?? (peekCopy?.id === peekRowId ? peekCopy : null);

  /** Change one row where it is shown: in the view and in the open peek. */
  const changeShownRow = useCallback((rowId: string, change: (row: DatabaseRow) => DatabaseRow) => {
    setRows((cur) => cur.map((r) => (r.id === rowId ? change(r) : r)));
    setPeekCopy((cur) => (cur?.id === rowId ? change(cur) : cur));
  }, []);

  /** A view as the server has saved it. `expected`: what its filter and sorts were thought to be; if not, the rows are read again. */
  const takeSaved = useCallback(
    (saved: DatabaseView, expected: ViewConfig) => {
      const known = savedViews.current.find((v) => v.id === saved.id);
      if (!known || saved.updatedAt < known.updatedAt) return; // an answer that a later one has overtaken
      const waiting = pendingViewSave.current?.viewId === saved.id ? pendingViewSave.current.merge : {};
      savedViews.current = savedViews.current.map((v) => (v.id === saved.id ? { ...saved, config: { ...saved.config, ...waiting } } : v));
      setViews(savedViews.current);
      if (!asksTheSame(saved.config, expected)) void fetchRows(saved.id, undefined, true);
    },
    [fetchRows],
  );

  // Locking the database puts what is unsaved aside, and unlocking it brings it back: the rows go with it.
  useEffect(() => {
    if (activeViewId && changedByMeRef.current[activeViewId]) void fetchRows(activeViewId, undefined, true);
  }, [canEditSchema]);

  /** Change the filter or the sorts of the open view for this person alone. */
  const changeForMe = useCallback(
    (change: UnsavedView) => {
      if (!activeView || !canEditSchema) return;
      const viewId = activeView.id;
      setChangedIn(viewId, stillUnsaved(activeView.config, { ...unsavedIn(viewId), ...change }));
      if ('filter' in change) madeRows.clear(); // a new filter is a new question, also for the rows that were made before it
      if (askTimer.current) clearTimeout(askTimer.current);
      askTimer.current = setTimeout(() => void fetchRows(viewId, undefined, true), SETTINGS_PAUSE_MS);
    },
    [activeView, canEditSchema, fetchRows, madeRows, setChangedIn, unsavedIn],
  );

  /** "Reset": back to the filter and the sorts that are saved. */
  function resetForMe() {
    if (!activeView || savingForAll) return;
    if (askTimer.current) clearTimeout(askTimer.current);
    if (unsaved?.filter !== undefined) madeRows.clear();
    setChangedIn(activeView.id, null);
    void fetchRows(activeView.id, undefined, true);
    filterButton.current?.focus(); // the button that was pressed goes away
  }

  /** "Save for everyone": puts the filter and the sorts into the view as it is stored by now. */
  async function saveForEveryone() {
    if (!activeView || !unsaved || savingForAll) return;
    const view = activeView;
    const changed = changedByMeRef.current[view.id];
    setSavingForAll(true);
    try {
      await viewSave.current;
      const saved = await api.updateView(view.id, { merge: unsaved });
      if (changedByMeRef.current[view.id] === changed) setChangedIn(view.id, null); // unless it was changed again meanwhile
      takeSaved(saved, { ...view.config, ...unsaved });
      if (document.activeElement?.closest('.db-unsaved')) filterButton.current?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save view settings.');
    } finally {
      setSavingForAll(false);
    }
  }

  // Debounced PATCH /views/:id: every setting but the filter and the sorts, which are changeForMe's.
  const updateActiveViewConfig = useCallback(
    (updater: (prev: ViewConfig) => ViewConfig, refetchRows = true) => {
      // A locked view still takes display-only changes (column width, zoom) for this visit; nothing is saved.
      if (!activeView || !canEdit || (schemaLocked && refetchRows)) return;
      const viewId = activeView.id;
      const nextConfig: ViewConfig = { ...updater(activeView.config), v: 1 };

      setViews((prev) =>
        prev.map((v) => (v.id === viewId ? { ...v, config: nextConfig } : v)),
      );
      if (schemaLocked) return;

      if (patchViewTimer.current) clearTimeout(patchViewTimer.current);
      const merge = settingsOf(nextConfig);
      pendingViewSave.current = { viewId, merge };
      patchViewTimer.current = setTimeout(() => {
        patchViewTimer.current = null;
        pendingViewSave.current = null;
        viewSave.current = api
          .updateView(viewId, { merge })
          .then((saved) => {
            takeSaved(saved, nextConfig);
            if (refetchRows) void fetchRows(viewId, undefined, true);
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : 'Could not save view settings.');
          });
      }, SETTINGS_PAUSE_MS);
    },
    [activeView, canEdit, schemaLocked, fetchRows, takeSaved],
  );

  /** `away`: the person is still in the field, but the tab or the window is not in front any more, or goes away. */
  async function sendTypedTitle(away: boolean) {
    if (!db || !canEditSchema) return;
    const typed = typedTitle.toSend(db.name, { closing: away });
    if (!typed) {
      // Whoever comes back goes on typing in the field as they left it. A title the server has refused stays there too.
      if (away || (typed === null && typedTitle.waiting)) return;
      typedTitle.drop(); // emptied: a database keeps its name
      setTitleDraft(db.name);
      return;
    }
    try {
      const updated = await api.renameDatabase(db.id, typed, typedTitle.expected);
      if (!updated) return;
      typedTitle.stored(typed);
      setDb(updated);
      if (!typedTitle.waiting) setTitleDraft((field) => fieldAfter(field, updated.name));
      onDatabaseUpdated?.(updated);
    } catch (err) {
      if (typedTitle.failed(typed, err)) {
        setError(err instanceof Error ? err.message : 'Could not rename database.');
      }
    }
  }
  useSaveBeforeLeaving(() => void sendTypedTitle(true));

  async function saveDatabaseDescription() {
    if (!db || !canEditSchema) return;
    const next = descDraft.trim();
    if (next === (db.description ?? '')) {
      setDescDraft(next);
      return;
    }
    try {
      const updated = await api.updateDatabase(db.id, { description: next || null });
      setDb(updated);
      setDescDraft(updated.description ?? '');
      onDatabaseUpdated?.(updated);
    } catch (err) {
      setDescDraft(db.description ?? '');
      setError(err instanceof Error ? err.message : 'Could not save the description.');
    }
  }

  /** `keepalive`: the page may be closing. (Not always: a browser takes only 64 KB of such requests at a time.) */
  async function handleUpdateCell(rowId: string, propId: string, nextValue: unknown, opts?: { keepalive: boolean }) {
    if (!db || !canEdit) return;
    const prop = db.properties.find((p) => p.id === propId);
    if (!prop) return;

    // Optimistic update
    const before = [...rows, peekCopy].find((r) => r?.id === rowId);
    changeShownRow(rowId, (r) => {
      if (prop.type === 'title') {
        const titleStr = typeof nextValue === 'string' ? nextValue : '';
        return { ...r, title: titleStr, values: { ...r.values, [propId]: titleStr } };
      }
      return { ...r, values: { ...r.values, [propId]: nextValue } };
    });

    const viewId = activeViewIdRef.current;
    if (viewId) orderAsks.saving();
    try {
      const patch =
        prop.type === 'title'
          ? { title: typeof nextValue === 'string' ? nextValue : '' }
          : { values: { [propId]: nextValue } };
      const updated = await api.updateRow(rowId, patch, opts);
      changeShownRow(rowId, () => updated);
      if (viewId) {
        const sameView = viewId === activeViewIdRef.current;
        const savedView = sameView ? savedViews.current.find((v) => v.id === viewId) : null;
        const config = savedView ? { ...savedView.config, ...unsavedIn(viewId) } : { v: 1 as const };
        orderAsks.saved(sameView && cellChangesOrder(config, propId, propertiesRef.current));
      }
    } catch (err) {
      if (viewId) orderAsks.failed();
      // This cell alone, and only while it shows what was refused: others may have been saved or loaded since.
      changeShownRow(rowId, (r) => {
        if (!before || r.values[propId] !== nextValue) return r;
        return {
          ...r,
          title: prop.type === 'title' ? before.title : r.title,
          values: { ...r.values, [propId]: before.values[propId] },
        };
      });
      setError(err instanceof Error ? err.message : 'Could not save cell.');
    }
  }

  async function handleUpdateRowMeta(
    rowId: string,
    patch: PageHeaderPatch,
    tell: (error: unknown) => boolean = () => true,
  ): Promise<boolean> {
    if (!canEdit) return false;
    const isTitle = 'title' in patch;
    const viewId = isTitle ? activeViewIdRef.current : null;
    if (viewId) orderAsks.saving();
    try {
      const updated = isTitle ? await api.renameRow(rowId, patch.title, patch.expectedTitles) : await api.updateRow(rowId, patch);
      if (!updated) {
        if (viewId) orderAsks.failed();
        return false;
      }
      changeShownRow(rowId, () => updated);
      if (viewId) {
        const sameView = viewId === activeViewIdRef.current;
        const savedView = sameView ? savedViews.current.find((v) => v.id === viewId) : null;
        const titlePropId = propertiesRef.current.find((p) => p.type === 'title')?.id;
        const config = savedView ? { ...savedView.config, ...unsavedIn(viewId) } : { v: 1 as const };
        orderAsks.saved(sameView && titlePropId !== undefined && cellChangesOrder(config, titlePropId, propertiesRef.current));
      }
      return true;
    } catch (err) {
      if (viewId) orderAsks.failed();
      if (tell(err)) setError(err instanceof Error ? err.message : 'Could not update row.');
      return false;
    }
  }

  /** The row was made in this view, which goes on showing it; not when another view has been opened meanwhile. */
  function keepInView(rowId: string) {
    if (activeViewId === activeViewIdRef.current) madeRows.add(rowId, appliedSearchRef.current);
  }

  async function handleCreateRow(
    initialValues: Record<string, unknown> = {},
    openPeek = false,
  ) {
    if (!db || !canEdit) return;
    try {
      const created = await api.createRow(
        db.id,
        { title: '', values: initialValues, viewId: activeViewId ?? undefined, unsaved: unsaved ?? undefined },
        crypto.randomUUID(),
      );
      lateRowIds.current.add(created.id);
      keepInView(created.id);
      setRows((cur) => [...cur, created]);
      if (openPeek) setPeekRowId(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create row.');
    }
  }

  async function handleDeleteRow(rowId: string) {
    if (!canEdit) return;
    try {
      await api.deleteRow(rowId);
      setRows((cur) => cur.filter((r) => r.id !== rowId));
      if (peekRowId === rowId) {
        setPeekRowId(null);
        setPeekModeOverride(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete row.');
    }
  }

  async function handleDuplicateRow(rowId: string): Promise<DatabaseRow | null> {
    if (!canEdit) return null;
    try {
      const duplicated = await api.duplicateRow(rowId);
      if (lateRowIds.current.has(rowId)) lateRowIds.current.add(duplicated.id);
      keepInView(duplicated.id);
      setRows((cur) => {
        const idx = cur.findIndex((r) => r.id === rowId);
        if (idx === -1) return [...cur, duplicated];
        const next = [...cur];
        next.splice(idx + 1, 0, duplicated);
        return next;
      });
      return duplicated;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not duplicate row.');
      return null;
    }
  }

  async function handleBulkUpdateRows(
    pageIds: string[],
    values: Record<string, unknown>,
  ): Promise<void> {
    if (!db || !canEdit) return;
    await api.bulkUpdateRows(db.id, { pageIds, values });
    await fetchRows(activeViewId);
  }

  function openRowPeek(row: DatabaseRow, mode?: 'side' | 'centre') {
    setPeekModeOverride(mode ?? null);
    setPeekRowId(row.id);
  }

  /** A row was dropped in a sorted view: what "Remove sort" would do, while the person is asked. */
  const [sortQuestion, setSortQuestion] = useState<{ viewId: string; input: Parameters<typeof api.removeSort>[1] } | null>(null);

  async function removeSortForRow({ viewId, input }: NonNullable<typeof sortQuestion>) {
    try {
      await viewSave.current; // or the answer about settings that are still on their way would bring the sort back
      const saved = await api.removeSort(viewId, input);
      // Whoever has changed the filter or the sorts for themselves goes on without a sort, also for themselves.
      if (input.unsaved) setChangedIn(viewId, stillUnsaved(saved.config, { ...unsavedIn(viewId), sorts: [] }));
      setViews((prev) => prev.map((v) => (v.id === saved.id ? saved : v)));
    } catch (err) {
      setError(
        !(err instanceof ApiError) ? 'No connection to Jotbury: the sort may still be there. Try again when you are online.'
          : err.status === 403 ? 'The sort could not be removed: this view has rows you cannot change.'
            : err.message,
      );
      const now = await api.listViews(databaseId).catch(() => null); // somebody else may have changed the view
      if (!now) return setSortQuestion(null); // the rows on the screen have not moved, and cannot be loaded either
      setViews(now);
    }
    await fetchRows(viewId, undefined, true, rows.length);
    setSortQuestion(null);
  }

  async function handleReorderRows(rowId: string, spot: DropSpot) {
    if (!db || !canEdit) return;
    if (activeView && activeConfig.sorts?.length) {
      setSortQuestion({ viewId: activeView.id, input: { pageId: rowId, ...spot, sorts: activeConfig.sorts, unsaved: unsaved ?? undefined } });
      return;
    }
    if (lateRowIds.current.has(spot.beforeId ?? spot.afterId)) lateRowIds.current.add(rowId);
    else lateRowIds.current.delete(rowId);
    setRows((cur) => moveItem(cur, rowId, spot));
    try {
      await api.reorderRows(db.id, { pageId: rowId, ...spot });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reorder rows.');
      void fetchRows(activeViewId);
    }
  }

  async function handleCreateProperty(input: {
    name: string;
    type: PropertyType;
    config?: Record<string, unknown>;
    createBack?: boolean;
  }) {
    if (!db || !canEdit) return;
    const created = await api.createProperty(db.id, input);
    const nextProp: DatabaseProperty = {
      id: created.id,
      databaseId: created.databaseId,
      workspaceId: created.workspaceId,
      name: created.name,
      type: created.type,
      config: created.config,
      position: created.position,
      createdAt: created.createdAt,
    };
    setDb((cur) => (cur ? { ...cur, properties: [...cur.properties, nextProp] } : cur));
    // Also add to visibleProperties if the view has an explicit visibility list.
    if (activeView?.config.visibleProperties) {
      updateActiveViewConfig(
        (prev) => ({
          ...prev,
          visibleProperties: [...(prev.visibleProperties ?? []), nextProp.id],
        }),
        false,
      );
    }
    void fetchRows(activeViewId);
  }

  async function handleUpdateProperty(
    propId: string,
    patch: { name?: string; type?: PropertyType; config?: Record<string, unknown> },
  ) {
    if (!db || !canEditSchema) return;
    const updated = await api.updateProperty(db.id, propId, patch);
    setDb((cur) =>
      cur
        ? {
            ...cur,
            properties: cur.properties.map((p) => (p.id === propId ? updated : p)),
          }
        : cur,
    );
    void fetchRows(activeViewId);
  }

  async function handleDeleteProperty(propId: string) {
    if (!db || !canEditSchema) return;
    try {
      await api.deleteProperty(db.id, propId);
      setDb((cur) =>
        cur ? { ...cur, properties: cur.properties.filter((p) => p.id !== propId) } : cur,
      );
      void fetchRows(activeViewId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete property.');
    }
  }

  async function handleCreateView(e: React.FormEvent) {
    e.preventDefault();
    if (!db || !canEditSchema) return;
    const name = newViewName.trim() || VIEW_TYPE_LABELS[newViewType];
    const config: ViewConfig = { v: 1 };

    if (newViewType === 'board') {
      const groupProp = db.properties.find((p) => GROUPABLE_PROPERTY_TYPES.has(p.type));
      if (!groupProp) {
        setError('Add a status, select, person, or checkbox property before creating a Board view.');
        return;
      }
      config.groupBy = { propertyId: groupProp.id };
    } else if (newViewType === 'timeline') {
      const dateProp = db.properties.find((p) => isDateCapableProperty(p));
      if (!dateProp) {
        setError('Add a Date property (or a formula returning a date) before creating a Timeline view.');
        return;
      }
      config.timeline = { startPropertyId: dateProp.id, zoom: 'month' };
    } else if (newViewType === 'calendar') {
      const dateProp = db.properties.find((p) => isDateCapableProperty(p));
      if (!dateProp) {
        setError('Add a Date property (or a formula returning a date) before creating a Calendar view.');
        return;
      }
      config.calendar = { datePropertyId: dateProp.id, showWeekends: true };
    }

    try {
      const created = await api.createView(db.id, { name, type: newViewType, config });
      setViews((prev) => [...prev, created]);
      setActiveViewId(created.id);
      setNewViewName('');
      setActivePopover(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create view.');
    }
  }

  async function handleRenameView(viewId: string, name: string, typed: TypedTitle): Promise<boolean> {
    try {
      const updated = await api.renameView(viewId, name, typed.expected);
      if (!updated) return false; // on its way already: whoever sent it hears how that went
      setViews((prev) => prev.map((v) => (v.id === viewId ? updated : v)));
      return true;
    } catch (err) {
      if (typed.failed(name, err)) setError(err instanceof Error ? err.message : 'Could not rename view.');
      return false;
    }
  }

  async function handleDeleteView(viewId: string) {
    if (!canEditSchema || views.length <= 1) return;
    setTabMenuViewId(null);
    try {
      await api.deleteView(viewId);
      const remaining = views.filter((v) => v.id !== viewId);
      setViews(remaining);
      if (activeViewId === viewId) {
        setActiveViewId(remaining[0]?.id ?? null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete view.');
    }
  }

  async function handleDropViewTab(targetViewId: string) {
    if (!db || !canEditSchema || !dragViewId || dragViewId === targetViewId) {
      setDragViewId(null);
      return;
    }
    const spot = dropSpot(views.map((v) => v.id), dragViewId, targetViewId);
    if (!spot) return;
    setViews(moveItem(views, dragViewId, spot));
    setDragViewId(null);
    try {
      const res = await api.reorderViews(db.id, { viewId: dragViewId, ...spot });
      setViews(res.views);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reorder views.');
    }
  }

  if (initialLoading) {
    return variant === 'inline' ? (
      <div className="db-inline-view">
        <div className="db-skeleton-line" />
      </div>
    ) : (
      <div className="db-root db-loading-state">
        <div className="db-skeleton-title" />
        <div className="db-skeleton-bar" />
        <div className="db-skeleton-line" />
        <div className="db-skeleton-line" />
        <div className="db-skeleton-line" />
      </div>
    );
  }

  if (!db) {
    return variant === 'inline' ? (
      <div className="db-inline-view">
        <p className="db-inline-error" role="alert">
          {error || 'Database unavailable.'}
        </p>
      </div>
    ) : (
      <div className="db-root db-empty-state">
        <p className="db-empty-title">{error || 'Database not found.'}</p>
      </div>
    );
  }

  const filterRuleCount = countFilterRules(activeConfig.filter);
  const filterActive = filterRuleCount > 0;
  const sorts = activeConfig.sorts ?? [];
  const sortCount = sorts.length;
  const groupActive = Boolean(activeConfig.groupBy);
  // The row stays while a filter editor opened from it is up, so removing the last rule does not close the editor.
  const showChipRow =
    filterActive || sortCount > 0 || groupActive || unsaved !== null || (activePopover === 'filter' && popoverSource === 'chip');

  const firstSortPropName =
    sortCount === 1
      ? db.properties.find((p) => p.id === sorts[0]?.propertyId)?.name ?? 'property'
      : '';
  const groupPropName = activeConfig.groupBy
    ? db.properties.find((p) => p.id === activeConfig.groupBy?.propertyId)?.name ?? 'property'
    : '';

  function togglePopover(name: 'filter' | 'sort' | 'group', source: PopoverSource) {
    if (activePopover === name && popoverSource === source) {
      setActivePopover(null);
      return;
    }
    setPopoverSource(source);
    setActivePopover(name);
  }

  const filterPopoverNode =
    activePopover === 'filter' ? (
      <FilterPopover
        properties={db.properties}
        members={members}
        filter={activeConfig.filter}
        canEdit={canEditSchema}
        onChange={(next: ViewFilterNode | null) => changeForMe({ filter: next })}
        onClose={() => setActivePopover(null)}
      />
    ) : null;

  const sortPopoverNode =
    activePopover === 'sort' ? (
      <SortPopover
        properties={db.properties}
        sorts={sorts}
        canEdit={canEditSchema}
        onChange={(next: SortItem[]) => changeForMe({ sorts: next })}
        onClose={() => setActivePopover(null)}
      />
    ) : null;

  const groupPopoverNode =
    activePopover === 'group' ? (
      <GroupPopover
        properties={db.properties}
        groupBy={activeConfig.groupBy}
        requireGroup={activeView?.type === 'board'}
        canEdit={canEditSchema}
        onChange={(next: ViewGroupBy | null) =>
          updateActiveViewConfig((prev) => ({ ...prev, groupBy: next }))
        }
        onClose={() => setActivePopover(null)}
      />
    ) : null;

  const bodyContent = (
    <>
      {variant === 'full' ? (
        <header className="db-header">
          <div className="db-title-row">
            <span className="db-title-icon" aria-hidden="true">
              <DatabaseIcon size={22} />
            </span>
            {canEditSchema ? (
              <input
                type="text"
                className="db-title-input"
                value={titleDraft}
                aria-label="Database title"
                placeholder="Untitled database"
                onChange={(e) => {
                  typedTitle.type(e.target.value, db.name);
                  setTitleDraft(e.target.value);
                }}
                // When another tab or window comes to the front, the field keeps its place in this one.
                onBlur={(e) => void sendTypedTitle(document.activeElement === e.currentTarget)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    typedTitle.retry();
                    e.currentTarget.blur();
                  } else if (e.key === 'Escape') {
                    typedTitle.drop();
                    e.currentTarget.blur();
                  }
                }}
              />
            ) : (
              <h1 className="db-title-heading">{db.name}</h1>
            )}
          </div>
          {canEditSchema ? (
            <textarea
              className={`db-description db-description-input${descDraft ? '' : ' is-empty'}`}
              rows={1}
              maxLength={2000}
              value={descDraft}
              aria-label="Database description"
              placeholder="Add a description"
              onChange={(e) => setDescDraft(e.target.value)}
              onBlur={() => void saveDatabaseDescription()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  // The reset lands after the blur handler has read the draft, so blur once it has rendered.
                  const field = e.currentTarget;
                  setDescDraft(db.description ?? '');
                  requestAnimationFrame(() => field.blur());
                }
              }}
            />
          ) : (
            db.description && <p className="db-description">{db.description}</p>
          )}
        </header>
      ) : (
        <>
        <div className="db-inline-view-head">
          <div className="db-inline-view-title">
            <DatabaseIcon size={14} />
            <span>{db.name}</span>
          </div>
          {onOpenPage && (
            <button
              type="button"
              className="db-link-btn"
              onClick={() => onOpenPage(db.pageId)}
            >
              Open
            </button>
          )}
        </div>
        {db.description && <p className="db-description db-description-inline">{db.description}</p>}
        </>
      )}

      {error && (
        <div className="db-banner-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="db-link-btn"
            onClick={() => setError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* View tabs & toolbar */}
      <div className="db-bar">
        <div className="db-tabs" role="tablist" aria-label="Database views">
          {views.map((v) => {
            const isActive = v.id === activeViewId;
            const isRenaming = renamingViewId === v.id;
            return (
              <div
                key={v.id}
                className={`db-tab-wrap ${isActive ? 'active' : ''}`}
                draggable={canEditSchema && !isRenaming}
                onDragStart={() => setDragViewId(v.id)}
                onDragOver={(e) => {
                  if (canEditSchema && dragViewId && dragViewId !== v.id) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  void handleDropViewTab(v.id);
                }}
                onDragEnd={() => setDragViewId(null)}
              >
                {isRenaming ? (
                  <ViewNameField
                    view={v}
                    onRename={handleRenameView}
                    onClose={(id) => setRenamingViewId((cur) => (cur === id ? null : cur))}
                  />
                ) : (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`db-tab ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      if (v.id !== activeViewId) flushPendingViewSave();
                      setActiveViewId(v.id);
                      setTabMenuViewId(null);
                    }}
                    onDoubleClick={() => {
                      if (!canEditSchema) return;
                      setRenamingViewId(v.id);
                    }}
                  >
                    <ViewTypeIcon type={v.type} size={13} />
                    <span>{v.name}</span>
                  </button>
                )}

                {canEditSchema && isActive && !isRenaming && (
                  <div className="db-tab-menu-anchor">
                    <button
                      type="button"
                      className="db-tab-more"
                      aria-label={`${v.name} view options`}
                      aria-haspopup="menu"
                      aria-expanded={tabMenuViewId === v.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        setTabMenuViewId(tabMenuViewId === v.id ? null : v.id);
                      }}
                    >
                      <MoreIcon size={12} />
                    </button>
                    {tabMenuViewId === v.id && (
                      <Popover onDismiss={() => setTabMenuViewId(null)} placement="bottom-start" className="db-popover db-tab-menu" role="menu">
                        <button
                          type="button"
                          role="menuitem"
                          className="db-menu-item"
                          onClick={() => {
                            setTabMenuViewId(null);
                            setRenamingViewId(v.id);
                          }}
                        >
                          Rename view
                        </button>
                        <div className="db-col-menu-section" role="group" aria-label="Open pages in">
                          <span className="db-col-menu-label">Open pages in</span>
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={(v.config.peekMode ?? 'side') === 'side'}
                            className={`db-menu-item ${(v.config.peekMode ?? 'side') === 'side' ? 'is-active' : ''}`}
                            onClick={() => {
                              setTabMenuViewId(null);
                              updateActiveViewConfig(
                                (prev) => ({ ...prev, peekMode: 'side' }),
                                false,
                              );
                            }}
                          >
                            <span>Side peek</span>
                            {(v.config.peekMode ?? 'side') === 'side' && <CheckIcon size={12} />}
                          </button>
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={v.config.peekMode === 'centre'}
                            className={`db-menu-item ${v.config.peekMode === 'centre' ? 'is-active' : ''}`}
                            onClick={() => {
                              setTabMenuViewId(null);
                              updateActiveViewConfig(
                                (prev) => ({ ...prev, peekMode: 'centre' }),
                                false,
                              );
                            }}
                          >
                            <span>Centre peek</span>
                            {v.config.peekMode === 'centre' && <CheckIcon size={12} />}
                          </button>
                        </div>
                        {v.type === 'table' && (
                          <div className="db-col-menu-section" role="group" aria-label="Table layout">
                            <span className="db-col-menu-label">Table layout</span>
                            <button
                              type="button"
                              role="menuitemcheckbox"
                              aria-checked={v.config.wrapCells === true}
                              className="db-menu-item db-row-menu-item"
                              onClick={() => {
                                setTabMenuViewId(null);
                                updateActiveViewConfig(
                                  (prev) => ({ ...prev, wrapCells: !(prev.wrapCells === true) }),
                                  false,
                                );
                              }}
                            >
                              <span>Wrap cell text</span>
                              <span className="db-menu-shortcut">
                                {v.config.wrapCells === true ? 'On' : 'Off'}
                              </span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="db-menu-item db-row-menu-item"
                              onClick={() => {
                                setTabMenuViewId(null);
                                const cur = v.config.frozenColumns ?? 0;
                                updateActiveViewConfig(
                                  (prev) => ({ ...prev, frozenColumns: cur > 0 ? 0 : 1 }),
                                  false,
                                );
                              }}
                            >
                              <span>
                                {(v.config.frozenColumns ?? 0) > 0
                                  ? 'Unfreeze columns'
                                  : 'Freeze first column'}
                              </span>
                              {(v.config.frozenColumns ?? 0) > 0 && (
                                <span className="db-menu-shortcut">{v.config.frozenColumns}</span>
                              )}
                            </button>
                          </div>
                        )}
                        <button
                          type="button"
                          role="menuitem"
                          className="db-menu-item db-menu-danger"
                          disabled={views.length <= 1}
                          onClick={() => void handleDeleteView(v.id)}
                        >
                          <TrashIcon size={13} />
                          <span>Delete view</span>
                        </button>
                      </Popover>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {canEditSchema && (
            <div className="db-popover-anchor">
              <button
                type="button"
                className="db-tab-add"
                aria-label="Add view"
                title="Add view"
                onClick={() =>
                  setActivePopover(activePopover === 'add-view' ? null : 'add-view')
                }
              >
                <PlusIcon size={14} />
              </button>
              {activePopover === 'add-view' && (
                <Popover
                  as="form"
                  onDismiss={() => setActivePopover(null)}
                  placement="bottom-start"
                  className="db-popover db-add-view-popover"
                  onSubmit={(e) => void handleCreateView(e)}
                >
                  <div className="db-popover-head">
                    <span className="db-popover-title">New view</span>
                  </div>
                  <div className="db-view-type-grid">
                    {CREATABLE_VIEW_TYPES.map((vt) => (
                      <button
                        key={vt}
                        type="button"
                        className={`db-view-type-card ${newViewType === vt ? 'active' : ''}`}
                        onClick={() => setNewViewType(vt)}
                      >
                        <ViewTypeIcon type={vt} size={15} />
                        <span>{VIEW_TYPE_LABELS[vt]}</span>
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    className="db-input-sm"
                    placeholder={VIEW_TYPE_LABELS[newViewType]}
                    value={newViewName}
                    onChange={(e) => setNewViewName(e.target.value)}
                  />
                  <div className="db-popover-footer">
                    <button
                      type="button"
                      className="db-btn-sm"
                      onClick={() => setActivePopover(null)}
                    >
                      Cancel
                    </button>
                    <button type="submit" className="db-btn-sm db-btn-primary">
                      Create view
                    </button>
                  </div>
                </Popover>
              )}
            </div>
          )}
        </div>

        {/* Toolbar actions */}
        <div className="db-toolbar">
          <div className="db-popover-anchor">
            <button
              ref={filterButton}
              type="button"
              className={`db-tool-btn ${filterActive ? 'active' : ''}`}
              aria-label="Filter"
              title="Filter"
              aria-expanded={activePopover === 'filter' && popoverSource === 'toolbar'}
              onClick={() => togglePopover('filter', 'toolbar')}
            >
              <FilterIcon size={14} />
            </button>
            {popoverSource === 'toolbar' && filterPopoverNode}
          </div>

          <div className="db-popover-anchor">
            <button
              type="button"
              className={`db-tool-btn ${sortCount > 0 ? 'active' : ''}`}
              aria-label={sortCount > 0 ? `Sort (${sortCount})` : 'Sort'}
              title={sortCount > 0 ? `Sort (${sortCount})` : 'Sort'}
              aria-expanded={activePopover === 'sort' && popoverSource === 'toolbar'}
              onClick={() => togglePopover('sort', 'toolbar')}
            >
              <SortIcon size={14} />
            </button>
            {popoverSource === 'toolbar' && sortPopoverNode}
          </div>

          <div className="db-popover-anchor">
            <button
              type="button"
              className={`db-tool-btn ${groupActive ? 'active' : ''}`}
              aria-label="Group"
              title="Group"
              aria-expanded={activePopover === 'group' && popoverSource === 'toolbar'}
              onClick={() => togglePopover('group', 'toolbar')}
            >
              <GroupIcon size={14} />
            </button>
            {popoverSource === 'toolbar' && groupPopoverNode}
          </div>

          <div className="db-popover-anchor">
            <button
              type="button"
              className={`db-tool-btn ${colorRules.length > 0 ? 'active' : ''}`}
              aria-label="Conditional color"
              title="Conditional color"
              aria-expanded={activePopover === 'colors'}
              onClick={() =>
                setActivePopover(activePopover === 'colors' ? null : 'colors')
              }
            >
              <ColorIcon size={14} />
            </button>
            {activePopover === 'colors' && (
              <ColorRulesPopover
                properties={db.properties}
                members={members}
                rules={colorRules}
                isTable={activeView?.type === 'table'}
                canEdit={canEditSchema}
                onChange={(next: ColorRule[]) =>
                  updateActiveViewConfig((prev) => ({ ...prev, colorRules: next }), false)
                }
                onClose={() => setActivePopover(null)}
              />
            )}
          </div>

          <div className="db-popover-anchor">
            <button
              type="button"
              className="db-tool-btn"
              aria-label="Properties"
              title="Properties"
              aria-expanded={activePopover === 'properties'}
              onClick={() =>
                setActivePopover(activePopover === 'properties' ? null : 'properties')
              }
            >
              <EyeIcon size={14} />
            </button>
            {activePopover === 'properties' && (
              <PropertiesPopover
                properties={db.properties}
                viewConfig={activeConfig}
                isBoard={activeView?.type === 'board'}
                canEdit={canEdit}
                onChangeVisible={(ids) => {
                  if (activeView?.type === 'board') {
                    updateActiveViewConfig(
                      (prev) => ({
                        ...prev,
                        board: { ...(prev.board ?? {}), cardProperties: ids },
                      }),
                      false,
                    );
                  } else {
                    updateActiveViewConfig(
                      (prev) => ({ ...prev, visibleProperties: ids }),
                      false,
                    );
                  }
                }}
                onClose={() => setActivePopover(null)}
              />
            )}
          </div>

          <div className="db-search-wrap">
            <SearchIcon size={13} className="db-search-icon" />
            <input
              type="search"
              className="db-search-input"
              placeholder="Search…"
              aria-label="Search within database"
              title="Search"
              value={searchQuery}
              maxLength={MAX_ROW_SEARCH_LENGTH}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <div className="db-popover-anchor">
            <button
              type="button"
              className="db-tool-btn"
              aria-label="More database actions"
              title="More database actions"
              aria-haspopup="menu"
              aria-expanded={activePopover === 'more'}
              onClick={() => setActivePopover(activePopover === 'more' ? null : 'more')}
            >
              <MoreIcon size={13} />
            </button>
            {activePopover === 'more' && (
              <Popover onDismiss={() => setActivePopover(null)} placement="bottom-end" className="db-popover db-new-menu" role="menu" aria-label="Database actions">
                <button
                  type="button"
                  role="menuitem"
                  className="db-menu-item"
                  onClick={() => {
                    setActivePopover(null);
                    setCsvImportOpen(true);
                  }}
                  disabled={!canEdit}
                >
                  Import CSV
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="db-menu-item"
                  onClick={() => {
                    setActivePopover(null);
                    void exportCsv();
                  }}
                  disabled={exporting}
                >
                  {exporting ? 'Exporting…' : 'Export CSV'}
                </button>
              </Popover>
            )}
          </div>

          {canEdit && (
            <div className="db-split-btn-wrap db-popover-anchor">
              <button
                type="button"
                className="db-split-main"
                onClick={() => {
                  setActivePopover(null);
                  void handleCreateRow({}, true);
                }}
              >
                New
              </button>
              <button
                type="button"
                className="db-split-caret"
                aria-label="More new row options"
                aria-haspopup="menu"
                aria-expanded={activePopover === 'new-menu'}
                onClick={() =>
                  setActivePopover(activePopover === 'new-menu' ? null : 'new-menu')
                }
              >
                <ChevronDownIcon size={12} />
              </button>
              {activePopover === 'new-menu' && (
                <Popover onDismiss={() => setActivePopover(null)} placement="bottom-end" className="db-popover db-new-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    className="db-menu-item"
                    onClick={() => {
                      setActivePopover(null);
                      void handleCreateRow({}, true);
                    }}
                  >
                    New row and open
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="db-menu-item"
                    onClick={() => {
                      setActivePopover(null);
                      void handleCreateRow({}, false);
                    }}
                  >
                    New empty row
                  </button>
                </Popover>
              )}
            </div>
          )}
        </div>

        {showChipRow && (
          <div className="db-chips">
            {filterActive && (
              <div className="db-popover-anchor">
                <button
                  type="button"
                  className="db-chip"
                  aria-haspopup="dialog"
                  aria-expanded={activePopover === 'filter' && popoverSource === 'chip'}
                  onClick={() => togglePopover('filter', 'chip')}
                >
                  <span>{filterRuleCount === 1 ? '1 rule' : `${filterRuleCount} rules`}</span>
                  <ChevronDownIcon size={11} />
                </button>
                {popoverSource === 'chip' && filterPopoverNode}
              </div>
            )}

            {sortCount > 0 && (
              <div className="db-popover-anchor">
                <button
                  type="button"
                  className="db-chip"
                  aria-haspopup="dialog"
                  aria-expanded={activePopover === 'sort' && popoverSource === 'chip'}
                  onClick={() => togglePopover('sort', 'chip')}
                >
                  <span>
                    {sortCount === 1 ? `Sorted by ${firstSortPropName}` : `${sortCount} sorts`}
                  </span>
                  <ChevronDownIcon size={11} />
                </button>
                {popoverSource === 'chip' && sortPopoverNode}
              </div>
            )}

            {groupActive && (
              <div className="db-popover-anchor">
                <button
                  type="button"
                  className="db-chip"
                  aria-haspopup="dialog"
                  aria-expanded={activePopover === 'group' && popoverSource === 'chip'}
                  onClick={() => togglePopover('group', 'chip')}
                >
                  <span>Grouped by {groupPropName}</span>
                  <ChevronDownIcon size={11} />
                </button>
                {popoverSource === 'chip' && groupPopoverNode}
              </div>
            )}

            {canEditSchema && (
              <div className="db-popover-anchor">
                <button
                  type="button"
                  className="db-chip db-chip-add"
                  aria-label="Add a filter"
                  aria-haspopup="dialog"
                  aria-expanded={
                    activePopover === 'filter' && popoverSource === 'chip' && !filterActive
                  }
                  onClick={() => togglePopover('filter', 'chip')}
                >
                  <PlusIcon size={11} />
                  <span>Filter</span>
                </button>
                {!filterActive && popoverSource === 'chip' && filterPopoverNode}
              </div>
            )}

            {unsaved && (
              <div className="db-unsaved" role="group" aria-label="Unsaved filter and sorting">
                <button type="button" className="db-btn-sm" onClick={resetForMe}>
                  Reset
                </button>
                <button type="button" className="db-btn-sm db-btn-primary" onClick={() => void saveForEveryone()}>
                  {savingForAll ? 'Saving…' : 'Save for everyone'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* View body */}
      <div className={`db-view-body ${rowsLoading ? 'is-syncing' : ''}`}>
        {rowsLoading && rows.length === 0 && shownRowsOf !== (activeViewId ?? databaseId) ? (
          <div className="db-empty-state" role="status" aria-live="polite">
            <p className="db-empty-title">Loading rows…</p>
          </div>
        ) : activeView?.type === 'board' ? (
          <BoardView
            properties={db.properties}
            rows={rows}
            countedRows={countedRows}
            groups={groups}
            viewConfig={activeConfig}
            canEdit={canEdit}
            members={members}
            relationRowTitles={allRelationTitles}
            colorsOf={colorsOf}
            onUpdateCell={handleUpdateCell}
            onCreateRowWithValues={(vals) => handleCreateRow(vals, true)}
            onOpenRow={(row) => setPeekRowId(row.id)}
          />
        ) : activeView?.type === 'timeline' ? (
          <TimelineView
            properties={db.properties}
            rows={rows}
            countedRows={countedRows}
            undatedTotal={undatedTotal?.count ?? 0}
            onPeriodChange={showPeriod}
            viewConfig={activeConfig}
            canEdit={canEdit}
            colorsOf={colorsOf}
            onUpdateCell={handleUpdateCell}
            onOpenRow={(row) => setPeekRowId(row.id)}
            onChangeZoom={(zoom: TimelineZoom) =>
              updateActiveViewConfig(
                (prev) =>
                  prev.timeline
                    ? { ...prev, timeline: { ...prev.timeline, zoom } }
                    : prev,
                false,
              )
            }
          />
        ) : activeView?.type === 'calendar' ? (
          <CalendarView
            properties={db.properties}
            rows={rows}
            onPeriodChange={showPeriod}
            viewConfig={activeConfig}
            canEdit={canEdit}
            colorsOf={colorsOf}
            onUpdateCell={handleUpdateCell}
            onCreateRowWithValues={(vals) => handleCreateRow(vals, true)}
            onOpenRow={(row) => setPeekRowId(row.id)}
          />
        ) : (
          <TableView
            databaseId={db.id}
            properties={db.properties}
            rows={rows}
            countedRows={countedRows}
            groups={groups}
            viewConfig={activeConfig}
            canEdit={canEdit}
            locked={schemaLocked}
            members={members}
            workspaceDatabases={workspaceDbs}
            relationRowTitles={allRelationTitles}
            colorsOf={colorsOf}
            onLinkTitles={rememberLinkTitles}
            onEditing={handleTableEditing}
            onUpdateCell={handleUpdateCell}
            onCreateRow={(vals) => handleCreateRow(vals ?? {}, false)}
            onDeleteRow={handleDeleteRow}
            onDuplicateRow={handleDuplicateRow}
            onBulkUpdateRows={handleBulkUpdateRows}
            onReorderRows={handleReorderRows}
            onOpenRow={(row) => openRowPeek(row)}
            onOpenRowInCentre={(row) => openRowPeek(row, 'centre')}
            onCreateProperty={handleCreateProperty}
            onUpdateProperty={handleUpdateProperty}
            onDeleteProperty={handleDeleteProperty}
            onHideProperty={(propId) => {
              const cur =
                activeConfig.visibleProperties && activeConfig.visibleProperties.length > 0
                  ? activeConfig.visibleProperties
                  : db.properties.map((p) => p.id);
              updateActiveViewConfig(
                (prev) => ({
                  ...prev,
                  visibleProperties: cur.filter((id) => id !== propId),
                }),
                false,
              );
            }}
            onSortProperty={(propId, direction) => changeForMe({ sorts: [{ propertyId: propId, direction }] })}
            onResizeColumn={(propId, width) =>
              updateActiveViewConfig(
                (prev) => ({
                  ...prev,
                  propertyWidths: { ...(prev.propertyWidths ?? {}), [propId]: width },
                }),
                false,
              )
            }
            onReorderColumns={(nextOrder) =>
              updateActiveViewConfig(
                (prev) => ({ ...prev, propertyOrder: nextOrder }),
                false,
              )
            }
            onChangeFrozenColumns={(count) =>
              updateActiveViewConfig(
                (prev) => ({ ...prev, frozenColumns: Math.max(0, Math.min(5, count)) }),
                false,
              )
            }
            onToggleWrapCells={(wrap) =>
              updateActiveViewConfig(
                (prev) => ({ ...prev, wrapCells: wrap }),
                false,
              )
            }
            footerValues={footerValues}
            footerTruncated={footerTruncated}
            footerLoading={footerLoading}
            onChangeFooter={
              schemaLocked
                ? undefined
                : (propId, kind) =>
                    updateActiveViewConfig((prev) => {
                      const nextFooters = { ...(prev.footers ?? {}) };
                      if (kind === null) {
                        delete nextFooters[propId];
                      } else {
                        nextFooters[propId] = kind;
                      }
                      return { ...prev, footers: nextFooters };
                    }, false)
            }
          />
        )}

        {nextCursor && (
          <div className="db-load-more">
            <button
              type="button"
              className="db-btn-sm"
              disabled={rowsLoading}
              onClick={() => void fetchRows(activeViewId, nextCursor)}
            >
              {rowsLoading ? 'Loading…' : 'Load more'}
            </button>
          </div>
        )}
      </div>

      {csvImportOpen && db && (
        <CsvImportDialog
          databaseId={databaseId}
          properties={db.properties}
          locked={schemaLocked}
          onImported={() => void fetchRows(activeViewId)}
          onClose={() => setCsvImportOpen(false)}
        />
      )}

      {sortQuestion && <RemoveSortDialog onlyForMe={Boolean(sortQuestion.input.unsaved)} onRemove={() => removeSortForRow(sortQuestion)} onClose={() => setSortQuestion(null)} />}

      {exportError && (
        <div className="db-inline-error" role="alert">
          {exportError}
        </div>
      )}

      {/* Row peek side/centre panel / full page */}
      {peekRow && (
        <RowPeek
          workspaceId={resolvedWorkspaceId}
          row={peekRow}
          properties={db.properties}
          allPages={allPages}
          canEdit={canEdit}
          locked={schemaLocked}
          members={members}
          relationRowTitles={allRelationTitles}
          peekMode={peekModeOverride ?? activeConfig.peekMode ?? 'side'}
          databaseId={db.id}
          workspaceDatabases={workspaceDbs}
          onCreateProperty={handleCreateProperty}
          onLinkTitles={rememberLinkTitles}
          onUpdateCell={handleUpdateCell}
          onUpdateTitle={handleUpdateRowMeta}
          onUpdateProperty={handleUpdateProperty}
          onDeleteRow={handleDeleteRow}
          onRefreshParent={() => void fetchRows(activeViewId)}
          onOpenPage={onOpenPage}
          onNavigateRow={(dir) => {
            const idx = rows.findIndex((r) => r.id === peekRow.id);
            if (idx === -1) return;
            const target = rows[dir === 'prev' ? idx - 1 : idx + 1];
            if (target) setPeekRowId(target.id);
          }}
          onClose={() => {
            setPeekRowId(null);
            setPeekModeOverride(null);
          }}
        />
      )}
    </>
  );

  return variant === 'inline' ? (
    <section className="db-inline-view db-inline-db-surface" aria-label={db.name}>
      {bodyContent}
    </section>
  ) : (
    <div className="db-root">{bodyContent}</div>
  );
}
