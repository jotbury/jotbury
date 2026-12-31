// Guests (the guests design): pure helpers for the web share box, members panel and guest app.
// The server is the authority; these only decide what the UI offers.

/** A page grant role (the same three values as the API's page_permissions.role). */
export type PageGrantRole = 'viewer' | 'commenter' | 'editor';

export interface SharedPage {
  id: string;
  title: string;
  icon: string | null;
  role: PageGrantRole;
}

export interface SharedGroup {
  workspaceName: string;
  pages: SharedPage[];
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The typed text is an email that is not a member of the workspace, and guests are on: the share box offers to
 * invite it as a guest. Members are always invited through the member path.
 */
export function guestInviteTarget(
  text: string,
  members: ReadonlyArray<{ user: { email: string } }>,
  guestsOn: boolean,
): { email: string } | null {
  if (!guestsOn) return null;
  const email = text.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return null;
  if (members.some((m) => m.user.email.trim().toLowerCase() === email)) return null;
  return { email };
}

/** A guest invite never sends a default role: Invite stays disabled until one is picked. */
export function canSubmitGuestInvite(role: PageGrantRole | '', busy: boolean): boolean {
  return role !== '' && !busy;
}

const LABELS: Record<PageGrantRole, string> = { viewer: 'Can view', commenter: 'Can comment', editor: 'Can edit' };

export function guestRoleLabel(role: PageGrantRole): string {
  return LABELS[role];
}

/** Someone who is a member nowhere but holds shared pages gets the guest app; null (guests off) never does. */
export function isGuestOnlyApp(workspaceCount: number, groups: SharedGroup[] | null): boolean {
  return workspaceCount === 0 && groups !== null && groups.some((g) => g.pages.length > 0);
}

/**
 * Someone who is a member of a workspace can also be a guest of another (section 1). Their normal app offers the
 * "Shared with me" list whenever they hold shared pages; null (guests off) or an empty list offers nothing.
 */
export function hasSharedPages(groups: SharedGroup[] | null): groups is SharedGroup[] {
  return groups !== null && groups.some((g) => g.pages.length > 0);
}

/**
 * For a member: the shared (guest) page a `?page=<id>` link names, which opens in the guest view. A member's own
 * pages are never in the shared list (a member of a workspace is not its guest), so any other id is ignored.
 */
export function memberGuestPageId(groups: SharedGroup[] | null, search: string): string | null {
  const wanted = new URLSearchParams(search).get('page');
  if (wanted === null || groups === null) return null;
  return groups.some((g) => g.pages.some((p) => p.id === wanted)) ? wanted : null;
}

export function sharedPagesList(groups: SharedGroup[]) {
  return groups.map((g) => ({
    workspaceName: g.workspaceName,
    items: g.pages.map((p) => ({ id: p.id, label: p.title || 'Untitled', icon: p.icon, role: p.role })),
  }));
}

/**
 * The page the guest app opens first: the one named by the share mail's `?page=<id>` link when it is in the list,
 * else the first shared page. An id the guest was not given is ignored (the list is the authority).
 */
export function initialSharedPageId(list: ReturnType<typeof sharedPagesList>, search: string): string | null {
  const ids = list.flatMap((g) => g.items.map((i) => i.id));
  const wanted = new URLSearchParams(search).get('page');
  return wanted !== null && ids.includes(wanted) ? wanted : (ids[0] ?? null);
}

/**
 * The replies to render under a guest comment. Only a thread root has them: the guest API sends a reply without a
 * `replies` field, so a reply renders none.
 */
export function guestCommentReplies<T>(c: { id: string; replies?: T[] }, root: boolean): T[] {
  return root ? (c.replies ?? []) : [];
}

// "/" menu items a guest can never complete: they create pages or databases, link or mention member-only pages,
// upload (images, video, audio, files) or call AI, all of which the server refuses for guests.
const GUEST_BLOCKED_SLASH_ITEMS: ReadonlySet<string> = new Set([
  'askAi',
  'ai-improve',
  'ai-fix',
  'ai-simplify',
  'page',
  'pageLink',
  'image',
  'video',
  'audio',
  'fileBlock',
  'databaseTableView',
  'databaseBoardView',
  'databaseLinked',
]);

// These put a page link or a database on the page, which the server refuses from everybody where a guest can reach the page.
const LINKING_SLASH_ITEMS: ReadonlySet<string> = new Set(['page', 'pageLink', 'database']);

/** Whether the "/" menu offers this item: for guests, and on a page that takes no links, only what the server accepts. */
export function slashItemAllowed(id: string, guest: boolean, linksRefused = false): boolean {
  return !(guest && GUEST_BLOCKED_SLASH_ITEMS.has(id)) && !(linksRefused && LINKING_SLASH_ITEMS.has(id));
}
