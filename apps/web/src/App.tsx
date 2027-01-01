import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ioApi,
  clearStoredTokens, signOutSession, signOutWithin,
  onSessionEnded,
  getStoredToken,
  MIN_PASSWORD_LENGTH,
  setStoredTokens,
  type AuthUser,
  type CommentThread,
  type DatabaseProperty,
  type DatabaseSummary,
  type FavoritePageItem,
  type MoveTargets,
  type PageVisibility,
  type PageWithSpace,
  type Teamspace,
  type WorkspaceWithRole,
  type NotificationItem,
  type InviteNotificationItem,
} from './api.ts';
import { PageEditor } from './Editor.tsx';
import { sendLateSaves, sendLateSavesClosing } from './late-saves.ts';
import { saveThenSignOut, SIGN_OUT_WAIT_MS, signedOut } from './sign-out.ts';
import { Backlinks } from './Backlinks.tsx';
import { WorkspaceSettings } from './WorkspaceSettings.tsx';
import { DatabasePage } from './databases/DatabasePage.tsx';
import { LinkedDatabasePicker } from './databases/LinkedDatabasePicker.tsx';
import {
  NewDatabaseMenu,
  createDatabaseWithDefaultView,
  instantiateTasksTemplate,
  type NewDatabaseAction,
} from './databases/NewDatabaseMenu.tsx';
import { TemplateGallery } from './databases/TemplateGallery.tsx';
import { TemplateIcon } from './databases/icons.tsx';
import { ContextMenu, type ContextMenuItem } from './ContextMenu.tsx';
import { QuickSwitcher, recordRecentPage } from './QuickSwitcher.tsx';
import { SearchResults } from './SearchResults.tsx';
import { HistoryPanel } from './HistoryPanel.tsx';
import { TrashView } from './TrashView.tsx';
import { ActivityIcon, ComposeIcon, DownloadIcon, TrashIcon } from './icons.tsx';
import { TokensPanel } from './TokensPanel.tsx';
import { ConnectionsPanel } from './ConnectionsPanel.tsx';
import { ActivityPanel } from './ActivityPanel.tsx';
import {
  WorkspaceSwitcher,
  loadSavedWorkspaceId,
  saveActiveWorkspaceId,
  type WorkspaceUtilityItem,
} from './WorkspaceSwitcher.tsx';
import { MembersPanel } from './MembersPanel.tsx';
import { MovePageSpaceDialog, TeamspaceNav } from './TeamspaceNav.tsx';
import { CommentsPanel, formatRelativeTime } from './CommentsPanel.tsx';
import { BellIcon, CommentIcon, MoreHorizontalIcon, PlusIcon } from './icons.tsx';
import { GuestApp, SharedWithMeSection } from './GuestApp.tsx';
import {
  buildPagePath,
  hasSharedPages,
  inviteNotificationText,
  isGuestOnlyApp,
  memberGuestPageId,
  parsePagePath,
  sanitizePostLoginRedirect,
  type SharedGroup,
} from '@jotbury/shared';
import {
  EditedLabel,
  FavoritesSection,
  PageBreadcrumbs,
  pageExportItems,
  syncServerRecentsToStorage,
  usePageEdited,
} from './PageTools.tsx';
import { CsvImportDialog } from './databases/CsvImportDialog.tsx';
import { ImportDialog } from './io/ImportDialog.tsx';
import { SearchIcon, SettingsIcon, StarIcon } from './sidebar-icons.tsx';
import { canOfferMove, moveErrorText, sidebarTree } from './page-rights.ts';
import { openAddress, useSaveBeforeLeaving, useSaveBeforeSignOut } from './leaving.ts';
import { TypedTitle, type PageHeaderPatch } from './typed-title.ts';
import { PageShareButton } from './PageShareButton.tsx';
import { mayPass, readWhilePossible, readWhileWanted } from './read-until-loaded.ts';
import { whenSeen } from './when-seen.ts';
import { ThemeSwitcher } from './ThemeSwitcher.tsx';
import './step4-sidebar.css';

const NOT_SAVED = 'Could not save that change. Please try again.';

type AuthState = 'loading' | 'login' | 'reset' | 'app';

const expandedKey = (workspaceId: string) => `jotbury.expanded.${workspaceId}`;

function loadExpanded(workspaceId: string, validIds: Set<string>): Set<string> {
  try {
    const raw = localStorage.getItem(expandedKey(workspaceId));
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === 'string' && validIds.has(id)));
  } catch {
    return new Set();
  }
}

function saveExpanded(workspaceId: string, ids: Set<string>): void {
  try {
    localStorage.setItem(expandedKey(workspaceId), JSON.stringify([...ids]));
  } catch {
    /* ignore storage errors */
  }
}

/**
 * The app is made new each time somebody is signed out. Nothing of theirs is left then, and an answer still on its way to
 * them (a page, a list, a copy they had asked for) has no screen to arrive on: whoever signs in next in this tab must
 * never see it.
 */
export function App() {
  const [turn, setTurn] = useState(0);
  const onSignedOut = () => {
    signedOut();
    setTurn(turn + 1);
  };
  return <AppUntilSignOut key={turn} onSignedOut={onSignedOut} />;
}

