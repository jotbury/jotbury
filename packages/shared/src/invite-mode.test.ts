import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseInviteMode, hasSignInHint, inviteNotificationText } from './invite-mode.ts';

test('hasSignInHint reads only signin=1 from the query string', () => {
  assert.equal(hasSignInHint('?signin=1'), true);
  assert.equal(hasSignInHint('?a=b&signin=1'), true);
  assert.equal(hasSignInHint(''), false);
  assert.equal(hasSignInHint('?signin=0'), false);
  assert.equal(hasSignInHint('?signin=true'), false);
});

test('signed in: the session decides (match accepts in one click, no match says another account)', () => {
  assert.equal(chooseInviteMode({ signedIn: true, forMe: null, signInHint: false }), 'checking');
  assert.equal(chooseInviteMode({ signedIn: true, forMe: 'match', signInHint: false }), 'accept');
  assert.equal(chooseInviteMode({ signedIn: true, forMe: 'match', signInHint: true }), 'accept');
  assert.equal(chooseInviteMode({ signedIn: true, forMe: 'no-match', signInHint: true }), 'other-account');
  assert.equal(chooseInviteMode({ signedIn: true, forMe: 'no-match', signInHint: false }), 'other-account');
});

test('signed out (or the session check failed): the mailed hint decides, else the register form', () => {
  assert.equal(chooseInviteMode({ signedIn: false, forMe: null, signInHint: true }), 'sign-in');
  assert.equal(chooseInviteMode({ signedIn: false, forMe: null, signInHint: false }), 'register');
  assert.equal(chooseInviteMode({ signedIn: true, forMe: 'unknown', signInHint: true }), 'sign-in');
  assert.equal(chooseInviteMode({ signedIn: true, forMe: 'unknown', signInHint: false }), 'register');
});

test('the register form switches to sign-in once the server says the account exists (409)', () => {
  assert.equal(chooseInviteMode({ signedIn: false, forMe: null, signInHint: false, accountExists: true }), 'sign-in');
  assert.equal(chooseInviteMode({ signedIn: true, forMe: 'match', signInHint: false, accountExists: true }), 'accept');
});

test('inviteNotificationText words a workspace and a guest page invite', () => {
  assert.deepEqual(
    inviteNotificationText({ kind: 'workspace', workspaceName: 'Acme', role: 'editor', pageTitle: null, inviter: { name: 'Ann' } }),
    { actor: 'Ann', action: 'invited you to', target: 'Acme', detail: 'as editor' },
  );
  assert.deepEqual(
    inviteNotificationText({ kind: 'guest', workspaceName: 'Acme', role: 'commenter', pageTitle: 'Plan', inviter: { name: null } }),
    { actor: 'Someone', action: 'shared a page with you:', target: 'Plan', detail: 'in Acme, as commenter' },
  );
  assert.deepEqual(
    inviteNotificationText({ kind: 'guest', workspaceName: 'Acme', role: 'viewer', pageTitle: '', inviter: { name: 'Bo' } }),
    { actor: 'Bo', action: 'shared a page with you:', target: 'Untitled', detail: 'in Acme, as viewer' },
  );
});
