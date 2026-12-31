import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canSubmitGuestInvite,
  guestCommentReplies,
  guestInviteTarget,
  guestRoleLabel,
  hasSharedPages,
  initialSharedPageId,
  isGuestOnlyApp,
  memberGuestPageId,
  sharedPagesList,
  slashItemAllowed,
} from './guest-share.ts';

const members = [
  { userId: 'u1', user: { name: 'Ann', email: 'ann@example.com' } },
  { userId: 'u2', user: { name: 'Bob', email: 'Bob@Example.com' } },
];

test('a non-member email becomes a guest invite target; members, partial text and bad emails do not', () => {
  assert.deepEqual(guestInviteTarget('  carol@example.com ', members, true), { email: 'carol@example.com' });
  assert.deepEqual(guestInviteTarget('Carol@Example.COM', members, true), { email: 'carol@example.com' });
  assert.equal(guestInviteTarget('ann@example.com', members, true), null, 'a member is invited as a member');
  assert.equal(guestInviteTarget('bob@example.com', members, true), null, 'case-insensitive member match');
  assert.equal(guestInviteTarget('carol', members, true), null);
  assert.equal(guestInviteTarget('carol@', members, true), null);
  assert.equal(guestInviteTarget('a b@example.com', members, true), null);
  assert.equal(guestInviteTarget('', members, true), null);
  assert.equal(guestInviteTarget('carol@example.com', members, false), null, 'guests off: never a guest');
});

test('the role must be picked before Invite enables (no silent default for guests)', () => {
  assert.equal(canSubmitGuestInvite('', false), false);
  assert.equal(canSubmitGuestInvite('viewer', true), false, 'busy');
  for (const r of ['viewer', 'commenter', 'editor'] as const) assert.equal(canSubmitGuestInvite(r, false), true);
});

test('labels', () => {
  assert.equal(guestRoleLabel('viewer'), 'Can view');
  assert.equal(guestRoleLabel('commenter'), 'Can comment');
  assert.equal(guestRoleLabel('editor'), 'Can edit');
});

test('the guest app is shown only to someone with no workspace and at least one shared page', () => {
  const groups = [{ workspaceName: 'Acme', pages: [{ id: 'p1', title: 'Plan', icon: null, role: 'viewer' as const }] }];
  assert.equal(isGuestOnlyApp(0, groups), true);
  assert.equal(isGuestOnlyApp(1, groups), false);
  assert.equal(isGuestOnlyApp(0, []), false);
  assert.equal(isGuestOnlyApp(0, null), false, 'guests off (404) -> normal app');
});

test('the guest sidebar lists only shared pages, grouped, with untitled fallbacks', () => {
  const list = sharedPagesList([
    { workspaceName: 'Acme', pages: [{ id: 'p1', title: '', icon: null, role: 'viewer' }, { id: 'p2', title: 'B', icon: 'x', role: 'editor' }] },
    { workspaceName: 'Beta', pages: [{ id: 'p3', title: 'C', icon: null, role: 'commenter' }] },
  ]);
  assert.deepEqual(list, [
    { workspaceName: 'Acme', items: [{ id: 'p1', label: 'Untitled', icon: null, role: 'viewer' }, { id: 'p2', label: 'B', icon: 'x', role: 'editor' }] },
    { workspaceName: 'Beta', items: [{ id: 'p3', label: 'C', icon: null, role: 'commenter' }] },
  ]);
});

test('the guest app opens the page named in the share-mail link when it is shared, else the first page', () => {
  const list = sharedPagesList([
    { workspaceName: 'Acme', pages: [{ id: 'alpha', title: 'Alpha', icon: null, role: 'viewer' }] },
    { workspaceName: 'Beta', pages: [{ id: 'zulu', title: 'Zulu', icon: null, role: 'editor' }] },
  ]);
  assert.equal(initialSharedPageId(list, '?page=zulu'), 'zulu', 'the mailed page, not the first one');
  assert.equal(initialSharedPageId(list, '?page=other'), 'alpha', 'a page not shared with the guest is ignored');
  assert.equal(initialSharedPageId(list, ''), 'alpha', 'no link parameter');
  assert.equal(initialSharedPageId([], '?page=zulu'), null, 'nothing shared');
});

test('guest comments: only a thread root renders replies; a reply DTO (no replies field) renders none and never throws', () => {
  const reply = { id: 'r1', body: 'reply' };
  const root = { id: 't1', body: 'root', replies: [reply] };
  assert.deepEqual(guestCommentReplies(root, true), [reply]);
  assert.deepEqual(guestCommentReplies(reply, false), []);
  assert.deepEqual(guestCommentReplies({ id: 't2' }, true), [], 'a root without a replies field renders none');
});

test('guest "/" menu: items the server refuses for guests are left out; members keep every item', () => {
  for (const id of ['page', 'pageLink', 'image', 'video', 'audio', 'fileBlock', 'askAi', 'ai-fix', 'databaseTableView', 'databaseLinked']) {
    assert.equal(slashItemAllowed(id, true), false, id);
    assert.equal(slashItemAllowed(id, false), true, id);
  }
  for (const id of ['paragraph', 'heading1', 'bulletList', 'table', 'codeBlock', 'callout']) {
    assert.equal(slashItemAllowed(id, true), true, id);
  }
});

test('"/" menu on a page that a guest can reach: nobody is offered a page link or a database, and a member keeps the rest', () => {
  for (const guest of [false, true]) for (const id of ['page', 'pageLink', 'database']) assert.equal(slashItemAllowed(id, guest, true), false, id);
  for (const id of ['paragraph', 'image', 'fileBlock', 'askAi', 'table']) assert.equal(slashItemAllowed(id, false, true), true, id);
});

// review pass 1 (MEDIUM): a member of workspace A who is a guest of workspace B must reach B's shared pages.
test('a member with shared pages is offered the Shared with me list; guests off or nothing shared offers nothing', () => {
  const groups = [{ workspaceName: 'Beta', pages: [{ id: 'b1', title: 'B', icon: null, role: 'editor' as const }] }];
  assert.equal(hasSharedPages(groups), true);
  assert.equal(hasSharedPages([{ workspaceName: 'Beta', pages: [] }]), false);
  assert.equal(hasSharedPages([]), false);
  assert.equal(hasSharedPages(null), false, 'guests off (404)');
});

test('a member following a share link to a page shared with them opens it in the guest view; other ids do not', () => {
  const groups = [{ workspaceName: 'Beta', pages: [{ id: 'b1', title: 'B', icon: null, role: 'viewer' as const }] }];
  assert.equal(memberGuestPageId(groups, '?page=b1'), 'b1');
  assert.equal(memberGuestPageId(groups, '?page=own-page'), null, 'a member page stays in the normal app');
  assert.equal(memberGuestPageId(groups, ''), null, 'no link parameter');
  assert.equal(memberGuestPageId(null, '?page=b1'), null, 'guests off');
});
