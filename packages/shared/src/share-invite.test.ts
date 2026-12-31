import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  guestInviteNotice,
  guestRuleMessage,
  resolveShareInvite,
  SHARE_HELP_EMPTY,
  SHARE_HELP_GUEST_ROLE,
  SHARE_HELP_INVALID,
  shareInviteTargetKey,
  type ShareInviteInput,
  type ShareInviteMember,
} from './share-invite.ts';

const ann: ShareInviteMember = { userId: 'u1', role: 'member', user: { name: 'Ann', email: 'ann@example.com' } };
const bob: ShareInviteMember = { userId: 'u2', role: 'member', user: { name: 'Bob', email: 'Bob@Example.com' } };
const owner: ShareInviteMember = { userId: 'u0', role: 'owner', user: { name: 'Olga', email: 'olga@example.com' } };
const admin: ShareInviteMember = { userId: 'u9', role: 'admin', user: { name: 'Adam', email: 'adam@example.com' } };
const members = [owner, admin, ann, bob];

function input(over: Partial<ShareInviteInput<ShareInviteMember>> = {}): ShareInviteInput<ShareInviteMember> {
  return {
    text: '',
    selected: null,
    members,
    grantedUserIds: new Set<string>(),
    guestsOn: false,
    role: 'viewer',
    roleChosen: false,
    busy: false,
    ...over,
  };
}

test('empty box: no target, Invite disabled, says to pick a person or enter an email', () => {
  const s = resolveShareInvite(input({ text: '   ' }));
  assert.deepEqual(s, { target: null, role: 'viewer', canInvite: false, helper: SHARE_HELP_EMPTY, tone: 'hint' });
});

test('a picked suggestion is the target and keeps the Can view default', () => {
  const s = resolveShareInvite(input({ selected: ann, text: '' }));
  assert.deepEqual(s.target, { kind: 'member', member: ann });
  assert.equal(s.role, 'viewer');
  assert.equal(s.canInvite, true);
  assert.equal(s.helper, null);
});

test('repro (production 2026-11-28): a typed member email counts as selecting them, case-insensitive and trimmed', () => {
  const s = resolveShareInvite(input({ text: '  BOB@example.COM ', role: 'editor', roleChosen: true }));
  assert.deepEqual(s.target, { kind: 'member', member: bob });
  assert.equal(s.role, 'editor');
  assert.equal(s.canInvite, true, 'Enter or Invite shares without clicking the suggestion');
  const d = resolveShareInvite(input({ text: 'ann@example.com' }));
  assert.equal(d.role, 'viewer', 'members keep the Can view default');
  assert.equal(d.canInvite, true);
});

test('owners/admins already have full access; existing grantees are pointed at the list', () => {
  assert.equal(resolveShareInvite(input({ text: 'olga@example.com' })).helper, 'Olga already has full access.');
  assert.equal(resolveShareInvite(input({ text: 'adam@example.com' })).helper, 'Adam already has full access.');
  const g = resolveShareInvite(input({ text: 'ann@example.com', grantedUserIds: new Set(['u1']) }));
  assert.equal(g.target, null);
  assert.equal(g.canInvite, false);
  assert.equal(g.helper, 'Ann already has access. Change their role in the list below.');
});

test('invalid email text: Invite disabled with the valid-email hint', () => {
  for (const text of ['carol', 'carol@', 'a b@example.com', 'Ann']) {
    const s = resolveShareInvite(input({ text, guestsOn: true }));
    assert.equal(s.target, null);
    assert.equal(s.canInvite, false);
    assert.equal(s.helper, SHARE_HELP_INVALID);
    assert.equal(s.tone, 'hint');
  }
});

test('repro: a non-member email with guests OFF shows the not-in-workspace message, never a silent dead end', () => {
  const s = resolveShareInvite(input({ text: 'Carol@Example.com', role: 'editor', roleChosen: true }));
  assert.equal(s.target, null);
  assert.equal(s.canInvite, false);
  assert.equal(s.helper, 'carol@example.com is not in this workspace. Invite them from Members first.');
  assert.equal(s.tone, 'warning');
});

test('repro: a non-member email with guests ON requires an explicit role, then shares as a guest', () => {
  const before = resolveShareInvite(input({ text: ' carol@example.com', guestsOn: true }));
  assert.deepEqual(before.target, { kind: 'guest', email: 'carol@example.com' });
  assert.equal(before.role, '', 'no silent default for guests');
  assert.equal(before.canInvite, false);
  assert.equal(before.helper, SHARE_HELP_GUEST_ROLE);
  const after = resolveShareInvite(input({ text: 'carol@example.com', guestsOn: true, role: 'commenter', roleChosen: true }));
  assert.equal(after.role, 'commenter');
  assert.equal(after.canInvite, true);
  assert.equal(after.helper, null);
});

test('busy disables Invite without changing the target', () => {
  const s = resolveShareInvite(input({ selected: ann, busy: true }));
  assert.deepEqual(s.target, { kind: 'member', member: ann });
  assert.equal(s.canInvite, false);
  assert.equal(s.helper, null);
});

test('guest invite notice: added shows nothing (the row appears), invited says emailed or not sent', () => {
  assert.equal(guestInviteNotice({ kind: 'added', emailSent: true }, 'c@example.com', 'viewer'), null);
  assert.equal(guestInviteNotice({ kind: 'invited', emailSent: true }, 'c@example.com', 'editor'), 'Invite emailed to c@example.com (Can edit).');
  assert.equal(
    guestInviteNotice({ kind: 'invited', emailSent: false }, 'c@example.com', 'commenter'),
    'Invite created for c@example.com (Can comment), but the email could not be sent. Try again later.',
  );
});

test('guest rule refusals: only known 400 texts are shown, as a sentence', () => {
  assert.equal(
    guestRuleMessage(400, 'database pages cannot be shared with guests'),
    'Database pages cannot be shared with guests.',
  );
  assert.equal(guestRuleMessage(400, 'something internal'), null);
  assert.equal(guestRuleMessage(500, 'database pages cannot be shared with guests'), null);
});

test('target key: same person same key, a different person or a guest address a different key, none null', () => {
  assert.equal(shareInviteTargetKey(null), null);
  const picked = resolveShareInvite(input({ selected: ann })).target;
  const typed = resolveShareInvite(input({ text: 'ANN@example.com' })).target;
  assert.equal(shareInviteTargetKey(picked), 'member:u1');
  assert.equal(shareInviteTargetKey(typed), shareInviteTargetKey(picked));
  const guest = resolveShareInvite(input({ text: 'outsider@example.com', guestsOn: true })).target;
  assert.equal(shareInviteTargetKey(guest), 'guest:outsider@example.com');
  assert.notEqual(shareInviteTargetKey(guest), shareInviteTargetKey(picked));
});
