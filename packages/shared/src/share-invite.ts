// Share popover invite box (2026-11-28, production bug: typing an email left no role choice and no Invite button).
// Pure decision logic for what the invite box offers: who the invite goes to, which role it carries, whether Invite
// is enabled and the one helper line that says why not. The server stays the authority; this only drives the UI.
import type { PageGrantRole } from './guest-share.ts';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ShareInviteMember {
  userId: string;
  role: string;
  user: { name: string; email: string };
}

export type ShareInviteTarget<M extends ShareInviteMember> =
  | { kind: 'member'; member: M }
  | { kind: 'guest'; email: string };

export interface ShareInviteInput<M extends ShareInviteMember> {
  /** The text in the invite box. */
  text: string;
  /** A member picked from the suggestion list (wins over the text). */
  selected: M | null;
  members: ReadonlyArray<M>;
  /** Users who already hold a grant on the page. */
  grantedUserIds: ReadonlySet<string>;
  /** JOTBURY_GUESTS is on and the caller may manage sharing. */
  guestsOn: boolean;
  /** The role in the picker. */
  role: PageGrantRole;
  /** True once the user picked a role themselves. Members default to Can view; guests never get a silent default. */
  roleChosen: boolean;
  busy: boolean;
}

export interface ShareInviteState<M extends ShareInviteMember> {
  target: ShareInviteTarget<M> | null;
  /** The role Invite sends; '' while a guest has no explicit pick. */
  role: PageGrantRole | '';
  canInvite: boolean;
  /** Why Invite is disabled, or null when it is ready. */
  helper: string | null;
  /** 'warning' when the typed person cannot be invited at all (not a member, guests off). */
  tone: 'hint' | 'warning';
}

export const SHARE_HELP_EMPTY = 'Pick a person or enter an email.';
export const SHARE_HELP_INVALID = 'Enter a valid email or pick a person.';
export const SHARE_HELP_GUEST_ROLE = 'Choose a role for this guest.';

function isFullAccess(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

export function resolveShareInvite<M extends ShareInviteMember>(input: ShareInviteInput<M>): ShareInviteState<M> {
  let target: ShareInviteTarget<M> | null = null;
  let helper: string | null = null;
  let tone: 'hint' | 'warning' = 'hint';
  const email = input.text.trim().toLowerCase();

  if (input.selected) {
    target = { kind: 'member', member: input.selected };
  } else if (email === '') {
    helper = SHARE_HELP_EMPTY;
  } else {
    const match = input.members.find((m) => m.user.email.trim().toLowerCase() === email);
    if (match) {
      if (isFullAccess(match.role)) {
        helper = `${match.user.name} already has full access.`;
      } else if (input.grantedUserIds.has(match.userId)) {
        helper = `${match.user.name} already has access. Change their role in the list below.`;
      } else {
        target = { kind: 'member', member: match };
      }
    } else if (!EMAIL_RE.test(email)) {
      helper = SHARE_HELP_INVALID;
    } else if (input.guestsOn) {
      target = { kind: 'guest', email };
    } else {
      helper = `${email} is not in this workspace. Invite them from Members first.`;
      tone = 'warning';
    }
  }

  const role: PageGrantRole | '' = target?.kind === 'guest' && !input.roleChosen ? '' : input.role;
  if (target && role === '') helper = SHARE_HELP_GUEST_ROLE;
  return { target, role, canInvite: target !== null && role !== '' && !input.busy, helper, tone };
}

/**
 * A stable key for who the invite goes to, so the box can tell when the target changed. A role picked for one target
 * never carries over to another: a guest is always asked (review 2026-11-28).
 */
export function shareInviteTargetKey<M extends ShareInviteMember>(target: ShareInviteTarget<M> | null): string | null {
  if (target === null) return null;
  return target.kind === 'member' ? `member:${target.member.userId}` : `guest:${target.email}`;
}

const ROLE_WORDS: Record<PageGrantRole, string> = { viewer: 'Can view', commenter: 'Can comment', editor: 'Can edit' };

/**
 * The calm line after a guest invite. An existing account is added straight away (its row appears in the list, so no
 * line); a new address gets an emailed invite and no row until it is accepted, so say what happened.
 */
export function guestInviteNotice(
  result: { kind: 'added' | 'invited'; emailSent: boolean },
  email: string,
  role: PageGrantRole,
): string | null {
  if (result.kind === 'added') return null;
  if (result.emailSent) return `Invite emailed to ${email} (${ROLE_WORDS[role]}).`;
  return `Invite created for ${email} (${ROLE_WORDS[role]}), but the email could not be sent. Try again later.`;
}

/** What the server says when it refuses a page link, a mention or a database on a page that a guest can reach. */
export const LINKS_REFUSED = 'pages shared with guests cannot contain page links or mentions';

// The guest rules the API refuses with 400 (apps/api/src/guests/service.ts RULE_MESSAGES). Only these known texts
// are shown to the user; anything else falls back to the generic calm error.
const GUEST_RULE_TEXTS = new Set([
  LINKS_REFUSED,
  'database pages cannot be shared with guests',
  'this workspace has reached its guest limit',
  'that person is already a member of this workspace',
  'cannot share a page with yourself',
  'choose a role: viewer, commenter or editor',
  'enter a valid email address',
  'that account is not available',
  'that email already has an account',
]);

export function guestRuleMessage(status: number, message: string): string | null {
  if (status !== 400 || !GUEST_RULE_TEXTS.has(message)) return null;
  return `${message.charAt(0).toUpperCase()}${message.slice(1)}.`;
}
