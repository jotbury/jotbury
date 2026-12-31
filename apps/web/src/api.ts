import type { SharedGroup } from '@jotbury/shared';
import { createSession, shouldRefreshAfter401 } from './session-refresh.ts';
import { mayPass } from './read-until-loaded.ts';
import { createSharedReads } from './shared-reads.ts';
import type { Answer } from './kept-words.ts';
import { changeSent } from './sign-out.ts';
import { sendTitle } from './title-saves.ts';
import { pageWithoutLinks } from './editor/refused-links.ts';
import {
  LINKS_REFUSED,
  parseRetryAfterMs,
  type DropSpot,
  type FilterNode,
  type FooterKind,
  type NotionImportStatus,
  type PropertyType,
  type SortItem,
  type TemplateCategory,
  type UnsavedView,
  type ViewConfig,
  type ViewType,
} from '@jotbury/shared';

// Minimal same-origin API client. In dev, Vite proxies /api/* to the Fastify server;
// in production the front end is served behind the same origin as the API.
const BASE = '/api';

// The sign-in session of this browser: one stored token pair, written only under one lock shared by every tab
// (apps/web/src/session-refresh.ts). The two pre-2026-12-18 keys are moved over once, so nobody is signed out by
// the deploy.
const session = createSession({
  base: BASE,
  storage: localStorage,
  fetch: (input, init) => fetch(input, init),
  locks: typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : undefined,
});
session.migrateLegacy();
session.adoptStored();
if (typeof window !== 'undefined') {
  // Another tab signed out, had its refresh refused, or signed in as someone else: this tab's session is over.
  window.addEventListener('storage', (e) => session.handleStorageChange(e.key));
}
const refreshSession = session.refresh;

/** This tab's session ended outside its own sign-out (refresh refused, or changed in another tab). */
export const onSessionEnded = session.onSessionEnded;

export function getStoredToken(): string | null {
  return session.getAccessToken();
}
/** Stores a new sign-in (login, register, invite accept, password change). Await it before making requests. */
export function setStoredTokens(access: string, refresh: string): Promise<void> {
  lastMe = null;
  return session.signIn(access, refresh);
}
/** Forgets this tab's session locally (only while it is still the stored one). */
export function clearStoredTokens(): void {
  session.signOut();
}
/**
 * Signs this tab's session out locally and on the server (pen test L3: the access token, collab tickets and open
 * sockets of the session stop working at once). Best effort: never waits for or depends on the network.
 */
export function signOutSession(): void {
  session.signOut({ notifyServer: true });
}
/** The session is over in `ms` at the latest, also when this tab is gone before signOutSession is called. */
export const signOutWithin = session.signOutWithin;

const reads = createSharedReads();
/** A read that several parts of the screen make at once is one request. An answer up to `maxAgeMs` old will do as well. */
const sharedRead = <T>(path: string, maxAgeMs?: number): Promise<T> =>
  reads.read(getStoredToken(), path, () => req<T>(path), maxAgeMs);
/** Asked for by the page that is being opened a moment ago. */
export const JUST_NOW_MS = 2_000;
/** For names beside a page, and for the workspace of a page, which never changes. */
const LATELY_MS = 30_000;

/** `onlyIfAlone`: the server refuses the save (412) when it would make somebody else on the page start over. */
export interface SaveOptions {
  keepalive: boolean;
  onlyIfAlone?: boolean;
  /** An id for the entry of the history in which the server keeps the text when it refuses the save (kept-words.ts). */
  keepAs?: string;
  /** The history may hold a text under that id already. */
  keptBefore?: boolean;
}
const saveInit = ({ keepalive, onlyIfAlone, keepAs, keptBefore }: SaveOptions = { keepalive: false }): RequestInit => ({
  keepalive,
  headers: { ...(onlyIfAlone ? { 'x-only-if-alone': '1' } : {}), ...(keepAs ? { 'x-keep-as': keepAs } : {}), ...(keptBefore ? { 'x-kept-before': '1' } : {}) },
});
/** Whether the server has kept the text of a save that it refused; undefined when it is one that keeps nothing. */
export const textKept = (error: unknown): boolean | undefined =>
  error instanceof ApiError ? (error.payload as { kept?: boolean } | undefined)?.kept : undefined;
/** Whether the server refused a text because of a page link or a mention in it, on a page that a guest can reach. */
export const isLinksRefusal = (error: unknown): boolean => error instanceof ApiError && error.status === 400 && error.message === LINKS_REFUSED;
/** The server refuses these for what they are, and not for the moment. */
const REFUSED = [400, 403, 413];
/** A version that no page has: a server that does not know `x-keep-only` refuses this as a save, and writes nothing either. */
const NO_VERSION = 2_147_483_647;

function req<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const answer = send<T>(path, opts);
  if (opts.method) changeSent(answer);
  return answer;
}

async function send<T>(path: string, opts: RequestInit, retryToken?: string): Promise<T> {
  const headers: Record<string, string> = {
    // Where this person is: "today" is the date there (apps/api/src/today.ts). Asked each time, because people travel.
    'x-time-zone': Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(typeof opts.body === 'string' ? { 'content-type': 'application/json' } : {}),
    ...((opts.headers as Record<string, string>) ?? {}),
  };
  const token = retryToken ?? getStoredToken();
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(`${BASE}${path}`, { ...opts, headers }).finally(() => {
    // That a page was visited changes nothing that is read here, and it is sent while that page is being opened.
    if (opts.method && opts.method !== 'GET' && !path.endsWith('/visit')) reads.forget();
  });
  // The access token lasts 15 minutes: renew it from the refresh token and send the request once more, with the
  // renewed token of the same session (never whatever another tab stored meanwhile).
  if (res.status === 401 && token && !retryToken && shouldRefreshAfter401(path)) {
    const renewed = await refreshSession(token);
    if (renewed) return send<T>(path, opts, renewed);
    // Still signed in, only the renewal got no answer or came too often: that says nothing about the sign-in.
    if (getStoredToken() === token) throw new ApiError('Your sign-in could not be renewed just now. Please try again.', 503);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      ref?: string;
      currentVersion?: number;
      updatedAt?: string;
    };
    throw new ApiError(
      body.error ?? `HTTP ${res.status}`,
      res.status,
      typeof body.ref === 'string' ? body.ref : undefined,
      body.currentVersion,
      body.updatedAt,
      parseRetryAfterMs(res.headers.get('retry-after')),
      body,
    );
  }
  return (await res.json()) as T;
}

/** A new title is often the last thing sent before the tab closes: `keepalive` lets the request outlive the page. */
const rename = <T>(path: string, title: string, body: object): Promise<T | null> =>
  sendTitle(path, title, (signal) => req<T>(path, { method: 'PATCH', body: JSON.stringify(body), keepalive: true, signal }));

// Multipart upload: the browser must set the Content-Type itself (it carries
// the boundary), so this does NOT go through req() (which forces
// application/json). Auth is the same Bearer token.
async function upload<T>(path: string, form: FormData, retryToken?: string): Promise<T> {
  const token = retryToken ?? getStoredToken();
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    body: form,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (res.status === 401 && token && !retryToken) {
    const renewed = await refreshSession(token);
    if (renewed) return upload<T>(path, form, renewed);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      ref?: string;
      currentVersion?: number;
      updatedAt?: string;
    };
    throw new ApiError(
      body.error ?? `HTTP ${res.status}`,
      res.status,
      typeof body.ref === 'string' ? body.ref : undefined,
      body.currentVersion,
      body.updatedAt,
      parseRetryAfterMs(res.headers.get('retry-after')),
      body,
    );
  }
  return (await res.json()) as T;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public ref?: string,
    public currentVersion?: number,
    public updatedAt?: string,
    public retryAfterMs?: number | null,
    /** The full JSON error body, when the server sent one (e.g. CSV import row errors). */
    public payload?: unknown,
  ) {
    super(message);
  }
}

export type Workspace = { id: string; name: string; slug: string; icon?: string | null; memberCount?: number };
export type PageFont = 'default' | 'serif' | 'mono';

export type Page = {
  id: string;
  workspaceId: string;
  parentId: string | null;
  title: string | null;
  icon: string | null;
  position: string;
  // Stream S3: cover + per-page display settings + lock.
  cover?: string | null;
  coverPosition?: number;
  fullWidth?: boolean;
  smallText?: boolean;
  font?: PageFont;
  locked?: boolean;
  updatedBy?: string | null;
  updatedAt?: string | null;
};

