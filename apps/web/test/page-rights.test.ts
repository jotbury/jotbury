import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PageWithSpace } from '../src/api.ts';
import {
  canOfferMove,
  losesAccessText,
  moveErrorText,
  moveParents,
  otherGuestsRemovedText,
  privateSections,
  shareContextText,
  sidebarTree,
} from '../src/page-rights.ts';

/** A page as the server lists it for someone who may move it nowhere, unless a test says otherwise. */
const page = (id: string, over: Partial<PageWithSpace> = {}): PageWithSpace => ({
  id,
  workspaceId: 'w',
  parentId: null,
  title: id,
  icon: null,
  position: 'a',
  visibility: 'workspace',
  teamspaceId: null,
  createdBy: 'someone',
  canMoveSpace: false,
  canMoveTree: false,
  ...over,
});
const ids = (pages: PageWithSpace[]) => pages.map((p) => p.id);

test('"Move to" is offered when the page may leave its space', () => {
  const mine = page('mine', { canMoveSpace: true });
  assert.equal(canOfferMove(mine, [mine]), true);
});

test('"Move to" is offered to someone who may only move it under a page, as long as there is such a page', () => {
  const theirs = page('theirs', { canMoveTree: true });
  const parent = page('parent', { canMoveTree: true });
  assert.equal(canOfferMove(theirs, [theirs, parent]), true);
  assert.equal(canOfferMove(theirs, [theirs]), false, 'no other page to put it under');
  assert.equal(canOfferMove(theirs, [theirs, page('read-only')]), false, 'the only other page takes no sub-pages from them');
});

test('"Move to" is not offered when the server refuses every move', () => {
  const locked = page('locked');
  assert.equal(canOfferMove(locked, [locked, page('parent', { canMoveTree: true })]), false);
});

test('a page just created here, not yet listed by the server, keeps the item', () => {
  const fresh = page('new', { canMoveSpace: undefined, canMoveTree: undefined });
  assert.equal(canOfferMove(fresh, []), true);
  assert.deepEqual(ids(moveParents(page('p', { canMoveTree: true }), [fresh])), ['new']);
});

test('the parents offered are pages of the same space that take sub-pages, never the page, its parent or anything under it', () => {
  const moved = page('moved', { parentId: 'top', canMoveTree: true });
  const pages = [
    // Listed before its parent, so one pass over the list is not enough to find everything under the page.
    page('grandchild', { parentId: 'child', canMoveTree: true }),
    moved,
    page('top', { canMoveTree: true }),
    page('child', { parentId: 'moved', canMoveTree: true }),
    page('other', { canMoveTree: true }),
    page('locked'),
    page('in a teamspace', { visibility: 'teamspace', teamspaceId: 't1', canMoveTree: true }),
    page('private', { visibility: 'private', canMoveTree: true }),
  ];
  assert.deepEqual(ids(moveParents(moved, pages)), ['other']);
  assert.deepEqual(moveParents({ ...moved, canMoveTree: false }, pages), []);
});

test('pages of one teamspace take each other, pages of two teamspaces do not; a missing teamspace field counts as none', () => {
  const inT1 = (id: string) => page(id, { visibility: 'teamspace', teamspaceId: 't1', canMoveTree: true });
  const inT2 = page('t2 page', { visibility: 'teamspace', teamspaceId: 't2', canMoveTree: true });
  assert.deepEqual(ids(moveParents(inT1('a'), [inT1('a'), inT1('b'), inT2])), ['b']);
  const without = (id: string) => page(id, { teamspaceId: undefined, canMoveTree: true });
  assert.deepEqual(ids(moveParents(without('a'), [page('b', { canMoveTree: true })])), ['b']);
  assert.deepEqual(ids(moveParents(page('b', { canMoveTree: true }), [without('a')])), ['a']);
});

test('a refused move says that it could not be done, not "forbidden"; other reasons are shown as the server gave them', () => {
  const fallback = 'Could not move that page.';
  const answer = (message: string, status: number) => Object.assign(new Error(message), { status }); // api.ts ApiError
  assert.equal(moveErrorText(answer('forbidden', 403), fallback), fallback);
  assert.equal(moveErrorText(answer('Move the page to the target space first.', 422), fallback), 'Move the page to the target space first.');
  assert.equal(moveErrorText(new TypeError('Failed to fetch'), fallback), 'Failed to fetch');
  assert.equal(moveErrorText('odd', fallback), fallback);
});