function AppUntilSignOut({ onSignedOut }: { onSignedOut: () => void }) {
  // After a sign-out there is no token for this tab, also when another tab has stored a new session meanwhile.
  const [authState, setAuthState] = useState<AuthState>(getStoredToken() ? 'loading' : 'login');
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceWithRole[]>([]);
  // Guests (server flag JOTBURY_GUESTS): pages shared with me; null when guests are off.
  const [sharedGroups, setSharedGroups] = useState<SharedGroup[] | null>(null);
  // A member who is also a guest of another workspace (section 1): the shared page open in the guest view, or null.
  const [guestPageId, setGuestPageId] = useState<string | null>(null);
  const [activeWs, setActiveWs] = useState<WorkspaceWithRole | null>(null);
  const [teamspaces, setTeamspaces] = useState<Teamspace[]>([]);
  const [pages, setPages] = useState<PageWithSpace[]>([]); // top-level (parentId = null)
  const [children, setChildren] = useState<Record<string, PageWithSpace[]>>({}); // parentId -> children (lazy)
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [activePage, setActivePage] = useState<PageWithSpace | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [fullSearchOpen, setFullSearchOpen] = useState(false);
  const [fullSearchInitialQuery, setFullSearchInitialQuery] = useState('');
  const currentUserId = currentUser?.id ?? null;
  const [historyOpen, setHistoryOpen] = useState(false);
  const [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  const [menuSlot, setMenuSlot] = useState<HTMLElement | null>(null);
  // The menu belongs to the page it was opened on: its items are built from that page only, and it closes when
  // another one is shown (Back, Forward, a sidebar click).
  const [databaseMenu, setDatabaseMenu] = useState<{ x: number; y: number; pageId: string } | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [editorReloadKey, setEditorReloadKey] = useState(0);
  const [restored, setRestored] = useState<object | null>(null);
  const [backlinksRefreshKey, setBacklinksRefreshKey] = useState(0);
  const [trashToast, setTrashToast] = useState<{ id: string; title: string } | null>(null);
  const trashToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (trashToastTimer.current) clearTimeout(trashToastTimer.current);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);
  const [tokensOpen, setTokensOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [wsSettingsOpen, setWsSettingsOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [newDbMenuCoords, setNewDbMenuCoords] = useState<{ top: number; bottom: number; left: number } | null>(null);
  const [linkedPickerCoords, setLinkedPickerCoords] = useState<{ top: number; bottom: number; left: number } | null>(null);
  const [databases, setDatabases] = useState<DatabaseSummary[]>([]);
  const [movePageTarget, setMovePageTarget] = useState<{ page: PageWithSpace; targets: MoveTargets } | null>(null);
  const moveReqIdRef = useRef(0);
  /** What there is to say about a move that has been made. Stays until it is closed: it can hold numbers to read. */
  const [moveNotice, setMoveNotice] = useState<string | null>(null);
  const [mergeCsv, setMergeCsv] = useState<{ databaseId: string; properties: DatabaseProperty[]; locked: boolean } | null>(null);
  const [databaseReloadKey, setDatabaseReloadKey] = useState(0);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [pageCommentThreads, setPageCommentThreads] = useState<CommentThread[]>([]);
  const [pendingCommentAnchor, setPendingCommentAnchor] = useState<{
    quote: string;
    blockId: string;
  } | null>(null);
  const [activeCommentThreadId, setActiveCommentThreadId] = useState<string | null>(null);
  const [flashingCommentId, setFlashingCommentId] = useState<string | null>(null);
  const [unmatchedCommentIds, setUnmatchedCommentIds] = useState<Set<string>>(() => new Set());
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  // Gap 9: invites to this account, with Accept and Decline. They count in the badge until answered.
  const [inviteNotifs, setInviteNotifs] = useState<InviteNotificationItem[]>([]);
  const [inviteBusyId, setInviteBusyId] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifLoading, setNotifLoading] = useState(false);
  const notifRef = useRef<HTMLDivElement>(null);
  const [favorites, setFavorites] = useState<FavoritePageItem[]>([]);
  const [breadcrumbKey, setBreadcrumbKey] = useState(0);
  const [draggingPageId, setDraggingPageId] = useState<string | null>(null);
  const [recentSyncKey, setRecentSyncKey] = useState(0);
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);
  const [initialRouteDone, setInitialRouteDone] = useState(false);
  const [pageNotFound, setPageNotFound] = useState(false);
  const routeReqIdRef = useRef(0);

  // The server does not accept this sign-in. Only that signs out, and it does so in every tab: a server that is busy,
  // restarting or out of reach says nothing about the sign-in, and the question is asked again.
  const startFailed = useCallback((saidNo: boolean) => {
    if (!saidNo) return;
    clearStoredTokens();
    onSignedOut();
  }, [onSignedOut]);

  // On load with a stored token, ask the SERVER for the reset status (the server is the authority
  // — a reset-pending token is scoped, so this keeps the reset non-bypassable across a reload).
  // Invalid/expired token → back to login.
  useEffect(() => {
    if (authState !== 'loading') return;
    return readWhilePossible(
      api.me,
      (r) => {
        setCurrentUser(r.user);
        setAuthState(r.user.mustChangePassword ? 'reset' : 'app');
      },
      startFailed,
    );
  }, [authState, startFailed]);

  useEffect(() => {
    if (authState !== 'app' || currentUser) return;
    return readWhilePossible(
      api.me,
      (r) => setCurrentUser(r.user),
      () => {},
    );
  }, [authState, currentUser]);

  useEffect(() => {
    if (authState !== 'app') return;
    try {
      const raw = sessionStorage.getItem('jotbury.postLoginRedirect');
      if (raw !== null) sessionStorage.removeItem('jotbury.postLoginRedirect');
      const target = sanitizePostLoginRedirect(raw);
      if (target) {
        const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        if (target !== current) {
          window.location.assign(target);
        }
      }
    } catch {
      /* ignore storage errors */
    }
  }, [authState]);

  const refreshNotifications = useCallback(async () => {
    try {
      const res = await api.listNotifications({ limit: 30 });
      setNotifications(res.items);
      setUnreadCount(res.unreadCount);
      setInviteNotifs(res.invites ?? []);
    } catch {
      /* ignore transient notification poll errors */
    }
  }, []);

  useEffect(() => {
    if (authState !== 'app') return;
    const notYet = whenSeen(() => {
      void refreshNotifications();
      return () => {};
    });
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshNotifications();
    }, 60_000);
    return () => {
      notYet();
      window.clearInterval(timer);
    };
  }, [authState, refreshNotifications]);

  useEffect(() => {
    if (!notifOpen) return;
    setNotifLoading(true);
    refreshNotifications().finally(() => setNotifLoading(false));
    const onPointerDown = (e: MouseEvent) => {
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) {
        setNotifOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNotifOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [notifOpen, refreshNotifications]);

  const refreshWorkspaces = useCallback(async () => {
    const ws = (await api.workspaces()) as WorkspaceWithRole[];
    setWorkspaces(ws);
    // Every signed-in user: a member of one workspace can be a guest of another (null when guests are off; with the
    // flag off no /me/shared-pages request is made at all).
    let notYet: unknown = null;
    try {
      const groups = (await api.guestsEnabled()) ? await api.sharedPages() : null;
      setSharedGroups(groups);
      const linked = ws.length > 0 && memberGuestPageId(groups, window.location.search);
      if (linked) setGuestPageId(linked);
    } catch (e) {
      if (mayPass(e)) notYet = e;
      else setSharedGroups(null);
    }
    // Somebody who is only a guest would get an empty Jotbury now. A member can go on: what is shared with them comes later.
    if (notYet && ws.length === 0) throw notYet;
    setActiveWs((cur) => {
      if (cur && ws.some((w) => w.id === cur.id)) {
        return ws.find((w) => w.id === cur.id) ?? ws[0] ?? null;
      }
      const savedId = loadSavedWorkspaceId();
      if (savedId) {
        const saved = ws.find((w) => w.id === savedId);
        if (saved) return saved;
      }
      return ws[0] ?? null;
    });
    setWorkspacesLoaded(true);
    if (notYet) throw notYet; // whoever called asks again
  }, []);

  const refreshTeamspaces = useCallback(async (ws: WorkspaceWithRole) => {
    const list = await api.listTeamspaces(ws.id);
    setTeamspaces(list);
  }, []);

  const refreshDatabases = useCallback(async (ws: WorkspaceWithRole) => {
    const list = await api.listDatabases(ws.id);
    setDatabases(list);
  }, []);

  const refreshFavorites = useCallback(async (ws: WorkspaceWithRole) => {
    const res = await api.listFavorites(ws.id);
    setFavorites(res.items);
  }, []);

  const pagesMadeRef = useRef(0);
  const refreshPages = useCallback(async (ws: WorkspaceWithRole) => {
    // A page made here while the list was on its way may be missing from it, and would disappear: ask again.
    let all: PageWithSpace[];
    let made: number;
    do {
      made = pagesMadeRef.current;
      all = (await api.listAllPages(ws.id)) as PageWithSpace[];
    } while (made !== pagesMadeRef.current);
    // Another workspace was opened meanwhile (a link to a page of it): this list is not the one to show any more.
    if (activeWsRef.current?.id !== ws.id) return;
    const { roots, byParent } = sidebarTree(all);
    const validIds = new Set(all.map((p) => p.id));
    setPages(roots);
    setChildren(byParent);
    setExpanded(loadExpanded(ws.id, validIds));
    setActivePage((cur) => {
      // A page of another workspace is about to be shown with its own list: this one says nothing about it.
      if (!cur || cur.workspaceId !== ws.id) return cur;
      const inList = all.find((p) => p.id === cur.id);
      if (inList) return inList;
      const dbId = (cur as PageWithSpace & { databaseId?: string | null }).databaseId;
      return dbId ? cur : null;
    });
  }, []);

  useEffect(() => {
    if (authState !== 'app') return;
    return readWhilePossible(refreshWorkspaces, () => {}, startFailed);
  }, [authState, refreshWorkspaces, startFailed]);

  useEffect(() => {
    if (authState !== 'app' || !activeWs) return;
    const nothing = () => {};
    const stops = [
      readWhilePossible(() => refreshPages(activeWs), nothing, nothing),
      readWhilePossible(() => refreshTeamspaces(activeWs), nothing, () => setTeamspaces([])),
      readWhilePossible(() => refreshDatabases(activeWs), nothing, () => setDatabases([])),
      readWhilePossible(() => refreshFavorites(activeWs), nothing, () => setFavorites([])),
      whenSeen(() => {
        void syncServerRecentsToStorage(activeWs.id).then(() => setRecentSyncKey((k) => k + 1));
        return nothing;
      }),
    ];
    return () => stops.forEach((stop) => stop());
  }, [authState, activeWs, refreshPages, refreshTeamspaces, refreshDatabases, refreshFavorites]);

  // Global Cmd+K / Ctrl+K shortcut to toggle the quick switcher.
  useEffect(() => {
    if (authState !== 'app' || !activeWs) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        // With text selected inside the editor, Cmd/Ctrl+K belongs to the link popover (edit1 stream), like Notion.
        const sel = window.getSelection();
        const inEditor = (document.activeElement as HTMLElement | null)?.closest?.('.ProseMirror') != null;
        if (inEditor && sel && !sel.isCollapsed) return;
        e.preventDefault();
        setSwitcherOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [authState, activeWs]);

  // Track recently opened pages per workspace (server-side + localStorage offline fallback).
  useEffect(() => {
    if (activeWs && activePage) {
      recordRecentPage(activeWs.id, activePage.id);
      void api.recordPageVisit(activePage.id).catch(() => {});
    }
  }, [activeWs?.id, activePage?.id]);

  // Load page comments whenever activePage changes so anchored highlights appear even while the panel is closed.
  useEffect(() => {
    setPendingCommentAnchor(null);
    setActiveCommentThreadId(null);
    setFlashingCommentId(null);
    setUnmatchedCommentIds(new Set());
    if (!activePage || authState !== 'app') {
      setPageCommentThreads([]);
      return;
    }
    return whenSeen(() =>
      readWhilePossible(
        () => api.listComments(activePage.id),
        (res) => setPageCommentThreads(res.threads),
        () => setPageCommentThreads([]),
      ),
    );
  }, [activePage?.id, authState]);

  const triggerCommentFlash = useCallback((threadId: string) => {
    setActiveCommentThreadId(threadId);
    setFlashingCommentId(threadId);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => {
      setFlashingCommentId(null);
      flashTimerRef.current = null;
    }, 1500);
  }, []);

  useEffect(() => {
    if (switcherOpen && activeWs) {
      void syncServerRecentsToStorage(activeWs.id).then(() => setRecentSyncKey((k) => k + 1));
    }
  }, [switcherOpen, activeWs]);

  // Patch a page in every place it lives (top-level list, any parent's children, the active page).
  const patchPageEverywhere = useCallback((id: string, updater: (p: PageWithSpace) => PageWithSpace) => {
    setPages((cur) => cur.map((p) => (p.id === id ? updater(p) : p)));
    setChildren((c) => {
      const next: Record<string, PageWithSpace[]> = {};
      for (const k of Object.keys(c)) next[k] = c[k].map((p) => (p.id === id ? updater(p) : p));
      return next;
    });
    setActivePage((cur) => (cur && cur.id === id ? updater(cur) : cur));
  }, []);

  const removePageEverywhere = useCallback(
    (id: string) => {
      const toRemove = new Set<string>([id]);
      const queue = [id];
      while (queue.length > 0) {
        const curId = queue.shift()!;
        for (const kid of children[curId] ?? []) {
          if (!toRemove.has(kid.id)) {
            toRemove.add(kid.id);
            queue.push(kid.id);
          }
        }
      }
      setPages((cur) => cur.filter((p) => !toRemove.has(p.id)));
      setChildren((c) => {
        const next: Record<string, PageWithSpace[]> = {};
        for (const k of Object.keys(c)) {
          if (toRemove.has(k)) continue;
          const filtered = c[k].filter((p) => !toRemove.has(p.id));
          if (filtered.length > 0) next[k] = filtered;
        }
        return next;
      });
      setExpanded((cur) => {
        let changed = false;
        const next = new Set(cur);
        for (const rid of toRemove) {
          if (next.delete(rid)) changed = true;
        }
        if (changed && activeWs) saveExpanded(activeWs.id, next);
        return changed ? next : cur;
      });
      setActivePage((cur) => (cur && toRemove.has(cur.id) ? null : cur));
    },
    [children, activeWs],
  );

  const toggleNode = useCallback(
    (id: string) => {
      setExpanded((cur) => {
        const next = new Set(cur);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        if (activeWs) saveExpanded(activeWs.id, next);
        return next;
      });
    },
    [activeWs],
  );

  const addSubPage = useCallback(
    async (parentId: string) => {
      if (!activeWs) return;
      try {
        const p = await api.createPage(activeWs.id, '', parentId);
        pagesMadeRef.current += 1;
        setChildren((c) => ({ ...c, [parentId]: [...(c[parentId] ?? []), p] }));
        setExpanded((cur) => {
          const next = new Set(cur).add(parentId);
          saveExpanded(activeWs.id, next);
          return next;
        });
        setPageNotFound(false);
        setActivePage(p);
        setNavOpen(false);
      } catch {
        window.alert('Could not create that page.');
      }
    },
    [activeWs],
  );

  const createRootPage = useCallback(
    async () => {
      if (!activeWs) return;
      try {
        const p = await api.createPage(activeWs.id, '', null);
        pagesMadeRef.current += 1;
        setPages((cur) => [...cur, p]);
        setPageNotFound(false);
        setActivePage(p);
        setNavOpen(false);
      } catch {
        window.alert('Could not create that page.');
      }
    },
    [activeWs],
  );

  const createSubPageForEditor = useCallback(
    async (parentId: string): Promise<{ id: string } | null> => {
      if (!activeWs) return null;
      try {
        const p = await api.createPage(activeWs.id, '', parentId);
        pagesMadeRef.current += 1;
        setChildren((c) => ({ ...c, [parentId]: [...(c[parentId] ?? []), p] }));
        setExpanded((cur) => {
          const next = new Set(cur).add(parentId);
          saveExpanded(activeWs.id, next);
          return next;
        });
        return { id: p.id };
      } catch {
        window.alert('Could not create that page.');
        return null;
      }
    },
    [activeWs],
  );

  const allPages = useMemo(
    () => [pages, ...Object.values(children)].flat(),
    [pages, children],
  );

  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;
  const allPagesRef = useRef(allPages);
  allPagesRef.current = allPages;

  const shownPageRef = useRef(activePage?.id);
  shownPageRef.current = activePage?.id;

  const openRoutePage = useCallback(async (pageId: string) => {
    const reqId = ++routeReqIdRef.current;
    // Until another address is opened, or a page is chosen in the sidebar while this one is still on its way.
    const shown = shownPageRef.current;
    const wanted = () => routeReqIdRef.current === reqId && shownPageRef.current === shown;
    const localMatch = allPagesRef.current.find((p) => p.id === pageId);
    if (localMatch) {
      setPageNotFound(false);
      setActivePage(localMatch);
      setTrashOpen(false);
      setHistoryOpen(false);
      setNavOpen(false);
      return;
    }
    try {
      const inList = () => allPagesRef.current.find((p) => p.id === pageId); // the list may be here sooner
      const fetched = await readWhileWanted(async () => inList() ?? ((await api.getPage(pageId)) as PageWithSpace), wanted);
      if (!wanted()) return;
      const curActiveWs = activeWsRef.current;
      if (!curActiveWs || fetched.workspaceId !== curActiveWs.id) {
        const targetWs = workspacesRef.current.find((w) => w.id === fetched.workspaceId);
        if (targetWs) {
          saveActiveWorkspaceId(targetWs.id);
          setActiveWs(targetWs);
        }
      }
      setPageNotFound(false);
      setActivePage(fetched);
      setTrashOpen(false);
      setHistoryOpen(false);
      setNavOpen(false);
    } catch {
      if (!wanted()) return;
      setActivePage(null);
      setPageNotFound(true);
      setTrashOpen(false);
      setHistoryOpen(false);
    }
  }, []);

  const shownPageId = activePage?.id;
  useEffect(() => setDatabaseMenu(null), [shownPageId]);
  // A page was chosen before the one in the address had arrived: the address follows it.
  useEffect(() => {
    if (shownPageId) setInitialRouteDone(true);
  }, [shownPageId]);

  useEffect(() => {
    if (authState !== 'app' || !workspacesLoaded || initialRouteDone) return;
    const pathPageId = parsePagePath(window.location.pathname);
    if (!pathPageId) {
      setInitialRouteDone(true);
      return;
    }
    void openRoutePage(pathPageId).finally(() => {
      setInitialRouteDone(true);
    });
  }, [authState, workspacesLoaded, initialRouteDone, openRoutePage]);

  useEffect(() => {
    if (authState !== 'app' || !workspacesLoaded) return;
    const onPopState = () => {
      const pathPageId = parsePagePath(window.location.pathname);
      if (pathPageId) {
        void openRoutePage(pathPageId);
      } else {
        routeReqIdRef.current += 1;
        setPageNotFound(false);
        setActivePage(null);
        setTrashOpen(false);
        setHistoryOpen(false);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [authState, workspacesLoaded, openRoutePage]);

  const isGuestView = Boolean(
    sharedGroups && (isGuestOnlyApp(workspaces.length, sharedGroups) || guestPageId !== null),
  );

  useEffect(() => {
    if (authState !== 'app' || !workspacesLoaded || !initialRouteDone || isGuestView) return;
    if (activePage) {
      const desired = buildPagePath(activePage.id);
      if (window.location.pathname !== desired) {
        window.history.pushState({ pageId: activePage.id }, '', desired);
      }
    } else if (!pageNotFound) {
      if (window.location.pathname !== '/') {
        window.history.pushState(null, '', '/');
      }
    }
  }, [authState, workspacesLoaded, initialRouteDone, isGuestView, activePage?.id, pageNotFound]);

  const databaseByPageId = useMemo(
    () => new Map(databases.map((d) => [d.pageId, d])),
    [databases],
  );
  const activeDatabase = activePage ? databaseByPageId.get(activePage.id) ?? null : null;
  const favoriteIds = useMemo(() => new Set(favorites.map((f) => f.pageId)), [favorites]);
  const canEditActiveWs =
    !activeWs?.role ||
    activeWs.role === 'owner' ||
    activeWs.role === 'admin' ||
    activeWs.role === 'editor';
  const { edited, refresh: refreshEdited } = usePageEdited(activePage?.id ?? null, activeWs?.id ?? null);

  const toggleFavorite = useCallback(
    async (pageId: string) => {
      if (!activeWs) return;
      try {
        if (favoriteIds.has(pageId)) {
          await api.removeFavorite(pageId);
        } else {
          await api.addFavorite(pageId);
        }
        await refreshFavorites(activeWs);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Could not update favourites.';
        window.alert(msg);
      }
    },
    [activeWs, favoriteIds, refreshFavorites],
  );

  const reorderFavorite = useCallback(
    async (pageId: string, beforeId: string | null, afterId: string | null) => {
      if (!activeWs) return;
      try {
        await api.reorderFavorite(pageId, { beforeId, afterId });
        await refreshFavorites(activeWs);
      } catch {
        /* ignore transient reorder failure */
      }
    },
    [activeWs, refreshFavorites],
  );

  const duplicatePageById = useCallback(
    async (pageId: string) => {
      if (!activeWs) return;
      try {
        const res = await api.duplicatePage(pageId, crypto.randomUUID());
        await Promise.all([refreshPages(activeWs), refreshDatabases(activeWs)]);
        setPageNotFound(false);
        setActivePage(res.page);
        setNavOpen(false);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Could not duplicate that page.';
        window.alert(msg);
      }
    },
    [activeWs, refreshPages, refreshDatabases],
  );

  const movePageInTree = useCallback(
    async (sourceId: string, targetPage: PageWithSpace, mode: 'before' | 'after' | 'inside') => {
      if (!activeWs || sourceId === targetPage.id) return;
      // Client-side cycle guard: refuse dropping a page onto itself or its own descendant.
      const queue = [sourceId];
      const visited = new Set<string>([sourceId]);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const kid of children[cur] ?? []) {
          if (kid.id === targetPage.id) {
            window.alert('Cannot move a page into its own subtree.');
            return;
          }
          if (!visited.has(kid.id)) {
            visited.add(kid.id);
            queue.push(kid.id);
          }
        }
      }
      try {
        await api.movePage(
          sourceId,
          mode === 'inside'
            ? { parentId: targetPage.id }
            : {
                parentId: targetPage.parentId,
                ...(mode === 'after' ? { beforeId: targetPage.id } : { afterId: targetPage.id }),
              },
        );
        if (mode === 'inside') {
          setExpanded((cur) => {
            const next = new Set(cur).add(targetPage.id);
            saveExpanded(activeWs.id, next);
            return next;
          });
        }
        await refreshPages(activeWs);
        setBreadcrumbKey((k) => k + 1);
      } catch (e) {
        window.alert(moveErrorText(e, 'Could not move that page.'));
      }
    },
    [activeWs, children, refreshPages],
  );

  const canMovePage = useCallback((page: PageWithSpace) => canOfferMove(page, allPages), [allPages]);

  // "Move to": ask the server which spaces take this page, then list those (and the pages it can go under).
  const openMoveDialog = useCallback(async (page: PageWithSpace) => {
    const reqId = ++moveReqIdRef.current;
    try {
      const targets = await api.moveTargets(page.id);
      if (moveReqIdRef.current !== reqId || activeWsRef.current?.id !== page.workspaceId) return;
      // The list the menu was drawn from may be older than a lock or a role change: say so instead of an empty dialog.
      if (canOfferMove({ ...page, canMoveSpace: targets.workspace }, allPagesRef.current)) setMovePageTarget({ page, targets });
      else window.alert('Could not move that page.');
    } catch (e) {
      window.alert(moveErrorText(e, 'Could not move that page.'));
    }
  }, []);

  const openPageById = useCallback(
    (id: string) => {
      void openRoutePage(id);
    },
    [openRoutePage],
  );

  // A new name typed in the sidebar. Answers false when it could not be saved, after a message if `typed` asks for one.
  const renamePage = useCallback(
    async (id: string, title: string, typed: TypedTitle) => {
      try {
        const updated = await api.renamePage(id, title, typed.expected);
        if (updated) patchPageEverywhere(id, (p) => ({ ...p, title: updated.title }));
        return true;
      } catch (err) {
        if (typed.failed(title, err)) window.alert(NOT_SAVED);
        return false;
      }
    },
    [patchPageEverywhere],
  );

  const deletePage = useCallback(
    async (id: string) => {
      const p = [pages, ...Object.values(children)].flat().find((x) => x.id === id);
      try {
        const res = await api.deletePage(id);
        const deleted = new Set(res.deletedIds);
        setActivePage((cur) => (cur && deleted.has(cur.id) ? null : cur));
        setHistoryOpen(false);
        if (activeWs) {
          await refreshPages(activeWs);
        } else {
          for (const did of res.deletedIds) removePageEverywhere(did);
        }
        if (trashToastTimer.current) clearTimeout(trashToastTimer.current);
        setTrashToast({ id, title: p?.title?.trim() || 'Untitled' });
        trashToastTimer.current = setTimeout(() => {
          setTrashToast(null);
          trashToastTimer.current = null;
        }, 8000);
      } catch (e) {
        // Surface the real server error (was a generic alert that hid the cause).
        const msg = e instanceof Error ? e.message : 'unknown error';
        window.alert(`Could not move that page to trash.\n\n${msg}`);
      }
    },
    [pages, children, activeWs, refreshPages, removePageEverywhere],
  );

  const undoTrash = useCallback(async () => {
    if (!trashToast) return;
    const targetId = trashToast.id;
    if (trashToastTimer.current) {
      clearTimeout(trashToastTimer.current);
      trashToastTimer.current = null;
    }
    setTrashToast(null);
    try {
      await api.restoreFromTrash(targetId);
      if (activeWs) await refreshPages(activeWs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'unknown error';
      window.alert(`Could not restore that page.\n\n${msg}`);
    }
  }, [trashToast, activeWs, refreshPages]);

  // The title or icon chosen in the header of a page. Answers whether this one is stored now.
  const updatePageMeta = useCallback(
    async (id: string, patch: PageHeaderPatch, tell: (error: unknown) => boolean = () => true) => {
      try {
        const updated = 'title' in patch ? await api.renamePage(id, patch.title, patch.expectedTitles) : await api.updatePage(id, patch);
        if (!updated) return false;
        patchPageEverywhere(id, (p) => ({ ...p, ...updated }));
        return true;
      } catch (err) {
        if (tell(err)) window.alert(NOT_SAVED);
        return false;
      }
    },
    [patchPageEverywhere],
  );

  const createPageInSpace = useCallback(
    async (visibility: PageVisibility, teamspaceId?: string | null) => {
      if (!activeWs) return;
      try {
        const p = await api.createWorkspacePage(activeWs.id, {
          title: '',
          visibility,
          teamspaceId: teamspaceId ?? null,
        });
        pagesMadeRef.current += 1;
        setPages((cur) => [...cur, p]);
        setPageNotFound(false);
        setActivePage(p);
        setNavOpen(false);
      } catch {
        window.alert('Could not create that page.');
      }
    },
    [activeWs],
  );

  // The signed-out state of this tab (no token handling): used by Sign out, and when the session ended elsewhere.
  const resetToSignedOut = useCallback(() => {
    if (window.location.pathname !== '/') {
      window.history.replaceState(null, '', '/');
    }
    onSignedOut();
  }, [onSignedOut]);

  const handleSignOut = useCallback(() => {
    signOutWithin(SIGN_OUT_WAIT_MS);
    saveThenSignOut(() => {
      signOutSession();
      resetToSignedOut();
    });
  }, [resetToSignedOut]);
  useSaveBeforeSignOut(sendLateSaves);
  useEffect(() => {
    window.addEventListener('pagehide', sendLateSavesClosing);
    return () => window.removeEventListener('pagehide', sendLateSavesClosing);
  }, []);

  // The session ended outside this tab's Sign out: the server refused the refresh token (expired or revoked), or
  // another tab signed out or signed in as someone else. The stored session is not this tab's to touch any more, so
  // only the screen goes back to sign-in, the same state the Sign out button leaves.
  useEffect(() => onSessionEnded(resetToSignedOut), [resetToSignedOut]);

  const workspaceUtilityItems = useMemo<WorkspaceUtilityItem[]>(() => {
    const items: WorkspaceUtilityItem[] = [];
    const isAdminOrOwner =
      activeWs && (activeWs.role === 'owner' || activeWs.role === 'admin');

    if (isAdminOrOwner) {
      items.push({
        key: 'activity',
        label: 'Activity',
        icon: <ActivityIcon size={15} />,
        onSelect: () => {
          setActivityOpen(true);
          setNavOpen(false);
        },
      });
      items.push({
        key: 'connections',
        label: 'Connections',
        onSelect: () => {
          setConnectionsOpen(true);
          setNavOpen(false);
        },
      });
      items.push({
        key: 'tokens',
        label: 'API tokens',
        onSelect: () => {
          setTokensOpen(true);
          setNavOpen(false);
        },
      });
    }
    items.push({
      key: 'notifications',
      label: 'Email notifications',
      href: '/settings/notifications',
      onSelect: () => setNavOpen(false),
    });
    return items;
  }, [activeWs]);

  if (authState === 'loading') {
    return (
      <div className="auth-wrap">
        <p className="muted">Loading…</p>
      </div>
    );
  }
  if (authState === 'login') {
    return <Auth onLogin={(mustReset) => setAuthState(mustReset ? 'reset' : 'app')} />;
  }
  if (authState === 'reset') {
    return (
      <ForceReset
        onDone={() => setAuthState('app')}
        onSignOut={() => {
          clearStoredTokens();
          onSignedOut();
        }}
      />
    );
  }

  if (sharedGroups && isGuestOnlyApp(workspaces.length, sharedGroups)) {
    // Keyed by account: the page the guest app opens first is chosen again for each person who signs in.
    return <GuestApp key={currentUser?.id} groups={sharedGroups} onSignOut={handleSignOut} />;
  }
  if (sharedGroups && guestPageId !== null) {
    return (
      <GuestApp
        key={`${currentUser?.id}:${guestPageId}`}
        groups={sharedGroups}
        initialPageId={guestPageId}
        onSignOut={handleSignOut}
        onExit={() => setGuestPageId(null)}
      />
    );
  }

  /** The "⋯" menu of a database page: only what works for a database. */
  function databaseMenuItems(page: PageWithSpace, database: DatabaseSummary): ContextMenuItem[] {
    const isManager = activeWs?.role === 'owner' || activeWs?.role === 'admin';
    const locked = page.locked === true;
    const fail = (fallback: string) => (e: unknown) => window.alert(e instanceof Error ? e.message : fallback);
    const items: ContextMenuItem[] = [
      {
        id: 'copy-link',
        label: 'Copy link',
        onSelect: () => {
          void navigator.clipboard.writeText(`${window.location.origin}${buildPagePath(page.id)}`);
        },
      },
    ];
    // A locked database page is changed by owners and admins only; its rows (a CSV merge) stay open to editors.
    if (canEditActiveWs && (!locked || isManager)) {
      items.push(
        { id: 'duplicate', label: 'Duplicate', onSelect: () => void duplicatePageById(page.id) },
        ...(canMovePage(page)
          ? [{ id: 'move', label: 'Move to', onSelect: () => void openMoveDialog(page) }]
          : []),
      );
    }
    if (canEditActiveWs) {
      items.push({
        id: 'merge-csv',
        label: 'Merge with CSV',
        onSelect: () => {
          api
            .getDatabase(database.id)
            .then((d) => setMergeCsv({ databaseId: d.id, properties: d.properties, locked }))
            .catch(fail('Could not open the import.'));
        },
      });
    }
    if (isManager) {
      items.push({
        id: 'lock',
        label: locked ? 'Unlock database' : 'Lock database',
        active: locked,
        onSelect: () => {
          api
            .updatePage(page.id, { locked: !locked })
            .then(() => patchPageEverywhere(page.id, (p) => ({ ...p, locked: !locked })))
            .catch(fail('Could not change the lock.'));
        },
      });
    }
    if (canEditActiveWs && (!locked || isManager)) {
      items.push({ id: 'trash', label: 'Move to trash', danger: true, separatorBefore: true, onSelect: () => void deletePage(page.id) });
    }
    items.push({
      id: 'export-csv',
      label: 'Export as CSV (.csv)',
      separatorBefore: true,
      onSelect: () => {
        api
          .exportDatabaseCsv(database.id)
          .then((blob) => {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${database.name.replace(/[^A-Za-z0-9 _-]/g, '_')}.csv`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
          })
          .catch(fail('Export failed.'));
      },
    });
    if (edited) {
      items.push({
        id: 'last-edited',
        label: `Last edited${edited.by ? ` by ${edited.by}` : ''}, ${formatRelativeTime(edited.at)}`,
        disabled: true,
        separatorBefore: true,
        onSelect: () => {},
      });
    }
    return items;
  }

  /** "Move to", page history and export, listed in the page's "⋯" menu. */
  function pageToolItems(page: PageWithSpace): ContextMenuItem[] {
    const move: ContextMenuItem[] = canEditActiveWs && canMovePage(page)
      ? [{ id: 'move', label: 'Move to', onSelect: () => void openMoveDialog(page) }]
      : [];
    return [
      ...move,
      {
        id: 'history',
        label: 'Page history',
        active: historyOpen,
        separatorBefore: true,
        onSelect: () => {
          setHistoryOpen((open) => !open);
          setCommentsOpen(false);
        },
      },
      ...pageExportItems(page.id, page.title),
    ];
  }

  return (
    <div className="layout">
      {navOpen && <div className="backdrop" onClick={() => setNavOpen(false)} />}
      <aside className={`sidebar ${navOpen ? 'open' : ''}`}>
        <div className="sidebar-top">
          <WorkspaceSwitcher
            workspaces={workspaces}
            activeWorkspace={activeWs}
            onSelectWorkspace={(w) => {
              saveActiveWorkspaceId(w.id);
              setActiveWs(w);
              setPageNotFound(false);
              setActivePage(null);
              setNavOpen(false);
            }}
            onOpenMembers={() => setMembersOpen(true)}
            onExportWorkspace={
              activeWs
                ? () => {
                    void ioApi.exportWorkspaceZip(activeWs.id, activeWs.name).catch((e) => {
                      window.alert(e instanceof Error ? e.message : 'Workspace export failed.');
                    });
                  }
                : undefined
            }
            utilityItems={workspaceUtilityItems}
            themeSlot={<ThemeSwitcher />}
            onSignOut={handleSignOut}
          />
        </div>
        <div className="side-rows">
          {activeWs && (
            <button
              type="button"
              className="side-row"
              onClick={() => setSwitcherOpen(true)}
              aria-label="Search pages (Cmd+K)"
            >
              <SearchIcon size={16} />
              <span>Search</span>
            </button>
          )}
          <div className="notif-wrap" ref={notifRef}>
            <button
              type="button"
              className={`side-row ${notifOpen ? 'active' : ''}`}
              onClick={() => setNotifOpen((o) => !o)}
              aria-label={
                unreadCount + inviteNotifs.length > 0
                  ? `Notifications (${unreadCount + inviteNotifs.length} unread)`
                  : 'Notifications'
              }
              aria-expanded={notifOpen}
              aria-haspopup="menu"
            >
              <BellIcon size={16} />
              <span>Inbox</span>
              {unreadCount + inviteNotifs.length > 0 && (
                <span className="notif-badge" aria-hidden="true">
                  {unreadCount + inviteNotifs.length > 99 ? '99+' : unreadCount + inviteNotifs.length}
                </span>
              )}
            </button>
          {notifOpen && (
            <div className="notif-dropdown" role="menu" aria-label="Notifications">
              <div className="notif-header">
                <span className="notif-title">Notifications</span>
                {unreadCount > 0 && (
                  <button
                    type="button"
                    className="notif-mark-all"
                    onClick={async () => {
                      try {
                        await api.markNotificationsRead({ all: true });
                        setUnreadCount(0);
                        setNotifications((cur) =>
                          cur.map((n) => ({ ...n, readAt: n.readAt ?? new Date().toISOString() })),
                        );
                      } catch {
                        /* ignore */
                      }
                    }}
                  >
                    Mark all read
                  </button>
                )}
              </div>
              <div className="notif-list">
                {inviteError && (
                  <p className="notif-empty" role="alert">
                    {inviteError}
                  </p>
                )}
                {inviteNotifs.map((inv) => {
                  const words = inviteNotificationText(inv);
                  return (
                    <div key={inv.id} className="notif-item unread" role="group" aria-label="Invite">
                      <span className="notif-dot" aria-hidden="true" />
                      <span className="notif-item-body">
                        <span className="notif-item-text">
                          <strong>{words.actor}</strong> {words.action}{' '}
                          <span className="notif-page-name">{words.target}</span> {words.detail}
                        </span>
                        <span className="notif-item-time">{formatRelativeTime(inv.createdAt)}</span>
                        <span className="notif-invite-actions">
                          <button
                            type="button"
                            className="notif-mark-all"
                            disabled={inviteBusyId === inv.id}
                            onClick={async () => {
                              setInviteBusyId(inv.id);
                              setInviteError(null);
                              try {
                                const res = await api.acceptInviteNotification(inv.id);
                                if (res.kind === 'guest') {
                                  openAddress(`/?page=${encodeURIComponent(res.pageId)}`);
                                } else {
                                  saveActiveWorkspaceId(res.workspaceId);
                                  openAddress('/');
                                }
                              } catch {
                                setInviteError('That invite is no longer available.');
                                setInviteBusyId(null);
                                void refreshNotifications();
                              }
                            }}
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            className="notif-mark-all"
                            disabled={inviteBusyId === inv.id}
                            onClick={async () => {
                              setInviteBusyId(inv.id);
                              setInviteError(null);
                              try {
                                await api.declineInviteNotification(inv.id);
                              } catch {
                                setInviteError('That invite is no longer available.');
                              }
                              setInviteBusyId(null);
                              setInviteNotifs((cur) => cur.filter((i) => i.id !== inv.id));
                            }}
                          >
                            Decline
                          </button>
                        </span>
                      </span>
                    </div>
                  );
                })}
                {notifLoading && notifications.length === 0 && inviteNotifs.length === 0 ? (
                  <p className="notif-empty">Loading…</p>
                ) : notifications.length === 0 ? (
                  inviteNotifs.length === 0 && <p className="notif-empty">No notifications yet.</p>
                ) : (
                  notifications.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      role="menuitem"
                      className={`notif-item ${n.readAt === null ? 'unread' : ''}`}
                      onClick={async () => {
                        setNotifOpen(false);
                        if (n.readAt === null) {
                          setUnreadCount((c) => Math.max(0, c - 1));
                          setNotifications((cur) =>
                            cur.map((item) =>
                              item.id === n.id
                                ? { ...item, readAt: new Date().toISOString() }
                                : item,
                            ),
                          );
                          void api.markNotificationsRead({ ids: [n.id] }).catch(() => {});
                        }
                        if (activeWs && n.workspaceId !== activeWs.id) {
                          const targetWs = workspaces.find((w) => w.id === n.workspaceId);
                          if (targetWs) setActiveWs(targetWs);
                        }
                        openPageById(n.pageId);
                        if (n.kind !== 'doc_mention') setCommentsOpen(true);
                      }}
                    >
                      <span className="notif-dot" aria-hidden="true" />
                      <span className="notif-item-body">
                        <span className="notif-item-text">
                          <strong>{n.actor.name}</strong>{' '}
                          {n.kind === 'mention' || n.kind === 'doc_mention' ? 'mentioned you on' : 'replied on'}{' '}
                          <span className="notif-page-name">{n.pageTitle || 'Untitled'}</span>
                        </span>
                        <span className="notif-item-time">
                          {formatRelativeTime(n.createdAt)}
                        </span>
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
          {activeWs && (
            <button
              type="button"
              className="side-row"
              onClick={() => void createRootPage()}
              aria-label="Compose"
              title="New page"
            >
              <ComposeIcon size={16} />
              <span>New page</span>
            </button>
          )}
        </div>
        {activeWs && (
          <div className="page-list">
            <FavoritesSection
              favorites={favorites}
              activePageId={activePage?.id ?? null}
              onSelectPage={openPageById}
              onUnfavorite={(id) => void toggleFavorite(id)}
              onReorder={reorderFavorite}
            />
            {hasSharedPages(sharedGroups) && (
              <SharedWithMeSection groups={sharedGroups} activeId={null} onSelect={(id) => setGuestPageId(id)} />
            )}
            <TeamspaceNav
              workspaceId={activeWs.id}
              myRole={activeWs.role ?? 'editor'}
              teamspaces={teamspaces}
              rootPages={pages}
              onCreatePageInSpace={createPageInSpace}
              onOpenNewDatabaseMenu={canEditActiveWs ? (coords) => setNewDbMenuCoords(coords) : undefined}
              onTeamspacesChanged={async () => {
                await refreshTeamspaces(activeWs);
                await refreshPages(activeWs);
              }}
              renderTree={(treePages) => (
                <PageTree
                  pages={treePages}
                  depth={0}
                  activePageId={activePage?.id ?? null}
                  children={children}
                  expanded={expanded}
                  onSelect={(p) => {
                    setPageNotFound(false);
                    setActivePage(p);
                    setTrashOpen(false);
                    setHistoryOpen(false);
                    setNavOpen(false);
                  }}
                  onRename={renamePage}
                  onDelete={deletePage}
                  onToggle={toggleNode}
                  onAddSub={addSubPage}
                  onMoveSpace={(p) => void openMoveDialog(p)}
                  canMovePage={canMovePage}
                  favoriteIds={favoriteIds}
                  onToggleFavorite={(id) => void toggleFavorite(id)}
                  onDuplicate={canEditActiveWs ? (id) => void duplicatePageById(id) : undefined}
                  canDragMove={canEditActiveWs}
                  readOnly={!canEditActiveWs}
                  draggingPageId={draggingPageId}
                  onDragStartPage={setDraggingPageId}
                  onDragEndPage={() => setDraggingPageId(null)}
                  onMovePage={canEditActiveWs ? (src, tgt, mode) => void movePageInTree(src, tgt, mode) : undefined}
                />
              )}
            />
          </div>
        )}
        {activeWs && (
          <div className="side-rows side-rows-bottom">
            {canEditActiveWs && (
              <>
                <button
                  type="button"
                  className="side-row"
                  aria-label="New from template"
                  onClick={() => {
                    setTemplatesOpen(true);
                    setNavOpen(false);
                  }}
                >
                  <TemplateIcon size={16} />
                  <span>Templates</span>
                </button>
                <button
                  type="button"
                  className="side-row"
                  onClick={() => {
                    setImportOpen(true);
                    setNavOpen(false);
                  }}
                >
                  <DownloadIcon size={16} />
                  <span>Import</span>
                </button>
              </>
            )}
            <button
              type="button"
              className="side-row"
              onClick={() => {
                setTrashOpen(true);
                setHistoryOpen(false);
                setNavOpen(false);
              }}
            >
              <TrashIcon size={16} />
              <span>Trash</span>
            </button>
            <button
              type="button"
              className="side-row"
              aria-label="Workspace settings"
              onClick={() => {
                setWsSettingsOpen(true);
                setNavOpen(false);
              }}
            >
              <SettingsIcon size={16} />
              <span>Settings</span>
            </button>
          </div>
        )}
      </aside>
      <main className="content">
        <button className="menu-btn" onClick={() => setNavOpen(true)} aria-label="Open menu">
          ☰
        </button>
        {trashOpen && activeWs ? (
          <TrashView
            workspaceId={activeWs.id}
            onClose={() => setTrashOpen(false)}
            onRestored={async () => {
              await refreshPages(activeWs);
            }}
          />
        ) : activePage ? (
          <div className="page-workspace-split">
            <div className="page-workspace-main">
              <div className="page-header-bar">
                <PageBreadcrumbs
                  pageId={activePage.id}
                  pageTitle={activePage.title}
                  pageIcon={activePage.icon}
                  refreshKey={breadcrumbKey}
                  onSelectPage={openPageById}
                />
                <span className="page-bar-slot" ref={setStatusSlot} />
                <EditedLabel edited={edited} />
                <PageShareButton
                  pageId={activePage.id}
                  workspaceId={activeWs?.id ?? activePage.workspaceId}
                  myRole={activeWs?.role}
                  onAccessChanged={() => {
                    if (activeWs) void refreshPages(activeWs).catch(() => {});
                  }}
                />
                <button
                  type="button"
                  className={`page-comments-toggle ${commentsOpen ? 'active' : ''}`}
                  onClick={() => {
                    setCommentsOpen((c) => !c);
                    setHistoryOpen(false);
                  }}
                  aria-expanded={commentsOpen}
                  aria-label="Toggle comments"
                  title="Comments"
                >
                  <CommentIcon size={16} />
                </button>
                <button
                  type="button"
                  className={`page-header-star ${favoriteIds.has(activePage.id) ? 'active' : ''}`}
                  aria-label={
                    favoriteIds.has(activePage.id) ? 'Remove from favourites' : 'Add to favourites'
                  }
                  aria-pressed={favoriteIds.has(activePage.id)}
                  title={
                    favoriteIds.has(activePage.id) ? 'Remove from favourites' : 'Add to favourites'
                  }
                  onClick={() => void toggleFavorite(activePage.id)}
                >
                  <StarIcon size={15} filled={favoriteIds.has(activePage.id)} />
                </button>
                {activeDatabase ? (
                  <button
                    type="button"
                    className="page-options-trigger"
                    aria-label="Page options"
                    aria-haspopup="menu"
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setDatabaseMenu({ x: rect.right, y: rect.bottom + 4, pageId: activePage.id });
                    }}
                  >
                    ⋯
                  </button>
                ) : (
                  <span className="page-bar-slot" ref={setMenuSlot} />
                )}
              </div>
              {activeDatabase && databaseMenu?.pageId === activePage.id && (
                <ContextMenu
                  x={databaseMenu.x}
                  y={databaseMenu.y}
                  items={databaseMenuItems(activePage, activeDatabase)}
                  onClose={() => setDatabaseMenu(null)}
                />
              )}
              {activeDatabase && activeWs ? (
                <DatabasePage
                  key={`${activeDatabase.id}:${databaseReloadKey}`}
                  workspaceId={activeWs.id}
                  databaseId={activeDatabase.id}
                  myRole={activeWs.role}
                  allPages={allPages}
                  locked={activePage.locked}
                  onDatabaseUpdated={(updated) => {
                    refreshEdited();
                    setDatabases((cur) =>
                      cur.map((d) => (d.id === updated.id ? updated : d)),
                    );
                    patchPageEverywhere(updated.pageId, (p) => ({
                      ...p,
                      title: updated.name,
                      icon: updated.icon,
                    }));
                  }}
                  onOpenPage={openPageById}
                />
              ) : (
                <>
                  <PageEditor
                    key={`${activePage.id}:${editorReloadKey}`}
                    workspaceId={activeWs?.id ?? activePage.workspaceId}
                    pageId={activePage.id}
                    restored={restored}
                    onStartOver={() => setEditorReloadKey((k) => k + 1)}
                    title={activePage.title}
                    icon={activePage.icon}
                    allPages={allPages}
                    onUpdatePage={updatePageMeta}
                    onCreateSubPage={() => createSubPageForEditor(activePage.id)}
                    onOpenPage={openPageById}
                    myRole={activeWs?.role}
                    onDuplicatePage={canEditActiveWs ? () => void duplicatePageById(activePage.id) : undefined}
                    onTrashPage={canEditActiveWs ? () => void deletePage(activePage.id) : undefined}
                    onSaved={() => {
                      setBacklinksRefreshKey((k) => k + 1);
                      refreshEdited();
                    }}
                    barSlots={{ status: statusSlot, menu: menuSlot }}
                    menuExtraItems={pageToolItems(activePage)}
                    onOpenComments={() => {
                      setHistoryOpen(false);
                      setCommentsOpen(true);
                    }}
                    commentThreads={pageCommentThreads}
                    flashingCommentId={flashingCommentId}
                    onClickCommentAnchor={(threadId) => {
                      setHistoryOpen(false);
                      setCommentsOpen(true);
                      setActiveCommentThreadId(threadId);
                    }}
                    onUnmatchedCommentIds={setUnmatchedCommentIds}
                    onStartAnchorComment={(anchor) => {
                      setHistoryOpen(false);
                      setPendingCommentAnchor(anchor);
                      setCommentsOpen(true);
                    }}
                  />
                  <Backlinks
                    pageId={activePage.id}
                    refreshKey={backlinksRefreshKey}
                    onOpenPage={openPageById}
                  />
                </>
              )}
            </div>
            {historyOpen && (
              <HistoryPanel
                pageId={activePage.id}
                onClose={() => setHistoryOpen(false)}
                onRestored={(restoredPage) => {
                  patchPageEverywhere(restoredPage.id, (p) => ({
                    ...p,
                    title: restoredPage.title,
                    icon: restoredPage.icon,
                  }));
                  setRestored(restoredPage);
                }}
                onRestoredCopy={async (copy) => {
                  if (activeWs) await refreshPages(activeWs);
                  setPageNotFound(false);
                  setActivePage(copy);
                  setHistoryOpen(false);
                }}
              />
            )}
            {commentsOpen && activeWs && (
              <CommentsPanel
                workspaceId={activeWs.id}
                pageId={activePage.id}
                currentUserId={currentUserId}
                pendingAnchor={pendingCommentAnchor}
                onClearPendingAnchor={() => setPendingCommentAnchor(null)}
                activeThreadId={activeCommentThreadId}
                unmatchedThreadIds={unmatchedCommentIds}
                onSelectThread={(threadId) => triggerCommentFlash(threadId)}
                onThreadsChanged={setPageCommentThreads}
                onClose={() => setCommentsOpen(false)}
              />
            )}
          </div>
        ) : pageNotFound ? (
          <div className="empty">
            <h1>Page not found or no access</h1>
            <p className="muted">This page may have been deleted, or you don&apos;t have permission to view it.</p>
            <div className="empty-chips-row">
              <button
                type="button"
                className="empty-chip"
                onClick={() => {
                  setPageNotFound(false);
                  if (window.location.pathname !== '/') {
                    window.history.pushState(null, '', '/');
                  }
                }}
              >
                Go home
              </button>
            </div>
          </div>
        ) : (
          <div className="empty">
            <h1>Welcome to Jotbury</h1>
            <p className="muted">Start writing, or begin from a template.</p>
            <div className="empty-chips-row">
              <button
                type="button"
                className="empty-chip"
                disabled={!activeWs}
                onClick={() => void createRootPage()}
              >
                New page
              </button>
              <button
                type="button"
                className="empty-chip"
                onClick={() => {
                  setTemplatesOpen(true);
                  setNavOpen(false);
                }}
              >
                New from template
              </button>
            </div>
          </div>
        )}
      </main>
      {trashToast && (
        <div className="trash-toast" role="status" aria-live="polite">
          <span>Moved to trash</span>
          <button type="button" className="trash-toast-undo" onClick={() => void undoTrash()}>
            Undo
          </button>
        </div>
      )}
      {moveNotice && !trashToast && (
        <div className="trash-toast" role="status" aria-live="polite">
          <span>{moveNotice}</span>
          <button type="button" className="trash-toast-undo" onClick={() => setMoveNotice(null)}>
            Close
          </button>
        </div>
      )}
      {switcherOpen && activeWs && (
        <QuickSwitcher
          workspaceId={activeWs.id}
          pages={allPages}
          recentsVersion={recentSyncKey}
          onOpenPage={openPageById}
          onOpenAllResults={(q) => {
            setSwitcherOpen(false);
            setFullSearchInitialQuery(q);
            setFullSearchOpen(true);
          }}
          onClose={() => setSwitcherOpen(false)}
        />
      )}
      {fullSearchOpen && activeWs && (
        <SearchResults
          workspaceId={activeWs.id}
          initialQuery={fullSearchInitialQuery}
          pages={allPages}
          teamspaces={teamspaces}
          onOpenPage={openPageById}
          onClose={() => setFullSearchOpen(false)}
        />
      )}
      {tokensOpen && activeWs && (
        <TokensPanel
          workspaceId={activeWs.id}
          workspaceName={activeWs.name}
          instanceAdmin={Boolean(currentUser?.instanceAdmin)}
          onClose={() => setTokensOpen(false)}
        />
      )}
      {connectionsOpen && activeWs && (activeWs.role === 'owner' || activeWs.role === 'admin') && (
        <ConnectionsPanel
          workspaceId={activeWs.id}
          workspaceName={activeWs.name}
          pages={allPages}
          onClose={() => setConnectionsOpen(false)}
        />
      )}
      {activityOpen && activeWs && (activeWs.role === 'owner' || activeWs.role === 'admin') && (
        <ActivityPanel
          workspaceId={activeWs.id}
          workspaceName={activeWs.name}
          myRole={activeWs.role}
          onClose={() => setActivityOpen(false)}
        />
      )}
      {membersOpen && activeWs && currentUser && (
        <MembersPanel
          workspaceId={activeWs.id}
          workspaceName={activeWs.name}
          currentUserId={currentUser.id}
          myRole={activeWs.role ?? 'viewer'}
          instanceAdmin={Boolean(currentUser.instanceAdmin)}
          onClose={() => setMembersOpen(false)}
          onLeftWorkspace={async () => {
            setActivePage(null);
            await refreshWorkspaces();
          }}
        />
      )}
      {wsSettingsOpen && activeWs && (
        <WorkspaceSettings
          workspace={activeWs}
          myRole={activeWs.role ?? 'viewer'}
          onClose={() => setWsSettingsOpen(false)}
          onRenamed={(patch) => {
            setWorkspaces((cur) => cur.map((w) => (w.id === activeWs.id ? { ...w, ...patch } : w)));
            setActiveWs((cur) => (cur && cur.id === activeWs.id ? { ...cur, ...patch } : cur));
          }}
          onLeftWorkspace={async () => {
            setWsSettingsOpen(false);
            setActivePage(null);
            await refreshWorkspaces();
          }}
        />
      )}
      {mergeCsv && (
        <CsvImportDialog
          databaseId={mergeCsv.databaseId}
          properties={mergeCsv.properties}
          locked={mergeCsv.locked}
          onImported={() => {
            setDatabaseReloadKey((k) => k + 1);
            refreshEdited();
          }}
          onClose={() => setMergeCsv(null)}
        />
      )}
      {movePageTarget && activeWs && (
        <MovePageSpaceDialog
          page={movePageTarget.page}
          targets={movePageTarget.targets}
          pages={allPages}
          teamspaces={teamspaces}
          onClose={() => setMovePageTarget(null)}
          onMoved={async (notice) => {
            setMovePageTarget(null);
            setMoveNotice(notice);
            await refreshPages(activeWs);
          }}
        />
      )}
      {importOpen && activeWs && (
        <ImportDialog
          workspaceId={activeWs.id}
          canImportNotion={activeWs.role === 'owner' || activeWs.role === 'admin'}
          onClose={() => setImportOpen(false)}
          onImported={async (firstPageId) => {
            await refreshPages(activeWs);
            if (firstPageId) openPageById(firstPageId);
          }}
        />
      )}
      {newDbMenuCoords && activeWs && (
        <NewDatabaseMenu
          coords={newDbMenuCoords}
          onClose={() => setNewDbMenuCoords(null)}
          onSelect={(action: NewDatabaseAction) => {
            const coords = newDbMenuCoords;
            setNewDbMenuCoords(null);
            if (action === 'csv') {
              setImportOpen(true);
              setNavOpen(false);
              return;
            }
            if (action === 'link') {
              setLinkedPickerCoords(coords);
              return;
            }
            void (async () => {
              try {
                if (action === 'table' || action === 'board') {
                  const created = await createDatabaseWithDefaultView(activeWs.id, {
                    name: action === 'board' ? 'Board' : 'Database',
                    board: action === 'board',
                    parentId: null,
                  });
                  await Promise.all([refreshPages(activeWs), refreshDatabases(activeWs)]);
                  openPageById(created.pageId);
                  setNavOpen(false);
                } else if (action === 'tasks') {
                  const res = await instantiateTasksTemplate(activeWs.id, null);
                  await Promise.all([refreshPages(activeWs), refreshDatabases(activeWs)]);
                  const firstPageId = res.databases[0]?.pageId;
                  if (firstPageId) openPageById(firstPageId);
                  setNavOpen(false);
                }
              } catch (err) {
                window.alert(err instanceof Error ? err.message : 'Could not create database.');
              }
            })();
          }}
        />
      )}
      {linkedPickerCoords && activeWs && (
        <LinkedDatabasePicker
          workspaceId={activeWs.id}
          coords={linkedPickerCoords}
          onSelect={(databaseId) => {
            setLinkedPickerCoords(null);
            setNavOpen(false);
            void api
              .getDatabase(databaseId)
              .then((db) => openPageById(db.pageId))
              .catch(() => {});
          }}
          onClose={() => setLinkedPickerCoords(null)}
        />
      )}
      {templatesOpen && activeWs && (
        <TemplateGallery
          workspaceId={activeWs.id}
          myRole={activeWs.role}
          onClose={() => setTemplatesOpen(false)}
          onInstantiated={async (res) => {
            const [all, dbList] = await Promise.all([
              api.listAllPages(activeWs.id) as Promise<PageWithSpace[]>,
              api.listDatabases(activeWs.id),
            ]);
            await refreshPages(activeWs);
            setDatabases(dbList);
            const firstPageId = res.databases[0]?.pageId;
            if (firstPageId) {
              const target = all.find((p) => p.id === firstPageId);
              if (target) {
                setPageNotFound(false);
                setActivePage(target);
                setTrashOpen(false);
                setHistoryOpen(false);
              }
            }
          }}
        />
      )}
    </div>
  );
}

function Auth({ onLogin }: { onLogin: (mustReset: boolean) => void }) {
  // Login only: registration is closed (no public sign-up). After a successful login the parent
  // routes to the reset screen if the account is flagged mustChangePassword, else to the app.
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.login(email, password);
      await setStoredTokens(res.accessToken, res.refreshToken);
      onLogin(res.user.mustChangePassword);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <h1>Jotbury</h1>
        <p className="muted">Welcome back</p>
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="Email"
          autoComplete="email"
          required
        />
        <div className="pw-field">
          <input
            type={showPassword ? 'text' : 'password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Password"
            autoComplete="current-password"
            required
          />
          <button
            type="button"
            className="pw-toggle"
            onClick={() => setShowPassword((s) => !s)}
            aria-label={showPassword ? 'Hide password' : 'Show password'}
          >
            {showPassword ? 'Hide' : 'Show'}
          </button>
        </div>
        {error && <div className="error">{error}</div>}
        <button type="submit" disabled={busy}>
          {busy ? '…' : 'Sign in'}
        </button>
        <a href="/forgot-password" className="auth-forgot-link">
          Forgot password?
        </a>
      </form>
    </div>
  );
}

// Shown when the account's credential is pending a forced reset (first login of a provisioned
// account, or a reload while flagged). The user types the current (default) credential + a new
// one; changePassword revokes all prior sessions and returns a fresh post-reset token.
function ForceReset({ onDone, onSignOut }: { onDone: () => void; onSignOut: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    if (next.length < MIN_PASSWORD_LENGTH) {
      setError(`New password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      setBusy(false);
      return;
    }
    if (next !== confirm) {
      setError('The new passwords do not match.');
      setBusy(false);
      return;
    }
    try {
      const res = await api.changePassword(current, next);
      await setStoredTokens(res.accessToken, res.refreshToken);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <h1>Jotbury</h1>
        <p className="muted">For security, set a new password to continue.</p>
        <input
          type="password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          placeholder="Current password"
          autoComplete="current-password"
          required
        />
        <input
          type="password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          placeholder="New password"
          autoComplete="new-password"
          required
        />
        <input
          type="password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          placeholder="Confirm new password"
          autoComplete="new-password"
          required
        />
        {error && <div className="error">{error}</div>}
        <button type="submit" disabled={busy}>
          {busy ? '…' : 'Save new password'}
        </button>
        <button type="button" className="link" onClick={onSignOut}>
          Sign out and return to sign in
        </button>
      </form>
    </div>
  );
}

// A page in the sidebar: click the name to open it; hover or focus reveals the ⋯ menu (rename, delete and
// the other row actions) and add-sub-page (+); the chevron expands/collapses children. Rename is an inline input.
function PageRow({
  page,
  depth,
  active,
  hasChildren,
  expanded,
  onSelect,
  onRename,
  onDelete,
  onToggle,
  onAddSub,
  onMoveSpace,
  canMovePage,
  isFavorite,
  onToggleFavorite,
  onDuplicate,
  canDragMove,
  readOnly,
  draggingPageId,
  onDragStartPage,
  onDragEndPage,
  onMovePage,
}: {
  page: PageWithSpace;
  depth: number;
  active: boolean;
  hasChildren: boolean;
  expanded: boolean;
  onSelect: () => void;
  onRename: (id: string, title: string, typed: TypedTitle) => Promise<boolean>;
  onDelete: (id: string) => void;
  onToggle: () => void;
  onAddSub: () => void;
  onMoveSpace?: (p: PageWithSpace) => void;
  canMovePage: (p: PageWithSpace) => boolean;
  isFavorite?: boolean;
  onToggleFavorite?: (id: string) => void;
  onDuplicate?: (id: string) => void;
  canDragMove?: boolean;
  readOnly?: boolean;
  draggingPageId?: string | null;
  onDragStartPage?: (id: string) => void;
  onDragEndPage?: () => void;
  onMovePage?: (sourceId: string, target: PageWithSpace, mode: 'before' | 'after' | 'inside') => void;
}) {
  // 'refused': the field stands open again with a name that could not be saved, and does not take the focus.
  const [editing, setEditing] = useState<false | 'typing' | 'refused'>(false);
  const [title, setTitle] = useState(page.title || '');
  const onTheWay = useRef<{ name: string } | null>(null);
  const [typedName] = useState(() => new TypedTitle());
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [dropMode, setDropMode] = useState<'before' | 'after' | 'inside' | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const pad = { paddingLeft: 6 + depth * 14 };

  useEffect(() => {
    if (editing === 'typing') inputRef.current?.select();
  }, [editing]);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    };
  }, []);

  function clearLongPress() {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchStartPosRef.current = null;
  }

  function startEdit() {
    setTitle(onTheWay.current?.name ?? page.title ?? '');
    setEditing('typing');
  }
  function cancel() {
    onTheWay.current = null;
    typedName.drop();
    setEditing(false);
  }
  async function commit() {
    if (!title.trim()) return cancel(); // emptied: the page keeps its name
    const name = typedName.toSend(page.title ?? '');
    if (name === null && typedName.waiting) return; // refused: it stays in its field
    setEditing(false);
    if (name === null || name === onTheWay.current?.name) return;
    const sent = { name };
    onTheWay.current = sent;
    const saved = await onRename(page.id, name, typedName);
    if (saved) typedName.stored(name);
    if (onTheWay.current !== sent) return; // given up, or a newer name was sent
    onTheWay.current = null;
    if (!saved) setEditing('refused');
  }
  useSaveBeforeLeaving(() => {
    if (editing) void commit();
  });

  if (editing) {
    return (
      <div className="page-row editing" style={pad}>
        <span className="page-chevron-spacer" />
        <input
          ref={inputRef}
          className="page-rename"
          value={title}
          onChange={(e) => {
            typedName.type(e.target.value, page.title ?? '');
            setTitle(e.target.value);
          }}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              typedName.retry();
              void commit();
            } else if (e.key === 'Escape') cancel();
          }}
        />
      </div>
    );
  }

  const isDragging = draggingPageId === page.id;
  const dropClass = dropMode ? `drag-over-${dropMode}` : '';

  return (
    <>
      <div
        className={`page-row ${active ? 'active' : ''} ${isDragging ? 'dragging' : ''} ${dropClass} ${ctxMenu ? 'menu-open' : ''}`}
        style={pad}
        draggable={Boolean(canDragMove && onMovePage && page.canMoveTree !== false)}
        onDragStart={(e) => {
          if (!canDragMove || !onMovePage) return;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('application/x-jotbury-page', page.id);
          onDragStartPage?.(page.id);
        }}
        onDragOver={(e) => {
          if (!canDragMove || !onMovePage || !draggingPageId || draggingPageId === page.id) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const rect = e.currentTarget.getBoundingClientRect();
          const relY = e.clientY - rect.top;
          if (relY < rect.height * 0.25) setDropMode('before');
          else if (relY > rect.height * 0.75) setDropMode('after');
          else setDropMode('inside');
        }}
        onDragLeave={() => setDropMode(null)}
        onDrop={(e) => {
          if (!canDragMove || !onMovePage) return;
          e.preventDefault();
          const sourceId = e.dataTransfer.getData('application/x-jotbury-page') || draggingPageId;
          const mode = dropMode ?? 'inside';
          setDropMode(null);
          onDragEndPage?.();
          if (sourceId && sourceId !== page.id) {
            onMovePage(sourceId, page, mode);
          }
        }}
        onDragEnd={() => {
          setDropMode(null);
          onDragEndPage?.();
        }}
        onContextMenu={(e) => {
          if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
          e.preventDefault();
          setCtxMenu({ x: e.clientX, y: e.clientY });
        }}
        onTouchStart={(e) => {
          if (e.touches.length !== 1) return;
          const touch = e.touches[0];
          touchStartPosRef.current = { x: touch.clientX, y: touch.clientY };
          longPressTimerRef.current = setTimeout(() => {
            setCtxMenu({ x: touch.clientX, y: touch.clientY });
            longPressTimerRef.current = null;
          }, 500);
        }}
        onTouchMove={(e) => {
          if (!touchStartPosRef.current || e.touches.length !== 1) {
            clearLongPress();
            return;
          }
          const dx = e.touches[0].clientX - touchStartPosRef.current.x;
          const dy = e.touches[0].clientY - touchStartPosRef.current.y;
          if (dx * dx + dy * dy > 100) clearLongPress();
        }}
        onTouchEnd={clearLongPress}
        onTouchCancel={clearLongPress}
      >
        <button
          type="button"
          className={`page-chevron ${hasChildren ? '' : 'hidden'}`}
          onClick={onToggle}
          aria-label={expanded ? 'Collapse' : 'Expand'}
        >
          {expanded ? '▾' : '▸'}
        </button>
        <span className="page-icon" aria-hidden>
          {page.icon || ''}
        </span>
        <button className="page-name" onClick={onSelect} title={page.title || 'Untitled'}>
          {page.title || 'Untitled'}
        </button>
        {!readOnly && (
          <span className="page-actions">
            <button
              type="button"
              className="page-action"
              title="More actions"
              aria-label="More actions"
              aria-haspopup="menu"
              aria-expanded={ctxMenu !== null}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setCtxMenu({ x: rect.left, y: rect.bottom + 4 });
              }}
            >
              <MoreHorizontalIcon size={14} />
            </button>
            <button type="button" className="page-action" title="Add sub-page" onClick={onAddSub} aria-label="Add sub-page">
              <PlusIcon size={14} />
            </button>
          </span>
        )}
      </div>
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={[
            ...(onToggleFavorite
              ? [
                  {
                    id: 'favorite',
                    label: isFavorite ? 'Remove from favourites' : 'Add to favourites',
                    onSelect: () => onToggleFavorite(page.id),
                  },
                ]
              : []),
            ...(readOnly
              ? []
              : [
                  { id: 'rename', label: 'Rename', onSelect: startEdit },
                  { id: 'add-sub', label: 'Add sub-page', onSelect: onAddSub },
                ]),
            ...(onDuplicate
              ? [{ id: 'duplicate', label: 'Duplicate', onSelect: () => onDuplicate(page.id) }]
              : []),
            ...(onMoveSpace && !readOnly && canMovePage(page)
              ? [{ id: 'move-space', label: 'Move to…', onSelect: () => onMoveSpace(page) }]
              : []),
            ...(readOnly ? [] : [{ id: 'delete', label: 'Delete', danger: true, onSelect: () => onDelete(page.id) }]),
          ]}
          onClose={() => setCtxMenu(null)}
        />
      )}
    </>
  );
}