export type UpdatePagePatch = {
  title?: string;
  icon?: string | null;
  fullWidth?: boolean;
  smallText?: boolean;
  font?: PageFont;
  cover?: string | null;
  coverPosition?: number;
  locked?: boolean;
};
export type Block = {
  id: string;
  pageId: string;
  type: string;
  content: string | null;
  position: string;
  version: number;
  /** Who wrote it last: null for a visitor of a public link, not told to guests. */
  updatedBy?: string | null;
};
export type BlockVersion = {
  id: string;
  version: number;
  updatedAt: string;
  updatedBy: string | null;
};

export type SharePermission = 'view' | 'edit';
export type ShareInfo = {
  shared: boolean;
  token?: string;
  permission?: SharePermission;
  url?: string;
};
export type SharedPage = {
  permission: SharePermission;
  page: { id: string; title: string | null };
  blocks: Block[];
};
export type SearchHit = {
  id: string;
  title: string;
  icon: string | null;
  parentId: string | null;
  databaseId?: string | null;
  kind?: 'page' | 'row';
  snippet: string;
  matchedIn: 'title' | 'body';
};
export type BacklinkItem = {
  id: string;
  title: string;
  icon: string | null;
  kind: 'link' | 'mention';
};

export const MIN_PASSWORD_LENGTH = 8;

export type AuthUser = {
  id: string;
  email: string;
  name: string;
  mustChangePassword: boolean;
  instanceAdmin: boolean;
};

function fetchMe() {
  const p = req<{ user: AuthUser; guests?: boolean; aiOff?: boolean }>('/auth/me');
  lastMe = p;
  p.catch(() => {
    if (lastMe === p) lastMe = null;
  });
  return p;
}
let lastMe: ReturnType<typeof fetchMe> | null = null;