test('before a page is made private it says who loses it: guests by name, open invites by address, and nothing when nobody does', () => {
  const back = ' To let them back in, invite them again.';
  assert.equal(losesAccessText({ guests: [], invites: [] }), null);
  assert.equal(
    losesAccessText({ guests: ['Ann Example', 'Ben Example'], invites: [] }),
    '2 guests will lose access to this page and its sub-pages: Ann Example, Ben Example.' + back,
  );
  assert.equal(
    losesAccessText({ guests: [], invites: ['c***@example.com', 'd***@example.com'] }),
    '2 open invites to this page and its sub-pages will be withdrawn: c***@example.com, d***@example.com.' + back,
  );
  assert.equal(
    losesAccessText({ guests: ['Ann Example'], invites: ['c***@example.com'] }),
    '1 guest will lose access to this page and its sub-pages: Ann Example. ' +
      '1 open invite to this page and its sub-pages will be withdrawn: c***@example.com.' +
      back,
  );
});

test('after it, it says how many were removed only when that is not what was shown before', () => {
  const shown = { guests: ['Ann Example'], invites: ['c***@example.com'] };
  const said = 'The page is private now. Its guests had changed in the meantime: ';
  assert.equal(otherGuestsRemovedText(shown, { guestsRemoved: 1, invitesRemoved: 1 }), null);
  // The invite was accepted while the dialog was open.
  assert.equal(otherGuestsRemovedText(shown, { guestsRemoved: 2, invitesRemoved: 0 }), said + '2 guests lost access, 0 open invites withdrawn.');
  assert.equal(otherGuestsRemovedText(shown, { guestsRemoved: 1, invitesRemoved: 2 }), said + '1 guest lost access, 2 open invites withdrawn.');
  assert.equal(otherGuestsRemovedText({ guests: [], invites: [] }, {}), null, 'the server was taken back to one that does not know this');
});

test('sidebarTree puts root pages and pages with a hidden parent at the top level, and groups other children by parentId', () => {
  const pages = [
    page('root'),
    page('shared-table', { parentId: 'hidden-parent', parentHidden: true }),
    page('child', { parentId: 'root' }),
    page('grandchild', { parentId: 'child', parentHidden: false }),
  ];
  const { roots, byParent } = sidebarTree(pages);
  assert.deepEqual(ids(roots), ['root', 'shared-table']);
  assert.deepEqual(Object.keys(byParent).sort(), ['child', 'root']);
  assert.deepEqual(ids(byParent.root), ['child']);
  assert.deepEqual(ids(byParent.child), ['grandchild']);
});

test('privateSections splits only private pages by the shared flag', () => {
  const pages = [
    page('ws', { visibility: 'workspace', shared: true }),
    page('ts', { visibility: 'teamspace', teamspaceId: 't1', shared: true }),
    page('priv-only', { visibility: 'private' }),
    page('priv-shared', { visibility: 'private', shared: true }),
  ];
  const { shared, private: priv } = privateSections(pages);
  assert.deepEqual(ids(shared), ['priv-shared']);
  assert.deepEqual(ids(priv), ['priv-only']);
});

test('shareContextText covers workspace, teamspace, table-inherited, viewer, empty private, and counted private pages', () => {
  const grant = { userId: 'u1', name: 'Member', email: 'm@example.com', role: 'viewer' as const };

  assert.equal(
    shareContextText({ visibility: 'workspace', canManage: true, grants: [] }, 'Acme', null),
    'Everyone in Acme',
  );
  assert.equal(
    shareContextText({ visibility: 'teamspace', canManage: true, grants: [] }, 'Acme', 'Design'),
    'Design',
  );
  assert.equal(
    shareContextText({ visibility: 'teamspace', canManage: true, grants: [] }, 'Acme', null),
    'Team space',
  );
  assert.equal(
    shareContextText(
      { visibility: 'private', canManage: true, grants: [grant], sharedThroughTable: true },
      'Acme',
      null,
    ),
    'Shared with everyone who has access to the table',
  );
  assert.equal(
    shareContextText({ visibility: 'private', canManage: false, grants: [] }, 'Acme', null),
    'Shared with you',
  );
  assert.equal(
    shareContextText({ visibility: 'private', canManage: true, grants: [] }, 'Acme', null),
    'Private. Only you can open it.',
  );
  assert.equal(
    shareContextText({ visibility: 'private', canManage: true, grants: [grant] }, 'Acme', null),
    'Shared with 1 person. Private again when nobody is left.',
  );
  assert.equal(
    shareContextText(
      { visibility: 'private', canManage: true, grants: [grant, { ...grant, userId: 'u2' }] },
      'Acme',
      null,
    ),
    'Shared with 2 people. Private again when nobody is left.',
  );
});
