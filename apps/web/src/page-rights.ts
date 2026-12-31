import type { GuestsRemoved, LosesAccess, PageAccessResponse, PageWithSpace } from './api.ts';

/*
 * What "Move to" offers. The server decides and says so on every page it lists: canMoveSpace (the page may leave its
 * space) and canMoveTree (it may be moved inside its space, and take sub-pages). A page just created here has neither
 * flag yet and counts as movable: its creator may move it.
 */

/** The pages that can take `page` as a sub-page: same space, not the page itself, its parent or anything under it. */
export function moveParents(page: PageWithSpace, pages: PageWithSpace[]): PageWithSpace[] {
  if (page.canMoveTree === false) return [];
  const children = new Map<string | null, string[]>();
  for (const p of pages) {
    const siblings = children.get(p.parentId);
    if (siblings) siblings.push(p.id);
    else children.set(p.parentId, [p.id]);
  }
  const own = new Set([page.id]);
  for (const id of own) for (const child of children.get(id) ?? []) own.add(child);
  return pages.filter(
    (p) =>
      p.canMoveTree !== false &&
      !own.has(p.id) &&
      p.id !== page.parentId &&
      p.visibility === page.visibility &&
      (p.teamspaceId ?? null) === (page.teamspaceId ?? null),
  );
}

/** Splits the sidebar page list into top-level pages and children by parent id; pages with a hidden parent go to top level. */
export function sidebarTree(pages: PageWithSpace[]): { roots: PageWithSpace[]; byParent: Record<string, PageWithSpace[]> } {
  const roots: PageWithSpace[] = [];
  const byParent: Record<string, PageWithSpace[]> = {};
  for (const p of pages) {
    if (p.parentId === null || p.parentHidden) {
      roots.push(p);
    } else {
      (byParent[p.parentId] ??= []).push(p);
    }
  }
  return { roots, byParent };
}

/** Splits private root pages into those shared with someone and those visible only to the caller. */
export function privateSections(rootPages: PageWithSpace[]): { shared: PageWithSpace[]; private: PageWithSpace[] } {
  const shared: PageWithSpace[] = [];
  const priv: PageWithSpace[] = [];
  for (const p of rootPages) {
    if (p.visibility !== 'private') continue;
    if (p.shared) shared.push(p);
    else priv.push(p);
  }
  return { shared, private: priv };
}

/** The sentence at the bottom of the share window. An invite counts once it is accepted, as it does in the sidebar. */
export function shareContextText(
  access: Pick<PageAccessResponse, 'visibility' | 'canManage' | 'grants' | 'sharedThroughTable'>,
  workspaceName: string,
  teamspaceName: string | null,
): string {
  if (access.visibility === 'workspace') {
    return `Everyone in ${workspaceName}`;
  }
  if (access.visibility === 'teamspace') {
    return teamspaceName ?? 'Team space';
  }
  if (access.sharedThroughTable) {
    return 'Shared with everyone who has access to the table';
  }
  if (!access.canManage) {
    return 'Shared with you';
  }
  const count = access.grants.length;
  if (count === 0) {
    return 'Private. Only you can open it.';
  }
  return `Shared with ${count} ${count === 1 ? 'person' : 'people'}. Private again when nobody is left.`;
}

/** Whether to offer "Move to" for a page: only when at least one move would be accepted. */
export function canOfferMove(page: PageWithSpace, pages: PageWithSpace[]): boolean {
  return page.canMoveSpace !== false || moveParents(page, pages).length > 0;
}

/** Why a move failed. A refusal (403) carries only the word "forbidden", so the caller's own sentence is shown. */
export function moveErrorText(e: unknown, fallback: string): string {
  return e instanceof Error && (e as { status?: number }).status !== 403 ? e.message : fallback;
}

const counted = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Said before a page is made private, when that takes it away from guests or withdraws open invites; null when it does not. */
export function losesAccessText({ guests, invites }: LosesAccess): string | null {
  const said = [
    ...(guests.length > 0
      ? [`${counted(guests.length, 'guest')} will lose access to this page and its sub-pages: ${guests.join(', ')}.`]
      : []),
    ...(invites.length > 0
      ? [`${counted(invites.length, 'open invite')} to this page and its sub-pages will be withdrawn: ${invites.join(', ')}.`]
      : []),
  ];
  return said.length > 0 ? [...said, 'To let them back in, invite them again.'].join(' ') : null;
}

/** Said after it, when somebody was added or removed meanwhile and the numbers shown before were not right; null when they were. */
export function otherGuestsRemovedText(shown: LosesAccess, removed: Partial<GuestsRemoved>): string | null {
  const { guestsRemoved = 0, invitesRemoved = 0 } = removed; // a server from before this rule removes nobody and says nothing
  if (shown.guests.length === guestsRemoved && shown.invites.length === invitesRemoved) return null;
  return (
    'The page is private now. Its guests had changed in the meantime: ' +
    `${counted(guestsRemoved, 'guest')} lost access, ${counted(invitesRemoved, 'open invite')} withdrawn.`
  );
}