export const api = {
  register: (email: string, password: string, name: string) =>
    req<{ accessToken: string; refreshToken: string; user: { id: string; email: string } }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password, name }),
    }),
  login: (email: string, password: string) =>
    req<{
      accessToken: string;
      refreshToken: string;
      user: AuthUser;
    }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  forgotPassword: (email: string) =>
    req<{ ok: true }>('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  resetPassword: (token: string, newPassword: string) =>
    req<{ ok: true }>('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, newPassword }),
    }),
  me: fetchMe,
  /** Who is signed in here: what the server last said, and only without that a new question. */
  whoAmI: () => lastMe ?? fetchMe(),
  /**
   * True only when the server runs with guests on (JOTBURY_GUESTS): /auth/me says so, and the last answer to it is used, so a
   * server with the flag off sees no guest requests at all. Fails when that is not known yet, which is not "off".
   */
  guestsEnabled: (): Promise<boolean> =>
    api.whoAmI().then(
      (r) => r.guests === true,
      (e: unknown) => {
        if (mayPass(e)) throw e;
        return false;
      },
    ),
  changePassword: (currentPassword: string, newPassword: string) =>
    req<{
      accessToken: string;
      refreshToken: string;
      user: AuthUser;
    }>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  workspaces: () => req<Workspace[]>('/workspaces'),
  updateWorkspace: (id: string, patch: { name?: string; icon?: string | null }) =>
    req<Workspace>(`/workspaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  getPage: (id: string, maxAgeMs?: number) => sharedRead<Page>(`/pages/${encodeURIComponent(id)}`, maxAgeMs),
  listBacklinks: (pageId: string, signal?: AbortSignal) =>
    req<{ backlinks: BacklinkItem[] }>(`/pages/${encodeURIComponent(pageId)}/backlinks`, { signal }),
  listPages: (workspaceId: string, parentId?: string | null) =>
    req<Page[]>(`/pages?workspaceId=${workspaceId}${parentId ? `&parentId=${parentId}` : ''}`),
  listAllPages: (workspaceId: string) =>
    req<Page[]>(`/pages?workspaceId=${workspaceId}&all=1`),
  searchPages: (workspaceId: string, term: string) =>
    req<Page[]>(`/pages?workspaceId=${workspaceId}&search=${encodeURIComponent(term)}`),
  search: (
    workspaceId: string,
    q: string,
    opts: {
      limit?: number;
      kind?: 'page' | 'row';
      createdBy?: string;
      teamspaceId?: string;
      editedWithinDays?: number;
      signal?: AbortSignal;
    } = {},
  ) => {
    const params = new URLSearchParams({ workspaceId, q });
    if (opts.limit != null) params.set('limit', String(opts.limit));
    if (opts.kind !== undefined) params.set('kind', opts.kind);
    if (opts.createdBy !== undefined) params.set('createdBy', opts.createdBy);
    if (opts.teamspaceId !== undefined) params.set('teamspaceId', opts.teamspaceId);
    if (opts.editedWithinDays != null) params.set('editedWithinDays', String(opts.editedWithinDays));
    return req<{ items: SearchHit[] }>(`/search?${params.toString()}`, { signal: opts.signal });
  },
  createPage: (workspaceId: string, title?: string, parentId?: string | null) =>
    req<Page>('/pages', {
      method: 'POST',
      body: JSON.stringify({ workspaceId, title, parentId: parentId ?? null }),
    }),
  updatePage: (id: string, patch: UpdatePagePatch) =>
    req<Page>(`/pages/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  /**
   * The three renames answer null when another title of the same page takes over (title-saves.ts). With `expectedTitles`
   * (TypedTitle.expected) the server refuses, with 409, to replace any other title than these.
   */
  renamePage: (id: string, title: string, expectedTitles?: string[]) =>
    rename<Page>(`/pages/${encodeURIComponent(id)}`, title, { title, expectedTitles }),
  renameRow: (pageId: string, title: string, expectedTitles?: string[]) =>
    rename<DatabaseRow>(`/rows/${encodeURIComponent(pageId)}`, title, { title, expectedTitles }),
  renameDatabase: (databaseId: string, name: string, expectedTitles?: string[]) =>
    rename<DatabaseDetail>(`/databases/${encodeURIComponent(databaseId)}`, name, { name, expectedTitles }),
  deletePage: (id: string) =>
    req<{ ok: boolean; deleted: number; deletedIds: string[] }>(`/pages/${id}`, { method: 'DELETE' }),
  blocks: (pageId: string) => req<Block[]>(`/pages/${pageId}/blocks`),
  createBlock: (pageId: string, type: string, content: string, opts?: SaveOptions) =>
    req<Block>('/blocks', { method: 'POST', body: JSON.stringify({ pageId, type, content }), ...saveInit(opts) }),
  /** `baseVersion`: the version this content goes on from. Without one the server would overwrite whatever is there. */
  updateBlock: (id: string, content: string, baseVersion: number, opts?: SaveOptions) =>
    req<Block>(`/blocks/${id}`, { method: 'PATCH', body: JSON.stringify({ content, baseVersion }), ...saveInit(opts) }),
  /** Puts a text into the history of its page, and never on the page: see kept-words.ts. Not a change that "Log out" counts. */
  keepText: async (id: string, content: string, keepAs: string, keepalive: boolean): Promise<Answer> => {
    const headers = { 'x-keep-as': keepAs, 'x-keep-only': '1' };
    try {
      await send(`/blocks/${id}`, { method: 'PATCH', body: JSON.stringify({ content, baseVersion: NO_VERSION }), keepalive, headers });
    } catch (error) {
      const kept = textKept(error);
      if (kept) return 'kept';
      // The history of a page that a guest can reach takes no links either, and the server does not say that it was that.
      const words = kept === false ? pageWithoutLinks(content) : content;
      if (words !== content) return api.keepText(id, words, keepAs, keepalive);
      if (error instanceof ApiError && REFUSED.includes(error.status)) return 'no';
      if (kept === false || !(error instanceof ApiError && [404, 409].includes(error.status))) throw error;
    }
    return 'never';
  },
  getBlockVersion: (id: string) => req<BlockVersion>(`/blocks/${id}/version`),
  deleteBlock: (id: string) => req<{ ok: boolean }>(`/blocks/${id}`, { method: 'DELETE' }),
  // Page images (v1): multipart upload -> { id, url }; the doc node stores the id only.
  uploadImage: (pageId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return upload<{ id: string; url: string }>(`/pages/${pageId}/images`, form);
  },
  uploadImageFromUrl: (pageId: string, url: string) =>
    req<{ id: string; url: string }>(`/pages/${pageId}/images/from-url`, {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  ai: (
    action: string,
    opts: { workspaceId: string; text?: string; prompt?: string; signal?: AbortSignal },
  ) =>
    req<{ text: string; action: string }>('/ai/generate', {
      method: 'POST',
      signal: opts.signal,
      body: JSON.stringify({
        workspaceId: opts.workspaceId,
        action,
        ...(opts.text !== undefined ? { text: opts.text } : {}),
        ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
      }),
    }),
  aiAskWorkspace: (opts: {
    workspaceId: string;
    question: string;
    pageId?: string;
    signal?: AbortSignal;
  }) =>
    req<{ answer: string; sources: Array<{ pageId: string; title: string }> }>('/ai/ask-workspace', {
      method: 'POST',
      signal: opts.signal,
      body: JSON.stringify({
        workspaceId: opts.workspaceId,
        question: opts.question,
        ...(opts.pageId ? { pageId: opts.pageId } : {}),
      }),
    }),
  aiTransform: (opts: {
    workspaceId: string;
    action: string;
    text: string;
    language?: string;
    tone?: string;
    signal?: AbortSignal;
  }) =>
    req<{ text: string; action: string }>('/ai/transform', {
      method: 'POST',
      signal: opts.signal,
      body: JSON.stringify({
        workspaceId: opts.workspaceId,
        action: opts.action,
        text: opts.text,
        ...(opts.language ? { language: opts.language } : {}),
        ...(opts.tone ? { tone: opts.tone } : {}),
      }),
    }),
  // Public page sharing (Notion-style). Auth: manage a page's single share link.
  getShare: (pageId: string) => req<ShareInfo>(`/pages/${pageId}/share`),
  createShare: (pageId: string, permission: SharePermission) =>
    req<ShareInfo>(`/pages/${pageId}/share`, { method: 'POST', body: JSON.stringify({ permission }) }),
  revokeShare: (pageId: string) => req<{ ok: boolean }>(`/pages/${pageId}/share`, { method: 'DELETE' }),
  // Public (no auth): open a shared page and, for edit shares, write its doc block.
  sharedPage: (token: string) => req<SharedPage>(`/share/${token}`),
  sharedUpsertBlock: (
    token: string,
    input: { blockId: string; position: string; type: string; content: string | null; baseVersion: number; writer: string },
  ) => req<Block>(`/share/${token}/blocks`, { method: 'POST', body: JSON.stringify(input) }),
  // Version history and trash.
  listVersions: (pageId: string, opts?: { cursor?: string; limit?: number }) => {
    const params = new URLSearchParams();
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return req<{
      items: Array<{
        id: string;
        createdAt: string;
        author: { id: string | null; name: string; kind: string };
        reason: string;
        titleSnapshot: string;
        sizeBytes: number;
      }>;
      nextCursor: string | null;
      canWrite: boolean;
    }>(`/pages/${pageId}/versions${qs ? `?${qs}` : ''}`);
  },
  getVersion: (pageId: string, versionId: string, opts?: { compare?: 'current' }) =>
    req<{
      id: string;
      pageId: string;
      createdAt: string;
      mergedAt: string | null;
      author: { id: string | null; name: string; kind: string };
      reason: string;
      titleSnapshot: string;
      iconSnapshot: string | null;
      content: unknown;
      diff?: Array<{ type: 'added' | 'removed' | 'changed'; text: string }>;
    }>(`/pages/${pageId}/versions/${versionId}${opts?.compare ? `?compare=${opts.compare}` : ''}`),
  restoreVersion: (pageId: string, versionId: string) =>
    req<{
      page: Page;
      block: Block;
      version: { id: string; reason: string; createdAt: string } | null;
    }>(`/pages/${pageId}/versions/${versionId}/restore`, { method: 'POST' }),
  restoreVersionAsCopy: (pageId: string, versionId: string) =>
    req<Page>(`/pages/${pageId}/versions/${versionId}/restore-as-copy`, { method: 'POST' }),
  listTrash: (workspaceId: string) =>
    req<{
      items: Array<{
        id: string;
        title: string;
        icon: string | null;
        parentId: string | null;
        deletedAt: string;
        deletedBy: string | null;
        deletedByName: string;
        descendantCount: number;
      }>;
      canRestore: boolean;
      canDeletePermanent: boolean;
    }>(`/workspaces/${workspaceId}/trash`),
  restoreFromTrash: (pageId: string) =>
    req<{ ok: boolean; restored: number; restoredIds: string[] }>(`/pages/${pageId}/restore-from-trash`, {
      method: 'POST',
    }),
  permanentDeletePage: (pageId: string) =>
    req<{ ok: boolean; deleted: number; deletedIds: string[] }>(`/pages/${pageId}/permanent`, {
      method: 'DELETE',
    }),
  // Scoped personal API tokens (JWT only).
  listTokens: (workspaceId: string) =>
    req<{
      items: Array<{
        id: string;
        workspaceId: string;
        createdBy: string;
        ownerName?: string;
        name: string;
        prefix: string;
        scopes: string[];
        expiresAt: string | null;
        lastUsedAt: string | null;
        revokedAt: string | null;
        createdAt: string;
      }>;
      isAdmin: boolean;
      role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer';
    }>(`/workspaces/${workspaceId}/tokens`),
  createToken: (
    workspaceId: string,
    input: { name: string; scopes: string[]; expiresInDays?: number; neverExpires?: boolean },
  ) =>
    req<{
      token: string;
      id: string;
      workspaceId: string;
      createdBy: string;
      name: string;
      prefix: string;
      scopes: string[];
      expiresAt: string | null;
      lastUsedAt: string | null;
      revokedAt: string | null;
      createdAt: string;
    }>(`/workspaces/${workspaceId}/tokens`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  revokeToken: (tokenId: string) =>
    req<{ ok: boolean; id: string; revokedAt: string }>(`/tokens/${tokenId}`, {
      method: 'DELETE',
    }),
  deleteAdminAccount: (id: string, confirmEmail: string) =>
    req<{ ok: boolean }>(`/admin/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ confirmEmail }),
    }),
  listAdminAccounts: () => req<AdminAccountItem[]>('/admin/accounts'),
  disableAdminAccount: (id: string) =>
    req<{ ok: boolean }>(`/admin/accounts/${encodeURIComponent(id)}/disable`, { method: 'POST' }),
  enableAdminAccount: (id: string) =>
    req<{ ok: boolean }>(`/admin/accounts/${encodeURIComponent(id)}/enable`, { method: 'POST' }),
  // Members, invites, teamspaces, and private pages (Stream S7).
  listMembers: (workspaceId: string) =>
    sharedRead<WorkspaceMemberItem[]>(`/workspaces/${encodeURIComponent(workspaceId)}/members`),
  /** The same list, up to half a minute old: for names beside a page and for mentions. */
  membersLately: (workspaceId: string) =>
    sharedRead<WorkspaceMemberItem[]>(`/workspaces/${encodeURIComponent(workspaceId)}/members`, LATELY_MS),
  updateMemberRole: (workspaceId: string, userId: string, role: WorkspaceRole) =>
    req<{ workspaceId: string; userId: string; role: WorkspaceRole }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      { method: 'PATCH', body: JSON.stringify({ role }) },
    ),
  removeMember: (workspaceId: string, userId: string) =>
    req<{ ok: boolean }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),
  leaveWorkspace: (workspaceId: string) =>
    req<{ ok: boolean }>(`/workspaces/${encodeURIComponent(workspaceId)}/leave`, { method: 'POST' }),
  listInvites: (workspaceId: string) =>
    req<PendingInvite[]>(`/workspaces/${encodeURIComponent(workspaceId)}/invites`),
  createInvite: (
    workspaceId: string,
    input: { email: string; name?: string; role?: WorkspaceRole; kind?: InviteKind },
  ) =>
    req<CreatedInvite>(`/workspaces/${encodeURIComponent(workspaceId)}/invites`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  revokeInvite: (workspaceId: string, inviteId: string) =>
    req<{ ok: boolean }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/invites/${encodeURIComponent(inviteId)}`,
      { method: 'DELETE' },
    ),
  resendInvite: (workspaceId: string, inviteId: string) =>
    req<{ ok: boolean; emailSent: boolean; emailReason?: string; link: string | null; linkWithheld?: boolean }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/invites/${encodeURIComponent(inviteId)}/resend`,
      { method: 'POST' },
    ),
  previewInvite: (token: string) =>
    req<InvitePreview>(`/invites/${encodeURIComponent(token)}/preview`),
  /** Signed in only: is this invite for the signed-in account? (match / no match, never the invite email) */
  inviteForMe: (token: string) => req<{ match: boolean }>(`/invites/${encodeURIComponent(token)}/for-me`),
  acceptInviteRegister: (input: { token: string; name: string; password: string }) =>
    req<{
      accessToken: string;
      refreshToken: string;
      /** null for a guest invite: a guest joins no workspace (the guests design). */
      workspaceId: string | null;
      role: WorkspaceRole;
      user: { id: string; email: string; name: string; mustChangePassword: boolean };
    }>('/auth/accept-invite', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  acceptInviteExisting: (token: string) =>
    req<{ workspaceId: string }>('/invites/accept', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  listTeamspaces: (workspaceId: string) =>
    req<Teamspace[]>(`/workspaces/${encodeURIComponent(workspaceId)}/teamspaces`),
  createTeamspace: (
    workspaceId: string,
    input: { name: string; icon?: string | null; defaultRole?: TeamspaceRole },
  ) =>
    req<Teamspace>(`/workspaces/${encodeURIComponent(workspaceId)}/teamspaces`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateTeamspace: (
    id: string,
    patch: { name?: string; icon?: string | null; defaultRole?: TeamspaceRole },
  ) =>
    req<Teamspace>(`/teamspaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteTeamspace: (id: string) =>
    req<{ ok: boolean }>(`/teamspaces/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listTeamspaceMembers: (id: string) =>
    req<TeamspaceMemberItem[]>(`/teamspaces/${encodeURIComponent(id)}/members`),
  upsertTeamspaceMember: (id: string, userId: string, role: TeamspaceRole) =>
    req<TeamspaceMemberItem>(`/teamspaces/${encodeURIComponent(id)}/members`, {
      method: 'POST',
      body: JSON.stringify({ userId, role }),
    }),
  removeTeamspaceMember: (id: string, userId: string) =>
    req<{ ok: boolean }>(
      `/teamspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),
  createWorkspacePage: (
    workspaceId: string,
    input: {
      title?: string;
      parentId?: string | null;
      visibility?: PageVisibility;
      teamspaceId?: string | null;
    },
  ) =>
    req<PageWithSpace>(`/workspaces/${encodeURIComponent(workspaceId)}/pages`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  moveTargets: (pageId: string) => req<MoveTargets>(`/pages/${encodeURIComponent(pageId)}/move-targets`),
  movePageSpace: (
    pageId: string,
    input: { visibility: PageVisibility; teamspaceId?: string | null },
  ) =>
    req<{ ok: boolean; moved: number; movedIds: string[]; page: PageWithSpace } & GuestsRemoved>(
      `/pages/${encodeURIComponent(pageId)}/move-space`,
      { method: 'PATCH', body: JSON.stringify(input) },
    ),
  // Workspace members, page comments, and notifications.
  listComments: (pageId: string) =>
    req<{ threads: CommentThread[]; role: WorkspaceRole }>(`/pages/${pageId}/comments`),
  createComment: (
    pageId: string,
    input: {
      body: string;
      blockId?: string | null;
      anchorQuote?: string | null;
      parentId?: string | null;
      mentions?: string[];
    },
  ) => req<CommentItem>(`/pages/${pageId}/comments`, { method: 'POST', body: JSON.stringify(input) }),
  updateComment: (id: string, body: string) =>
    req<CommentItem>(`/comments/${id}`, { method: 'PATCH', body: JSON.stringify({ body }) }),
  resolveComment: (id: string) => req<CommentItem>(`/comments/${id}/resolve`, { method: 'POST' }),
  reopenComment: (id: string) => req<CommentItem>(`/comments/${id}/reopen`, { method: 'POST' }),
  deleteComment: (id: string) => req<{ ok: boolean; id: string }>(`/comments/${id}`, { method: 'DELETE' }),
  listNotifications: (opts: { unread?: boolean; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.unread) params.set('unread', '1');
    if (opts.limit != null) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return req<{ items: NotificationItem[]; unreadCount: number; invites?: InviteNotificationItem[] }>(
      `/notifications${qs ? `?${qs}` : ''}`,
    );
  },
  acceptInviteNotification: (id: string) =>
    req<{ kind: 'workspace'; workspaceId: string } | { kind: 'guest'; pageId: string }>(
      `/notifications/${encodeURIComponent(id)}/accept`,
      { method: 'POST' },
    ),
  declineInviteNotification: (id: string) =>
    req<{ ok: true }>(`/notifications/${encodeURIComponent(id)}/decline`, { method: 'POST' }),
  markNotificationsRead: (input: { ids?: string[]; all?: boolean }) =>
    req<{ ok: boolean; updated: number }>('/notifications/read', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getNotificationPreferences: () =>
    req<NotificationPreferencesResponse>('/notification-preferences'),
  updateNotificationPreference: (kind: string, enabled: boolean) =>
    req<NotificationPreferenceKind>(`/notification-preferences/${encodeURIComponent(kind)}`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  // Admin activity log and CSV export (Stream S9).
  listAudit: (
    workspaceId: string,
    opts?: {
      cursor?: string;
      limit?: number;
      actor?: string;
      action?: string;
      targetType?: string;
      from?: string;
      to?: string;
    },
  ) => {
    const params = new URLSearchParams();
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.actor) params.set('actor', opts.actor);
    if (opts?.action) params.set('action', opts.action);
    if (opts?.targetType) params.set('targetType', opts.targetType);
    if (opts?.from) params.set('from', opts.from);
    if (opts?.to) params.set('to', opts.to);
    const qs = params.toString();
    return req<AuditListResponse>(
      `/workspaces/${encodeURIComponent(workspaceId)}/audit${qs ? `?${qs}` : ''}`,
    );
  },
  exportAuditCsv: async (
    workspaceId: string,
    opts?: {
      actor?: string;
      action?: string;
      targetType?: string;
      from?: string;
      to?: string;
    },
  ): Promise<Blob> => {
    const params = new URLSearchParams();
    if (opts?.actor) params.set('actor', opts.actor);
    if (opts?.action) params.set('action', opts.action);
    if (opts?.targetType) params.set('targetType', opts.targetType);
    if (opts?.from) params.set('from', opts.from);
    if (opts?.to) params.set('to', opts.to);
    const qs = params.toString();
    const token = getStoredToken();
    const res = await fetch(
      `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/audit/export.csv${qs ? `?${qs}` : ''}`,
      { headers: token ? { authorization: `Bearer ${token}` } : {} },
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; ref?: string };
      throw new ApiError(body.error ?? `HTTP ${res.status}`, res.status, body.ref);
    }
    return res.blob();
  },
  // Databases, views, rows, and templates (Stream S13).
  listDatabases: (workspaceId: string) =>
    req<DatabaseSummary[]>(`/workspaces/${encodeURIComponent(workspaceId)}/databases`),
  createDatabase: (
    workspaceId: string,
    input: { name: string; icon?: string | null; description?: string | null; parentId?: string | null },
    idempotencyKey?: string,
  ) =>
    req<DatabaseDetail>(`/workspaces/${encodeURIComponent(workspaceId)}/databases`, {
      method: 'POST',
      headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : undefined,
      body: JSON.stringify(input),
    }),
  getDatabase: (databaseId: string) =>
    req<DatabaseDetail>(`/databases/${encodeURIComponent(databaseId)}`),
  updateDatabase: (
    databaseId: string,
    patch: { name?: string; icon?: string | null; description?: string | null },
  ) =>
    req<DatabaseDetail>(`/databases/${encodeURIComponent(databaseId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteDatabase: (databaseId: string) =>
    req<{ ok: boolean }>(`/databases/${encodeURIComponent(databaseId)}`, { method: 'DELETE' }),
  createProperty: (
    databaseId: string,
    input: {
      name: string;
      type: PropertyType;
      config?: Record<string, unknown>;
      createBack?: boolean;
      backName?: string;
    },
  ) =>
    req<DatabaseProperty & { backProperty?: DatabaseProperty }>(
      `/databases/${encodeURIComponent(databaseId)}/properties`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  updateProperty: (
    databaseId: string,
    propId: string,
    patch: { name?: string; type?: PropertyType; config?: Record<string, unknown> },
  ) =>
    req<DatabaseProperty>(
      `/databases/${encodeURIComponent(databaseId)}/properties/${encodeURIComponent(propId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),
  deleteProperty: (databaseId: string, propId: string) =>
    req<{ ok: boolean; deletedBackId?: string }>(
      `/databases/${encodeURIComponent(databaseId)}/properties/${encodeURIComponent(propId)}`,
      { method: 'DELETE' },
    ),
  reorderProperties: (
    databaseId: string,
    input:
      | { propertyId: string; beforeId?: string | null; afterId?: string | null }
      | { orderedIds: string[] },
  ) =>
    req<{ properties: DatabaseProperty[] }>(
      `/databases/${encodeURIComponent(databaseId)}/properties/reorder`,
      { method: 'PATCH', body: JSON.stringify(input) },
    ),
  listRows: (
    databaseId: string,
    /** `ids`: only these rows, at most MAX_ROWS_BY_ID. */
    opts?: { limit?: number; cursor?: string; sort?: SortItem[]; filter?: FilterNode; search?: string; title?: string; ids?: string[] },
  ) => {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.sort && opts.sort.length > 0) params.set('sort', JSON.stringify(opts.sort));
    if (opts?.filter) params.set('filter', JSON.stringify(opts.filter));
    if (opts?.search) params.set('q', opts.search);
    if (opts?.title) params.set('title', opts.title);
    if (opts?.ids) params.set('ids', opts.ids.join(','));
    const qs = params.toString();
    return req<{ items: DatabaseRow[]; nextCursor: string | null; linkTitles: Record<string, string> }>(
      `/databases/${encodeURIComponent(databaseId)}/rows${qs ? `?${qs}` : ''}`,
    );
  },
  computeFooters: (
    databaseId: string,
    input: { viewId?: string; unsaved?: UnsavedView; footers: Record<string, FooterKind> },
  ) =>
    req<{
      values: Record<string, number | string | null>;
      rowCount: number;
      truncated?: boolean;
    }>(`/databases/${encodeURIComponent(databaseId)}/footers`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  createRow: (
    databaseId: string,
    /** `viewId`: the view the row is made in; the row gets the values its filter demands, or the `unsaved` one of this person. */
    input: { title?: string; icon?: string | null; values?: Record<string, unknown>; viewId?: string; unsaved?: UnsavedView } = {},
    idempotencyKey?: string,
  ) =>
    req<DatabaseRow>(`/databases/${encodeURIComponent(databaseId)}/rows`, {
      method: 'POST',
      headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : undefined,
      body: JSON.stringify(input),
    }),
  reorderRows: (
    databaseId: string,
    input:
      | { pageId: string; beforeId?: string | null; afterId?: string | null }
      | { orderedIds: string[] },
  ) =>
    req<{ ok: boolean; position?: string }>(
      `/databases/${encodeURIComponent(databaseId)}/rows/reorder`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  getRow: (pageId: string) =>
    req<DatabaseRow>(`/rows/${encodeURIComponent(pageId)}`),
  updateRow: (
    pageId: string,
    patch: { title?: string; icon?: string | null; values?: Record<string, unknown> },
    opts?: { keepalive: boolean },
  ) =>
    req<DatabaseRow>(`/rows/${encodeURIComponent(pageId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
      ...opts,
    }),
  deleteRow: (pageId: string) =>
    req<{ ok: boolean }>(`/rows/${encodeURIComponent(pageId)}`, { method: 'DELETE' }),
  duplicateRow: (pageId: string) =>
    req<DatabaseRow>(`/rows/${encodeURIComponent(pageId)}/duplicate`, { method: 'POST' }),
  bulkUpdateRows: (
    databaseId: string,
    input: { pageIds: string[]; values: Record<string, unknown> },
  ) =>
    req<{ updated: number; failed: Array<{ pageId: string; error: string }> }>(
      `/databases/${encodeURIComponent(databaseId)}/rows/bulk`,
      { method: 'PATCH', body: JSON.stringify(input) },
    ),
  listViews: (databaseId: string) =>
    req<DatabaseView[]>(`/databases/${encodeURIComponent(databaseId)}/views`),
  createView: (
    databaseId: string,
    input: { name: string; type: ViewType; config?: ViewConfig },
  ) =>
    req<DatabaseView>(`/databases/${encodeURIComponent(databaseId)}/views`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateView: (
    viewId: string,
    /** `merge`: only these settings; the others stay as they are stored by now. */
    patch: { merge: Omit<ViewConfig, 'v'> },
    opts?: { keepalive?: boolean },
  ) =>
    req<DatabaseView>(`/views/${encodeURIComponent(viewId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
      ...(opts?.keepalive !== undefined ? { keepalive: opts.keepalive } : {}),
    }),
  /** Null when this name is on its way already (sendTitle). */
  renameView: (viewId: string, name: string, expectedTitles?: string[]) =>
    rename<DatabaseView>(`/views/${encodeURIComponent(viewId)}`, name, { name, expectedTitles }),
  deleteView: (viewId: string) =>
    req<{ ok: boolean }>(`/views/${encodeURIComponent(viewId)}`, { method: 'DELETE' }),
  reorderViews: (
    databaseId: string,
    input:
      | { viewId: string; beforeId?: string | null; afterId?: string | null }
      | { orderedIds: string[] },
  ) =>
    req<{ views: DatabaseView[] }>(
      `/databases/${encodeURIComponent(databaseId)}/views/reorder`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  /** `sorts` is the sort the person was asked about: when the view has another one by now, nothing is changed (409). */
  removeSort: (viewId: string, input: { pageId: string; sorts: SortItem[]; unsaved?: UnsavedView } & DropSpot) =>
    req<DatabaseView>(`/views/${encodeURIComponent(viewId)}/remove-sort`, { method: 'POST', body: JSON.stringify(input) }),
  listViewRows: (
    viewId: string,
    /** `ids`: those of these rows that the view shows, at most MAX_ROWS_BY_ID. */
    opts?: { limit?: number; cursor?: string; search?: string; ids?: string[]; from?: string; to?: string; undated?: boolean },
    /** The filter and the sorts that this person has not saved. They go in the body: a filter holds what is in the cells. */
    unsaved?: UnsavedView | null,
  ) => {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.search) params.set('q', opts.search);
    if (opts?.ids) params.set('ids', opts.ids.join(','));
    // A calendar or a timeline: the rows of these days, or those without a date.
    if (opts?.from) params.set('from', opts.from);
    if (opts?.to) params.set('to', opts.to);
    if (opts?.undated) params.set('undated', '1');
    if (unsaved) {
      return req<ViewRowsResponse>(`/views/${encodeURIComponent(viewId)}/rows`, {
        method: 'POST',
        body: JSON.stringify({ ...Object.fromEntries(params), unsaved }),
      });
    }
    const qs = params.toString();
    return req<ViewRowsResponse>(
      `/views/${encodeURIComponent(viewId)}/rows${qs ? `?${qs}` : ''}`,
    );
  },
  // CSV export/import and formula validation (Stream S6).
  exportDatabaseCsv: async (databaseId: string): Promise<Blob> => {
    const token = getStoredToken();
    const res = await fetch(`${BASE}/databases/${encodeURIComponent(databaseId)}/export.csv`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; ref?: string };
      throw new ApiError(body.error ?? `HTTP ${res.status}`, res.status, body.ref);
    }
    return res.blob();
  },
  csvImportDryRun: (databaseId: string, csvText: string) =>
    req<CsvImportDryRunResponse>(
      `/databases/${encodeURIComponent(databaseId)}/import.csv?dryRun=1`,
      { method: 'POST', headers: { 'content-type': 'text/csv' }, body: csvText },
    ),
  csvImport: (
    databaseId: string,
    mapping: Record<string, string | null>,
    csvText: string,
  ) =>
    req<CsvImportResultResponse>(`/databases/${encodeURIComponent(databaseId)}/import.csv`, {
      method: 'POST',
      body: JSON.stringify({ mapping, csv: csvText }),
    }),
  validateFormula: (
    databaseId: string,
    input: { expression: string; rowId?: string },
  ) =>
    req<FormulaValidateResponse>(
      `/databases/${encodeURIComponent(databaseId)}/formula/validate`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  listTemplates: () => req<TemplateListItem[]>('/templates'),
  getTemplate: (templateId: string) =>
    req<TemplateDetail>(`/templates/${encodeURIComponent(templateId)}`),
  instantiateTemplate: (
    workspaceId: string,
    templateId: string,
    input: { includeSamples?: boolean; parentId?: string | null },
    idempotencyKey: string,
  ) =>
    req<InstantiateTemplateResponse>(
      `/workspaces/${encodeURIComponent(workspaceId)}/templates/${encodeURIComponent(templateId)}/instantiate`,
      {
        method: 'POST',
        headers: { 'idempotency-key': idempotencyKey },
        body: JSON.stringify(input),
      },
    ),
  // Sidebar and page tools (Stream S18).
  listFavorites: (workspaceId: string) =>
    req<{ items: FavoritePageItem[] }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/favorites`,
    ),
  addFavorite: (pageId: string) =>
    req<FavoritePageItem>(`/pages/${encodeURIComponent(pageId)}/favorite`, {
      method: 'POST',
    }),
  removeFavorite: (pageId: string) =>
    req<{ ok: boolean; removed: boolean }>(
      `/pages/${encodeURIComponent(pageId)}/favorite`,
      { method: 'DELETE' },
    ),
  reorderFavorite: (
    pageId: string,
    input: { position?: string; beforeId?: string | null; afterId?: string | null },
  ) =>
    req<{ pageId: string; workspaceId: string; position: string; createdAt: string }>(
      `/pages/${encodeURIComponent(pageId)}/favorite`,
      { method: 'PATCH', body: JSON.stringify(input) },
    ),
  duplicatePage: (pageId: string, idempotencyKey?: string) =>
    req<DuplicatePageResponse>(`/pages/${encodeURIComponent(pageId)}/duplicate`, {
      method: 'POST',
      headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : undefined,
    }),
  getPageAncestors: (pageId: string) =>
    req<PageAncestorsResponse>(`/pages/${encodeURIComponent(pageId)}/ancestors`),
  recordPageVisit: (pageId: string) =>
    req<{ ok: boolean; pageId: string; lastVisitedAt: string }>(
      `/pages/${encodeURIComponent(pageId)}/visit`,
      { method: 'POST' },
    ),
  listRecentPages: (workspaceId: string, limit = 20) =>
    req<{ items: RecentPageItem[] }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/recent?limit=${encodeURIComponent(String(limit))}`,
    ),
  movePage: (
    pageId: string,
    input: {
      parentId?: string | null;
      position?: string;
      beforeId?: string | null;
      afterId?: string | null;
    },
  ) =>
    req<PageWithSpace>(`/pages/${encodeURIComponent(pageId)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  // Connections and page suggestions (Stream S16).
  listConnections: (workspaceId: string) =>
    req<{ items: ConnectionItem[] }>(`/workspaces/${encodeURIComponent(workspaceId)}/connections`),
  createConnection: (
    workspaceId: string,
    input: {
      name: string;
      kind: ConnectionKind;
      level?: ConnectionLevel;
      scope?: ConnectionScope;
      pageIds?: string[];
      readsUntrustedContent?: boolean;
      enabled?: boolean;
    },
  ) =>
    req<CreatedConnection>(`/workspaces/${encodeURIComponent(workspaceId)}/connections`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateConnection: (
    connectionId: string,
    patch: {
      name?: string;
      level?: ConnectionLevel;
      scope?: ConnectionScope;
      pageIds?: string[];
      readsUntrustedContent?: boolean;
      enabled?: boolean;
    },
  ) =>
    req<ConnectionItem>(`/connections/${encodeURIComponent(connectionId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  revokeConnection: (connectionId: string) =>
    req<{ ok: true; id: string; revokedAt: string }>(
      `/connections/${encodeURIComponent(connectionId)}`,
      { method: 'DELETE' },
    ),
  rotateConnection: (connectionId: string) =>
    req<CreatedConnection>(`/connections/${encodeURIComponent(connectionId)}/rotate`, {
      method: 'POST',
    }),
  listConnectionActivity: (
    connectionId: string,
    opts?: { limit?: number; cursor?: string },
  ) => {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    const qs = params.toString();
    return req<{ items: ConnectionActivityItem[]; nextCursor: string | null }>(
      `/connections/${encodeURIComponent(connectionId)}/activity${qs ? `?${qs}` : ''}`,
    );
  },
  listPageSuggestions: (pageId: string, status?: SuggestionStatus) => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return req<{ items: PageSuggestionItem[]; canReview: boolean }>(
      `/pages/${encodeURIComponent(pageId)}/suggestions${qs}`,
    );
  },
  acceptSuggestion: (suggestionId: string) =>
    req<{ suggestion: PageSuggestionItem; block: Block }>(
      `/suggestions/${encodeURIComponent(suggestionId)}/accept`,
      { method: 'POST' },
    ),
  rejectSuggestion: (suggestionId: string) =>
    req<{ suggestion: PageSuggestionItem }>(
      `/suggestions/${encodeURIComponent(suggestionId)}/reject`,
      { method: 'POST' },
    ),
  // Page sharing popover (2026-11-20): page-level access state, per-user grants,
  // and the public share link (permission, expiry, indexing).
  getPageAccess: (pageId: string) =>
    req<PageAccessResponse>(`/pages/${encodeURIComponent(pageId)}/access`),
  grantPageAccess: (pageId: string, input: { userId: string; role: PageGrantRole }) =>
    req<PageGrant>(`/pages/${encodeURIComponent(pageId)}/access/grants`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  // Guests (behind JOTBURY_GUESTS on the server). sharedPages resolves null when guests are off (404).
  sharedPages: async (): Promise<SharedGroup[] | null> => {
    try {
      return (await req<{ groups: SharedGroup[] }>('/me/shared-pages')).groups;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },
  inviteGuest: (pageId: string, input: { email: string; role: PageGrantRole }) =>
    req<{ kind: 'added' | 'invited'; role: PageGrantRole; emailSent: boolean }>(
      `/pages/${encodeURIComponent(pageId)}/guests`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  listGuests: (workspaceId: string) =>
    req<{ guests: GuestRosterEntry[] }>(`/workspaces/${encodeURIComponent(workspaceId)}/guests`),
  removeGuest: (workspaceId: string, userId: string) =>
    req<{ ok: boolean; removed: boolean }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/guests/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),
  guestPage: (pageId: string) => req<GuestPage>(`/pages/${encodeURIComponent(pageId)}`),
  guestComments: (pageId: string) =>
    req<
      Array<{
        id: string;
        body: string;
        author: { name: string };
        createdAt: string;
        deleted: boolean;
        replies: Array<{ id: string; body: string; author: { name: string }; createdAt: string; deleted: boolean }>;
      }>
    >(`/pages/${encodeURIComponent(pageId)}/comments`),
  guestAddComment: (pageId: string, body: string) =>
    req<{ id: string }>(`/pages/${encodeURIComponent(pageId)}/comments`, { method: 'POST', body: JSON.stringify({ body }) }),
  acceptGuestInvite: (token: string) =>
    req<{ pageId: string }>('/guest-invites/accept', { method: 'POST', body: JSON.stringify({ token }) }),
  revokePageGrant: (pageId: string, userId: string) =>
    req<{ ok: boolean }>(
      `/pages/${encodeURIComponent(pageId)}/access/grants/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),
  updateShare: (
    pageId: string,
    patch: { permission?: SharePermission; expiresAt?: string | null; allowIndexing?: boolean },
  ) =>
    req<PageShareLink>(`/pages/${encodeURIComponent(pageId)}/share`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  notionImport: (ws: string) =>
    req<NotionImportStatus>(`/workspaces/${encodeURIComponent(ws)}/notion-import`),
  notionImportConnect: (ws: string, key: string) =>
    req<NotionImportStatus>(`/workspaces/${encodeURIComponent(ws)}/notion-import`, {
      method: 'POST',
      body: JSON.stringify({ key }),
    }),
  notionImportRead: (ws: string, job: string, ids: string[]) =>
    req<NotionImportStatus>(`/workspaces/${encodeURIComponent(ws)}/notion-import/read`, {
      method: 'POST',
      body: JSON.stringify({ job, ids }),
    }),
  notionImportStart: (ws: string, job: string) =>
    req<NotionImportStatus>(`/workspaces/${encodeURIComponent(ws)}/notion-import/start`, {
      method: 'POST',
      body: JSON.stringify({ job }),
    }),
  notionImportStop: (ws: string, job: string) =>
    req<NotionImportStatus>(
      `/workspaces/${encodeURIComponent(ws)}/notion-import?job=${encodeURIComponent(job)}`,
      { method: 'DELETE' },
    ),
};

export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer';
export type TeamspaceRole = 'owner' | 'editor' | 'commenter' | 'viewer';
export type PageVisibility = 'workspace' | 'teamspace' | 'private';

export type WorkspaceWithRole = Workspace & { role?: WorkspaceRole };
export type PageWithSpace = Page & {
  visibility?: PageVisibility;
  teamspaceId?: string | null;
  createdBy?: string | null;
  /** The server accepts moving this page to another space from the signed-in user (absent on a page just created). */
  canMoveSpace?: boolean;
  /** Likewise for moving it inside its space, and for putting other pages under it. */
  canMoveTree?: boolean;
  /** True when the caller cannot read the parent page, so the sidebar lists this page at the top level. */
  parentHidden?: boolean;
  /** True for a private page that has at least one grant visible to the caller. */
  shared?: boolean;
};

/** The spaces a page can be moved to by the signed-in user. */
export type MoveTargets = {
  workspace: boolean;
  private: boolean;
  teamspaceIds: string[];
  /** Only for someone who may make it private: who loses the page or its sub-pages then. Guests by name, open invites by masked address. */
  losesAccess?: LosesAccess;
};
export type LosesAccess = { guests: string[]; invites: string[] };

/** How many people a move has taken access away from. Only a move to private does. */
export type GuestsRemoved = { guestsRemoved: number; invitesRemoved: number };

export type WorkspaceMemberItem = {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: string;
  user: { id: string; name: string; email: string };
};

export type InviteKind = 'workspace' | 'account' | 'guest';

export type PendingInvite = {
  id: string;
  email: string;
  name: string | null;
  role: WorkspaceRole;
  kind?: InviteKind;
  expiresAt: string;
  createdAt: string;
  link: string | null;
  invitePath: string | null;
  /** True when the server keeps the link out of the reply: a new address is only ever emailed it. */
  linkWithheld?: boolean;
  /** 'declined' when the invitee declined it from their notifications (gap 9); the link is dead. */
  status?: 'pending' | 'declined';
};

export type CreatedInvite = PendingInvite & {
  token?: string;
  emailSent: boolean;
  emailReason?: string;
};

export type InvitePreview = {
  kind?: InviteKind;
  workspaceName: string;
  role: WorkspaceRole;
  maskedEmail: string;
  name: string | null;
  expiresAt: string;
};

export type Teamspace = {
  id: string;
  workspaceId: string;
  name: string;
  icon: string | null;
  defaultRole: TeamspaceRole;
  isDefault: boolean;
  createdBy: string;
  createdAt: string;
  memberCount: number;
  myRole: TeamspaceRole | null;
};

export type TeamspaceMemberItem = {
  teamspaceId: string;
  userId: string;
  role: TeamspaceRole;
  user: { id: string; name: string; email: string };
};

export type CommentUser = { id: string; name: string };
export type CommentItem = {
  id: string;
  workspaceId: string;
  pageId: string;
  blockId: string | null;
  anchorQuote: string | null;
  parentId: string | null;
  author: CommentUser;
  body: string;
  mentions: CommentUser[];
  resolvedAt: string | null;
  resolvedBy: CommentUser | null;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  deleted: boolean;
};
export type CommentThread = CommentItem & { replies: CommentItem[] };
/** A pending invite shown in the invitee's notifications, with Accept and Decline (gap 9). */
export type InviteNotificationItem = {
  id: string;
  kind: 'workspace' | 'guest';
  workspaceName: string;
  role: string;
  pageTitle: string | null;
  inviter: { name: string | null };
  createdAt: string;
};

export type NotificationItem = {
  id: string;
  workspaceId: string;
  kind: 'mention' | 'reply' | 'doc_mention';
  commentId: string | null;
  pageId: string;
  pageTitle: string;
  actor: CommentUser;
  createdAt: string;
  readAt: string | null;
};

export type AuditItem = {
  id: string;
  workspaceId: string | null;
  actorUserId: string | null;
  actorName?: string | null;
  actorKind: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip?: string | null;
  requestId: string | null;
  meta: Record<string, unknown>;
  createdAt: string;
};

export type AuditListResponse = {
  items: AuditItem[];
  nextBefore: string | null;
  nextCursor: string | null;
};

export type DatabaseSummary = {
  id: string;
  workspaceId: string;
  pageId: string;
  name: string;
  icon: string | null;
  description: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DatabaseProperty = {
  id: string;
  databaseId: string;
  workspaceId: string;
  name: string;
  type: PropertyType;
  config: Record<string, unknown>;
  position: string;
  createdAt: string;
};

export type DatabaseDetail = DatabaseSummary & {
  properties: DatabaseProperty[];
  /** "Lock database": properties and views cannot change until unlocked. */
  locked?: boolean;
  canWrite: boolean;
};

export type DatabaseRow = {
  id: string;
  databaseId: string;
  workspaceId: string;
  title: string;
  icon: string | null;
  position: string;
  createdBy: string | null;
  createdAt: string;
  updatedBy: string | null;
  updatedAt: string;
  values: Record<string, unknown>;
};

export type DatabaseView = {
  id: string;
  databaseId: string;
  workspaceId: string;
  name: string;
  type: ViewType;
  config: ViewConfig;
  position: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};
export type CsvImportDryRunResponse = {
  dryRun: true;
  columns: string[];
  suggestions: { column: string; suggestedType: PropertyType }[];
  rows: string[][];
  totalRows: number;
};
export type CsvImportResultResponse = {
  dryRun: false;
  imported: number;
  newProperties: number;
  newOptions: number;
  errors: { line: number; column?: string; property?: string; error: string }[];
};
export type FormulaValidateResponse = {
  ok: boolean;
  resultType?: string;
  preview?: unknown;
  error?: string;
  position?: number;
};

export type ViewGroupHeader = {
  key: string | null;
  label: string;
  color?: string;
  group?: string;
  count: number;
};

export type ViewRowsResponse = {
  view: DatabaseView;
  items: DatabaseRow[];
  nextCursor: string | null;
  groups: ViewGroupHeader[] | null;
  /** Titles of the rows the relation cells of `items` link to, by row id. */
  linkTitles: Record<string, string>;
  /** Asked for the rows without a date: how many there are in all. */
  total: number | null;
};

export type TemplateListItem = {
  id: string;
  name: string;
  description: string;
  icon: string;
  category: TemplateCategory;
  version: number;
  databaseCount: number;
};

export type TemplateDetail = {
  id: string;
  name: string;
  description: string;
  icon: string;
  category: TemplateCategory;
  version: number;
  databases: Array<{
    key: string;
    name: string;
    icon: string | null;
    description: string | null;
    properties: Array<{ key: string; name: string; type: PropertyType }>;
    views: Array<{ key: string; name: string; type: ViewType }>;
  }>;
  relations: Array<{
    from: { db: string; prop: string; name: string };
    to: { db: string; prop: string; name: string };
  }>;
  rollups: Array<{
    db: string;
    key: string;
    name: string;
    fn: string;
  }>;
  sampleRowCount: number;
};

export type InstantiateTemplateResponse = {
  databases: Array<{
    key: string;
    id: string;
    pageId: string;
    name: string;
    viewIds: string[];
  }>;
};

export type FavoritePageItem = {
  pageId: string;
  workspaceId: string;
  position: string;
  createdAt: string;
  title: string;
  icon: string | null;
  parentId: string | null;
  visibility: PageVisibility;
  teamspaceId: string | null;
};

export type BreadcrumbAncestorItem = {
  id: string | null;
  title: string;
  icon: string | null;
  restricted: boolean;
};

export type PageAncestorsResponse = {
  pageId: string;
  current: { id: string; title: string; icon: string | null };
  ancestors: BreadcrumbAncestorItem[];
};

export type RecentPageItem = {
  pageId: string;
  title: string;
  icon: string | null;
  parentId: string | null;
  visibility: PageVisibility;
  teamspaceId: string | null;
  lastVisitedAt: string;
};

export type DuplicatePageResponse = {
  page: PageWithSpace;
  pageCount: number;
  blockCount: number;
};

export type ConnectionKind = 'n8n' | 'custom' | 'ai_agent';
export type ConnectionLevel = 'read' | 'comment' | 'suggest' | 'edit';
export type ConnectionScope = 'workspace' | 'pages';
export type SuggestionStatus = 'pending' | 'accepted' | 'rejected';

export type ConnectionItem = {
  id: string;
  workspaceId: string;
  name: string;
  kind: ConnectionKind;
  level: ConnectionLevel;
  effectiveLevel: ConnectionLevel;
  scope: ConnectionScope;
  pageIds: string[];
  readsUntrustedContent: boolean;
  createdBy: string;
  creatorName?: string;
  tokenId: string;
  tokenPrefix: string;
  enabled: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
  hookPath: string;
};

export type CreatedConnection = ConnectionItem & {
  token: string;
  signingSecret: string;
};

export type ConnectionActivityItem = {
  id: string;
  workspaceId: string | null;
  actorUserId: string | null;
  actorKind: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip?: string | null;
  requestId: string | null;
  meta: Record<string, unknown>;
  createdAt: string;
};

export type PageSuggestionItem = {
  id: string;
  workspaceId: string;
  pageId: string;
  connectionId: string;
  connectionName?: string;
  proposedContent: unknown;
  summary: string | null;
  status: SuggestionStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
};

// Page sharing popover (2026-11-20) — page-level access and share link state.
export type PageGrantRole = 'viewer' | 'commenter' | 'editor';

export type PageGrant = {
  userId: string;
  name: string;
  email: string;
  role: PageGrantRole;
  /** Guests (behind JOTBURY_GUESTS): the grantee is not a member of the workspace. */
  guest?: boolean;
};

export type GuestRosterEntry = {
  userId: string;
  name: string;
  email: string;
  pages: Array<{ id: string; title: string; role: PageGrantRole }>;
};

/** The page as a guest sees it (allow-listed fields only). */
export type GuestPage = {
  id: string;
  title: string;
  icon: string | null;
  cover: string | null;
  fullWidth: boolean;
  smallText: boolean;
  font: string;
  locked: boolean;
  role: PageGrantRole;
};

export type PageShareLink = {
  token: string;
  permission: SharePermission;
  expiresAt: string | null;
  allowIndexing: boolean;
};

export type PageAccessResponse = {
  link: PageShareLink | null;
  grants: PageGrant[];
  visibility: PageVisibility;
  teamspaceId: string | null;
  canManage: boolean;
  /** A private row whose table is shared: whoever has access to the table has it to the row. */
  sharedThroughTable?: boolean;
};

export type NotificationPreferenceKind = {
  kind: string;
  label: string;
  description: string;
  enabled: boolean;
};

export type NotificationPreferenceSecurityKind = {
  kind: string;
  label: string;
};

export type NotificationPreferencesResponse = {
  kinds: NotificationPreferenceKind[];
  security: NotificationPreferenceSecurityKind[];
};

export type AdminAccountItem = {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  disabled: boolean;
  workspaceCount: number;
  soleOwnerOf: string[];
  isInstanceAdmin: boolean;
};

async function downloadWithAuth(path: string, fallbackFilename: string): Promise<void> {
  const token = getStoredToken();
  const res = await fetch(`${BASE}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(body.error ?? `HTTP ${res.status}`, res.status);
  }
  const blob = await res.blob();
  const disp = res.headers.get('content-disposition') ?? '';
  const utf8Match = disp.match(/filename\*=UTF-8''([^;]+)/i);
  const asciiMatch = disp.match(/filename="([^"]+)"/i);
  let filename = fallbackFilename;
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1]);
    } catch {
      filename = fallbackFilename;
    }
  } else if (asciiMatch?.[1]) {
    filename = asciiMatch[1];
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadStoredFile(fileId: string, fallbackFilename: string): Promise<void> {
  return downloadWithAuth(`/files/${encodeURIComponent(fileId)}`, fallbackFilename);
}

export const ioApi = {
  exportPage: (pageId: string, format: 'md' | 'html', title?: string | null) =>
    downloadWithAuth(
      `/pages/${encodeURIComponent(pageId)}/export?format=${format}`,
      `${(title ?? 'Untitled').trim() || 'Untitled'}.${format}`,
    ),
  exportWorkspaceZip: (workspaceId: string, workspaceName?: string) =>
    downloadWithAuth(
      `/workspaces/${encodeURIComponent(workspaceId)}/export.zip`,
      `${(workspaceName ?? 'workspace').trim() || 'workspace'}.zip`,
    ),
};

// Stream S4: files (video/audio/generic file) & link-preview client helpers.
export type UploadedFileKind = 'video' | 'audio' | 'file';

export type UploadedFileInfo = {
  id: string;
  url?: string;
  kind: UploadedFileKind;
  originalName: string;
  mime: string;
  ext: string;
  sizeBytes: number;
};

export type LinkPreviewInfo = {
  url: string;
  title: string;
  description: string;
  image: string;
  siteName: string;
  favicon: string;
  cached: boolean;
};

export function uploadFileWithProgress(
  pageId: string,
  file: File,
  kind?: UploadedFileKind,
  onProgress?: (percent: number) => void,
): Promise<UploadedFileInfo> {
  // XHR (not fetch) for upload progress. On a first 401 the session is renewed like req() and the upload is sent once
  // more with a NEW request and freshly built form data, under the renewed token of the same session.
  const send = (retryToken?: string): Promise<UploadedFileInfo> => new Promise((resolve, reject) => {
    const form = new FormData();
    if (kind) form.append('kind', kind);
    form.append('file', file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${BASE}/pages/${encodeURIComponent(pageId)}/files`);
    const token = retryToken ?? getStoredToken();
    if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
      } catch {
        body = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as unknown as UploadedFileInfo);
        return;
      }
      if (xhr.status === 401 && token && !retryToken) {
        const refused = new ApiError(typeof body.error === 'string' ? body.error : 'HTTP 401', 401);
        void refreshSession(token).then(
          (renewed) => (renewed ? send(renewed).then(resolve, reject) : reject(refused)),
          () => reject(refused),
        );
        return;
      }
      reject(
        new ApiError(
          typeof body.error === 'string' ? body.error : `HTTP ${xhr.status}`,
          xhr.status,
          typeof body.ref === 'string' ? body.ref : undefined,
        ),
      );
    };
    xhr.onerror = () => reject(new ApiError('Network error during file upload', 0));
    xhr.onabort = () => reject(new ApiError('Upload cancelled', 0));
    xhr.send(form);
  });
  return send();
}

export async function getFileMeta(
  fileId: string,
  publicToken?: string | null,
): Promise<UploadedFileInfo> {
  if (publicToken) {
    const res = await fetch(
      `${BASE}/p/${encodeURIComponent(publicToken)}/files/${encodeURIComponent(fileId)}/meta`,
    );
    if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status);
    return (await res.json()) as UploadedFileInfo;
  }
  return req<UploadedFileInfo>(`/files/${encodeURIComponent(fileId)}/meta`);
}

export async function fetchLinkPreview(
  workspaceId: string,
  url: string,
): Promise<LinkPreviewInfo> {
  return req<LinkPreviewInfo>('/link-preview', {
    method: 'POST',
    body: JSON.stringify({ workspaceId, url }),
  });
}

export async function getPageWorkspaceId(pageId: string): Promise<string> {
  return (await api.getPage(pageId, LATELY_MS)).workspaceId;
}

export async function getFileStreamUrl(
  fileId: string,
): Promise<{ url: string; expiresAt: string }> {
  return req<{ url: string; expiresAt: string }>(
    `/files/${encodeURIComponent(fileId)}/stream-url`,
    { method: 'POST' },
  );
}