// Recursive page tree: renders a page + (if expanded) its children, indented by depth.
export function PageTree({
  pages,
  depth,
  activePageId,
  children,
  expanded,
  onSelect,
  onRename,
  onDelete,
  onToggle,
  onAddSub,
  onMoveSpace,
  canMovePage,
  favoriteIds,
  onToggleFavorite,
  onDuplicate,
  canDragMove,
  readOnly,
  draggingPageId,
  onDragStartPage,
  onDragEndPage,
  onMovePage,
}: {
  pages: PageWithSpace[];
  depth: number;
  activePageId: string | null;
  children: Record<string, PageWithSpace[]>;
  expanded: Set<string>;
  onSelect: (p: PageWithSpace) => void;
  onRename: (id: string, title: string, typed: TypedTitle) => Promise<boolean>;
  onDelete: (id: string) => void;
  onToggle: (id: string) => void;
  onAddSub: (id: string) => void;
  onMoveSpace?: (p: PageWithSpace) => void;
  canMovePage: (p: PageWithSpace) => boolean;
  favoriteIds?: Set<string>;
  onToggleFavorite?: (id: string) => void;
  onDuplicate?: (id: string) => void;
  canDragMove?: boolean;
  readOnly?: boolean;
  draggingPageId?: string | null;
  onDragStartPage?: (id: string) => void;
  onDragEndPage?: () => void;
  onMovePage?: (sourceId: string, target: PageWithSpace, mode: 'before' | 'after' | 'inside') => void;
}) {
  return (
    <>
      {pages.map((p) => {
        const kids = children[p.id] ?? [];
        const isExpanded = expanded.has(p.id);
        return (
          <div key={p.id}>
            <PageRow
              page={p}
              depth={depth}
              active={activePageId === p.id}
              hasChildren={kids.length > 0}
              expanded={isExpanded}
              onSelect={() => onSelect(p)}
              onRename={onRename}
              onDelete={onDelete}
              onToggle={() => onToggle(p.id)}
              onAddSub={() => onAddSub(p.id)}
              onMoveSpace={onMoveSpace}
              canMovePage={canMovePage}
              isFavorite={favoriteIds?.has(p.id)}
              onToggleFavorite={onToggleFavorite}
              onDuplicate={onDuplicate}
              canDragMove={canDragMove}
              readOnly={readOnly}
              draggingPageId={draggingPageId}
              onDragStartPage={onDragStartPage}
              onDragEndPage={onDragEndPage}
              onMovePage={onMovePage}
            />
            {isExpanded && kids.length > 0 && (
              <PageTree
                pages={kids}
                depth={depth + 1}
                activePageId={activePageId}
                children={children}
                expanded={expanded}
                onSelect={onSelect}
                onRename={onRename}
                onDelete={onDelete}
                onToggle={onToggle}
                onAddSub={onAddSub}
                onMoveSpace={onMoveSpace}
                canMovePage={canMovePage}
                favoriteIds={favoriteIds}
                onToggleFavorite={onToggleFavorite}
                onDuplicate={onDuplicate}
                canDragMove={canDragMove}
                readOnly={readOnly}
                draggingPageId={draggingPageId}
                onDragStartPage={onDragStartPage}
                onDragEndPage={onDragEndPage}
                onMovePage={onMovePage}
              />
            )}
          </div>
        );
      })}
    </>
  );
}
