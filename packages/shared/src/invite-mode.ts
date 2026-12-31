// Gap 9 (2026-12-18): which form the invite page (/invite/<token>) opens on, and how an invite notification reads.
//
// Nothing here may depend on whether the invited address has an account: the public preview never says. The page
// decides from what the visitor already holds:
//  - signed in: the session. GET /invites/:token/for-me answers match / no match for the signed-in account only.
//  - signed out: the mailed link. An invite emailed to an address that already has an account carries ?signin=1;
//    only that mailbox receives it. Without it the page keeps the register form, and a 409 from register switches it
//    to sign-in (accountExists).

/** The answer of GET /invites/:token/for-me: null while it is pending, 'unknown' when it could not be read. */
export type InviteForMe = 'match' | 'no-match' | 'unknown' | null;

export type InviteMode = 'checking' | 'accept' | 'other-account' | 'sign-in' | 'register';

export interface InviteModeInput {
  signedIn: boolean;
  forMe: InviteForMe;
  signInHint: boolean;
  /** The register call answered 409 ACCOUNT_EXISTS. */
  accountExists?: boolean;
}

/** True when the invite link carries the mailed sign-in hint (`?signin=1`). */
export function hasSignInHint(search: string): boolean {
  return new URLSearchParams(search).get('signin') === '1';
}

export function chooseInviteMode(input: InviteModeInput): InviteMode {
  if (input.signedIn && input.forMe !== 'unknown') {
    if (input.forMe === null) return 'checking';
    return input.forMe === 'match' ? 'accept' : 'other-account';
  }
  return input.signInHint || input.accountExists === true ? 'sign-in' : 'register';
}

export interface InviteNotificationLike {
  kind: 'workspace' | 'guest';
  workspaceName: string;
  role: string;
  pageTitle: string | null;
  inviter: { name: string | null };
}

/** The words of one invite notification row: "<actor> <action> <target> <detail>". */
export function inviteNotificationText(n: InviteNotificationLike): {
  actor: string;
  action: string;
  target: string;
  detail: string;
} {
  const actor = n.inviter.name || 'Someone';
  if (n.kind === 'guest') {
    return {
      actor,
      action: 'shared a page with you:',
      target: n.pageTitle || 'Untitled',
      detail: `in ${n.workspaceName}, as ${n.role}`,
    };
  }
  return { actor, action: 'invited you to', target: n.workspaceName, detail: `as ${n.role}` };
}
