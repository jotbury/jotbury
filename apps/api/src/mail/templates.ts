const MAX_LABEL_LEN = 80;

const NOTIFICATION_OPT_OUT_LINE =
  'You can turn these emails off in your Jotbury notification settings.';
const SECURITY_NOT_YOU_LINE =
  'If this was not you, sign in to Jotbury immediately, change your password, and contact your workspace administrator.';
const SECURITY_FOOTER =
  'This is a security notification for your Jotbury account. Security emails cannot be turned off.';
const INVITE_FOOTER =
  `You received this because someone invited you to Jotbury. If this wasn't expected you can ignore this email.`;

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export interface TestTemplateInput {
  workspaceName?: string;
  sentByName?: string;
}

export interface InviteTemplateInput {
  workspaceName: string;
  inviterName: string;
  role: string;
  link: string;
  expiresAt: Date | string;
  kind?: 'workspace' | 'account';
}

export interface ShareNoticeTemplateInput {
  pageTitle: string;
  sharerName: string;
  link: string;
  preferencesLink?: string;
}

export interface InviteAcceptedTemplateInput {
  memberName: string;
  workspaceName: string;
  link: string;
  preferencesLink?: string;
}

export interface WelcomeTemplateInput {
  userName: string;
  workspaceName: string;
  link: string;
  preferencesLink?: string;
}

export interface RoleChangedTemplateInput {
  workspaceName: string;
  newRole: string;
  changedByName: string;
  link: string;
  preferencesLink?: string;
}

export interface RemovedFromWorkspaceTemplateInput {
  workspaceName: string;
  occurredAt?: Date | string;
}

export interface PasswordChangedTemplateInput {
  occurredAt?: Date | string;
  link: string;
}

export interface ForcedPasswordChangeTemplateInput {
  userName: string;
  link: string;
}

export interface CommentMentionTemplateInput {
  authorName: string;
  pageTitle: string;
  link: string;
  preferencesLink?: string;
}

export interface CommentReplyTemplateInput {
  authorName: string;
  pageTitle: string;
  link: string;
  preferencesLink?: string;
}

export interface DocMentionTemplateInput {
  authorName: string;
  pageTitle: string;
  link: string;
  preferencesLink?: string;
}

export interface TeamspaceAddedTemplateInput {
  teamspaceName: string;
  workspaceName: string;
  addedByName: string;
  link: string;
  preferencesLink?: string;
}

export interface ApiTokenCreatedTemplateInput {
  tokenName: string;
  workspaceName: string;
  occurredAt?: Date | string;
  link: string;
}

export interface ConnectionCreatedTemplateInput {
  connectionName: string;
  workspaceName: string;
  occurredAt?: Date | string;
  link: string;
}

export interface PasswordResetTemplateInput {
  link: string;
  expiresAt: Date | string;
  occurredAt?: Date | string;
}

export interface ApiTokenRevokedTemplateInput {
  tokenName: string;
  workspaceName: string;
  revokedByName: string;
  occurredAt?: Date | string;
  link: string;
}

export interface ConnectionRevokedTemplateInput {
  connectionName: string;
  workspaceName: string;
  revokedByName: string;
  occurredAt?: Date | string;
  link: string;
}

export interface ConnectionRotatedTemplateInput {
  connectionName: string;
  workspaceName: string;
  rotatedByName: string;
  occurredAt?: Date | string;
  link: string;
}

export interface RepeatedFailedSigninsTemplateInput {
  occurredAt?: Date | string;
  link: string;
}

export interface InviteRevokedTemplateInput {
  workspaceName: string;
  inviterName: string;
  occurredAt?: Date | string;
}

export interface MemberLeftTemplateInput {
  memberName: string;
  workspaceName: string;
  link: string;
  preferencesLink?: string;
}

export interface AccessRemovedTemplateInput {
  pageTitle: string;
  removedByName: string;
  link: string;
  preferencesLink?: string;
}

export interface SuggestionWaitingTemplateInput {
  pageTitle: string;
  connectionName: string;
  link: string;
  preferencesLink?: string;
}

export interface WebhookDisabledTemplateInput {
  targetHost: string;
  workspaceName: string;
  occurredAt?: Date | string;
  link: string;
  preferencesLink?: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripCrlf(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, ' ');
}

function sanitizeLabel(value: string, fallback: string, maxLen = MAX_LABEL_LEN): string {
  const cleaned = stripCrlf(String(value ?? '')).replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

export function sanitizeLink(link: string): string {
  const cleaned = stripCrlf(String(link ?? '')).trim();
  if (!/^https?:\/\/\S+$/i.test(cleaned)) {
    throw new Error('invalid email link');
  }
  return cleaned;
}

export function buildInviteLink(publicBaseUrl: string | null | undefined, token: string): string | null {
  const trimmed = publicBaseUrl?.trim();
  if (!trimmed) return null;
  const base = trimmed.replace(/\/+$/, '');
  if (!/^https?:\/\/\S+$/i.test(base)) return null;
  return `${base}/invite/${encodeURIComponent(token)}`;
}

/**
 * The invite link as MAILED (gap 9, 2026-12-18): an address that already has an account gets `?signin=1`, so the invite
 * page opens straight on "Sign in to join" instead of "Choose a password". Only the mailbox owner receives it; the
 * inviter's reply link and the public preview never carry it, so neither reveals whether the address has an account.
 */
export function invitationMailLink(link: string, hasAccount: boolean): string {
  return hasAccount ? `${link}?signin=1` : link;
}

function formatExpiry(expiresAt: Date | string): string {
  const d = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(d.getTime())) return 'soon';
  return d.toISOString().slice(0, 10);
}

function formatTimestamp(occurredAt?: Date | string): string {
  const d = occurredAt instanceof Date ? occurredAt : occurredAt ? new Date(occurredAt) : new Date();
  if (Number.isNaN(d.getTime())) return new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

interface LayoutOptions {
  subject: string;
  heading: string;
  body: string[];
  button?: { label: string; link: string } | null;
  footer: string;
  footerLink?: { label: string; link: string } | null;
}

function renderLayout(opts: LayoutOptions): RenderedEmail {
  const subject = stripCrlf(opts.subject).trim();
  const safeHeading = escapeHtml(opts.heading);
  const safeFooter = escapeHtml(opts.footer);
  const bodyHtml = opts.body
    .map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#2f2f2f;">${escapeHtml(p)}</p>`)
    .join('');

  let buttonHtml = '';
  const textParts: string[] = ['Jotbury', '', ...opts.body];

  if (opts.button) {
    const safeButton = escapeHtml(opts.button.label);
    const safeLink = escapeHtml(opts.button.link);
    buttonHtml =
      `<p style="margin:4px 0 20px;"><a href="${safeLink}" style="display:inline-block;padding:10px 18px;background-color:#1f1f1f;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:500;">${safeButton}</a></p>` +
      `<p style="margin:0 0 24px;font-size:13px;line-height:1.5;color:#555555;word-break:break-all;">Or copy this link into your browser:<br>${safeLink}</p>`;
    textParts.push('', `${opts.button.label}:`, opts.button.link);
  }

  let footerHtml = safeFooter;
  textParts.push('', opts.footer);
  if (opts.footerLink) {
    const safeFooterUrl = escapeHtml(sanitizeLink(opts.footerLink.link));
    const safeFooterLabel = escapeHtml(opts.footerLink.label);
    footerHtml =
      `${safeFooter} <a href="${safeFooterUrl}" style="color:#555555;text-decoration:underline;">${safeFooterLabel}</a>.`;
    textParts.push(opts.footerLink.label, opts.footerLink.link);
  }

  const html =
    `<!doctype html>` +
    `<html lang="en">` +
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
    `<body style="margin:0;padding:24px 16px;background-color:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1f1f1f;">` +
    `<div style="max-width:600px;margin:0 auto;background-color:#ffffff;border:1px solid #e6e6e3;border-radius:8px;padding:32px 28px;">` +
    `<div style="margin:0 0 20px;font-size:13px;font-weight:600;letter-spacing:0.04em;color:#555555;">Jotbury</div>` +
    `<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;font-weight:600;color:#111111;">${safeHeading}</h1>` +
    `${bodyHtml}` +
    `${buttonHtml}` +
    `<hr style="border:none;border-top:1px solid #ecece9;margin:24px 0 16px;">` +
    `<p style="margin:0;font-size:12px;line-height:1.5;color:#737373;">${footerHtml}</p>` +
    `</div>` +
    `</body>` +
    `</html>`;

  return {
    subject,
    text: textParts.join('\n'),
    html,
  };
}

export function renderTest(input: TestTemplateInput = {}): RenderedEmail {
  const workspace = sanitizeLabel(input.workspaceName ?? 'your workspace', 'your workspace');
  const sender = sanitizeLabel(input.sentByName ?? 'An administrator', 'An administrator');
  return renderLayout({
    subject: `Jotbury test email (${workspace})`,
    heading: 'Email delivery is working',
    body: [
      `${sender} sent a test email from ${workspace} on Jotbury.`,
      'If you can read this message, outbound mail delivery is configured and working.',
    ],
    footer: 'This is a test email from Jotbury.',
  });
}

export function renderInvite(input: InviteTemplateInput): RenderedEmail {
  const inviter = sanitizeLabel(input.inviterName, 'Someone');
  const link = sanitizeLink(input.link);
  const expires = formatExpiry(input.expiresAt);

  if (input.kind === 'account') {
    return renderLayout({
      subject: `${inviter} invited you to Jotbury`,
      heading: "You're invited to Jotbury",
      body: [
        'You have been invited to Jotbury and will get your own workspace.',
        `This invite expires on ${expires}.`,
      ],
      button: { label: 'Accept invite', link },
      footer: INVITE_FOOTER,
    });
  }

  const workspace = sanitizeLabel(input.workspaceName, 'a workspace');
  const role = sanitizeLabel(input.role, 'member', 40);

  return renderLayout({
    subject: `${inviter} invited you to ${workspace} on Jotbury`,
    heading: `Join ${workspace} on Jotbury`,
    body: [
      `${inviter} invited you to join ${workspace} on Jotbury as ${role}.`,
      `This invite expires on ${expires}.`,
    ],
    button: { label: 'Accept invite', link },
    footer: INVITE_FOOTER,
  });
}

export function renderShareNotice(input: ShareNoticeTemplateInput): RenderedEmail {
  const sharer = sanitizeLabel(input.sharerName, 'Someone');
  const title = sanitizeLabel(input.pageTitle, 'Untitled page');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `${sharer} shared ${title} on Jotbury`,
    heading: `${sharer} shared a page with you`,
    body: [`${sharer} shared the page "${title}" with you on Jotbury.`],
    button: { label: 'Open page', link },
    footer: 'You received this because someone shared a page with you on Jotbury.',
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderInviteAccepted(input: InviteAcceptedTemplateInput): RenderedEmail {
  const member = sanitizeLabel(input.memberName, 'Someone');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `${member} joined ${workspace} on Jotbury`,
    heading: `${member} accepted your invite`,
    body: [`${member} accepted your invitation and joined ${workspace} on Jotbury.`],
    button: { label: 'Open workspace', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderWelcome(input: WelcomeTemplateInput): RenderedEmail {
  const user = sanitizeLabel(input.userName, 'there');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `Welcome to ${workspace} on Jotbury`,
    heading: `Welcome to Jotbury, ${user}`,
    body: [
      `Your account is ready in ${workspace}.`,
      'You can start creating pages, databases, and teamspaces right away.',
    ],
    button: { label: 'Open Jotbury', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderRoleChanged(input: RoleChangedTemplateInput): RenderedEmail {
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const role = sanitizeLabel(input.newRole, 'member', 40);
  const actor = sanitizeLabel(input.changedByName, 'An administrator');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `Your role in ${workspace} changed to ${role}`,
    heading: `Role updated in ${workspace}`,
    body: [`${actor} changed your role in ${workspace} on Jotbury to ${role}.`],
    button: { label: 'Open workspace', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderRemovedFromWorkspace(input: RemovedFromWorkspaceTemplateInput): RenderedEmail {
  const workspace = sanitizeLabel(input.workspaceName, 'a workspace');
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);

  return renderLayout({
    subject: `You were removed from ${workspace} on Jotbury`,
    heading: `Removed from ${workspace}`,
    body: [
      `Your access to ${workspace} on Jotbury was removed.`,
      `Time: ${time}.`,
      'If this was not expected, contact your workspace administrator.',
    ],
    footer: SECURITY_FOOTER,
  });
}

export function renderPasswordChanged(input: PasswordChangedTemplateInput): RenderedEmail {
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);
  const link = sanitizeLink(input.link);

  return renderLayout({
    subject: 'Your Jotbury password was changed',
    heading: 'Password changed',
    body: [
      'The password for your Jotbury account was changed.',
      `Time: ${time}.`,
      SECURITY_NOT_YOU_LINE,
    ],
    button: { label: 'Review account', link },
    footer: SECURITY_FOOTER,
  });
}

export function renderForcedPasswordChange(input: ForcedPasswordChangeTemplateInput): RenderedEmail {
  const user = sanitizeLabel(input.userName, 'there');
  const link = sanitizeLink(input.link);

  return renderLayout({
    subject: 'Please change your Jotbury password',
    heading: 'Password update required',
    body: [
      `Hi ${user}, you need to set a new password before continuing in Jotbury.`,
      'Sign in and follow the prompt to choose a new password.',
    ],
    button: { label: 'Sign in to Jotbury', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
  });
}

export function renderCommentMention(input: CommentMentionTemplateInput): RenderedEmail {
  const author = sanitizeLabel(input.authorName, 'Someone');
  const title = sanitizeLabel(input.pageTitle, 'Untitled page');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `${author} mentioned you in ${title} on Jotbury`,
    heading: `${author} mentioned you`,
    body: [`${author} mentioned you in a comment on "${title}".`],
    button: { label: 'View comment', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderCommentReply(input: CommentReplyTemplateInput): RenderedEmail {
  const author = sanitizeLabel(input.authorName, 'Someone');
  const title = sanitizeLabel(input.pageTitle, 'Untitled page');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `${author} replied to your comment on ${title}`,
    heading: `${author} replied to your comment`,
    body: [`${author} replied to your comment thread on "${title}".`],
    button: { label: 'View reply', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderDocMention(input: DocMentionTemplateInput): RenderedEmail {
  const author = sanitizeLabel(input.authorName, 'Someone');
  const title = sanitizeLabel(input.pageTitle, 'Untitled page');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `${author} mentioned you in ${title} on Jotbury`,
    heading: `${author} mentioned you`,
    body: [`${author} mentioned you in the page "${title}".`],
    button: { label: 'Open page', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderTeamspaceAdded(input: TeamspaceAddedTemplateInput): RenderedEmail {
  const teamspace = sanitizeLabel(input.teamspaceName, 'a teamspace');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const actor = sanitizeLabel(input.addedByName, 'An administrator');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `You were added to ${teamspace} on Jotbury`,
    heading: `Added to ${teamspace}`,
    body: [`${actor} added you to the "${teamspace}" teamspace in ${workspace}.`],
    button: { label: 'Open teamspace', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderApiTokenCreated(input: ApiTokenCreatedTemplateInput): RenderedEmail {
  const tokenName = sanitizeLabel(input.tokenName, 'API token');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);
  const link = sanitizeLink(input.link);

  return renderLayout({
    subject: `New API token created in ${workspace}`,
    heading: 'API token created',
    body: [
      `A new API token "${tokenName}" was created in ${workspace}.`,
      `Time: ${time}.`,
      SECURITY_NOT_YOU_LINE,
    ],
    button: { label: 'Review API tokens', link },
    footer: SECURITY_FOOTER,
  });
}

export function renderConnectionCreated(input: ConnectionCreatedTemplateInput): RenderedEmail {
  const connectionName = sanitizeLabel(input.connectionName, 'Connection');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);
  const link = sanitizeLink(input.link);

  return renderLayout({
    subject: `New connection created in ${workspace}`,
    heading: 'Connection created',
    body: [
      `A new connection "${connectionName}" was created in ${workspace}.`,
      `Time: ${time}.`,
      SECURITY_NOT_YOU_LINE,
    ],
    button: { label: 'Review connections', link },
    footer: SECURITY_FOOTER,
  });
}

export function renderPasswordReset(input: PasswordResetTemplateInput): RenderedEmail {
  const link = sanitizeLink(input.link);
  const expires = formatExpiry(input.expiresAt);
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);

  return renderLayout({
    subject: 'Reset your Jotbury password',
    heading: 'Password reset requested',
    body: [
      'A password reset was requested for this email address.',
      `Requested at: ${time}. This link expires on ${expires}.`,
      'If this was not you, you can ignore this email — your password has not changed.',
    ],
    button: { label: 'Reset password', link },
    footer: SECURITY_FOOTER,
  });
}

export function renderApiTokenRevoked(input: ApiTokenRevokedTemplateInput): RenderedEmail {
  const tokenName = sanitizeLabel(input.tokenName, 'API token');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const actor = sanitizeLabel(input.revokedByName, 'An administrator');
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);
  const link = sanitizeLink(input.link);

  return renderLayout({
    subject: `API token revoked in ${workspace}`,
    heading: 'API token revoked',
    body: [
      `${actor} revoked the API token "${tokenName}" in ${workspace}.`,
      `Time: ${time}.`,
      SECURITY_NOT_YOU_LINE,
    ],
    button: { label: 'Review API tokens', link },
    footer: SECURITY_FOOTER,
  });
}

export function renderConnectionRevoked(input: ConnectionRevokedTemplateInput): RenderedEmail {
  const connectionName = sanitizeLabel(input.connectionName, 'Connection');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const actor = sanitizeLabel(input.revokedByName, 'An administrator');
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);
  const link = sanitizeLink(input.link);

  return renderLayout({
    subject: `Connection revoked in ${workspace}`,
    heading: 'Connection revoked',
    body: [
      `${actor} revoked the connection "${connectionName}" in ${workspace}.`,
      `Time: ${time}.`,
      SECURITY_NOT_YOU_LINE,
    ],
    button: { label: 'Review connections', link },
    footer: SECURITY_FOOTER,
  });
}

export function renderConnectionRotated(input: ConnectionRotatedTemplateInput): RenderedEmail {
  const connectionName = sanitizeLabel(input.connectionName, 'Connection');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const actor = sanitizeLabel(input.rotatedByName, 'An administrator');
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);
  const link = sanitizeLink(input.link);

  return renderLayout({
    subject: `Connection credentials rotated in ${workspace}`,
    heading: 'Connection credentials rotated',
    body: [
      `${actor} rotated the token and signing secret for connection "${connectionName}" in ${workspace}.`,
      `Time: ${time}.`,
      SECURITY_NOT_YOU_LINE,
    ],
    button: { label: 'Review connections', link },
    footer: SECURITY_FOOTER,
  });
}

export function renderRepeatedFailedSignins(input: RepeatedFailedSigninsTemplateInput): RenderedEmail {
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);
  const link = sanitizeLink(input.link);

  return renderLayout({
    subject: 'Failed sign-in attempts on your Jotbury account',
    heading: 'Failed sign-in attempts',
    body: [
      'There were several failed sign-in attempts on your account.',
      `Time: ${time}.`,
      'If this was not you, reset your password right away.',
    ],
    button: { label: 'Reset password', link },
    footer: SECURITY_FOOTER,
  });
}

export function renderInviteRevoked(input: InviteRevokedTemplateInput): RenderedEmail {
  const workspace = sanitizeLabel(input.workspaceName, 'a workspace');
  const inviter = sanitizeLabel(input.inviterName, 'An administrator');
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);

  return renderLayout({
    subject: `Your invitation to ${workspace} was withdrawn`,
    heading: 'Invitation withdrawn',
    body: [
      `${inviter} withdrew your invitation to join ${workspace} on Jotbury.`,
      `Time: ${time}.`,
      'If this was not expected, contact your workspace administrator.',
    ],
    footer: SECURITY_FOOTER,
  });
}

export function renderMemberLeft(input: MemberLeftTemplateInput): RenderedEmail {
  const member = sanitizeLabel(input.memberName, 'A member');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `${member} left ${workspace} on Jotbury`,
    heading: `${member} left ${workspace}`,
    body: [`${member} left the ${workspace} workspace on Jotbury.`],
    button: { label: 'Open workspace', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderAccessRemoved(input: AccessRemovedTemplateInput): RenderedEmail {
  const title = sanitizeLabel(input.pageTitle, 'Untitled page');
  const actor = sanitizeLabel(input.removedByName, 'An administrator');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `Your access to ${title} was removed`,
    heading: 'Page access removed',
    body: [`${actor} removed your access to "${title}" on Jotbury.`],
    button: { label: 'Open Jotbury', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderSuggestionWaiting(input: SuggestionWaitingTemplateInput): RenderedEmail {
  const title = sanitizeLabel(input.pageTitle, 'Untitled page');
  const connectionName = sanitizeLabel(input.connectionName, 'Connection');
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `Suggestion waiting on ${title}`,
    heading: 'Suggestion waiting for review',
    body: [`Connection "${connectionName}" submitted a suggestion on "${title}".`],
    button: { label: 'Review suggestion', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export function renderWebhookDisabled(input: WebhookDisabledTemplateInput): RenderedEmail {
  const targetHost = sanitizeLabel(input.targetHost, 'webhook target');
  const workspace = sanitizeLabel(input.workspaceName, 'your workspace');
  const time = sanitizeLabel(formatTimestamp(input.occurredAt), 'recently', 40);
  const link = sanitizeLink(input.link);
  const preferencesLink = input.preferencesLink ? sanitizeLink(input.preferencesLink) : null;

  return renderLayout({
    subject: `Webhook disabled in ${workspace}`,
    heading: 'Webhook disabled',
    body: [
      `The webhook for ${targetHost} in ${workspace} was automatically disabled after repeated delivery failures.`,
      `Time: ${time}.`,
    ],
    button: { label: 'Review webhooks', link },
    footer: NOTIFICATION_OPT_OUT_LINE,
    footerLink: preferencesLink ? { label: 'Manage these emails', link: preferencesLink } : null,
  });
}

export const TEMPLATE_IDS = [
  'test',
  'invite',
  'share_notice',
  'invite_accepted',
  'welcome',
  'role_changed',
  'removed_from_workspace',
  'password_changed',
  'forced_password_change',
  'comment_mention',
  'comment_reply',
  'doc_mention',
  'teamspace_added',
  'api_token_created',
  'api_token_revoked',
  'connection_created',
  'connection_revoked',
  'connection_rotated',
  'password_reset',
  'repeated_failed_signins',
  'invite_revoked',
  'member_left',
  'access_removed',
  'suggestion_waiting',
  'webhook_disabled',
] as const;

export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface TemplateEntry<TInput = never> {
  title: string;
  render: (input: TInput) => RenderedEmail;
  fixture: TInput;
}

const FIXTURE_BASE = 'https://jotbury.example.com';

export const TEMPLATES = {
  test: {
    title: 'Test email',
    render: renderTest,
    fixture: { workspaceName: 'Example Team', sentByName: 'Alex' },
  },
  invite: {
    title: 'Workspace invite',
    render: renderInvite,
    fixture: {
      workspaceName: 'Example Team',
      inviterName: 'Alex',
      role: 'editor',
      link: `${FIXTURE_BASE}/invite/sample-token`,
      expiresAt: '2026-12-01T00:00:00Z',
    },
  },
  share_notice: {
    title: 'Page shared',
    render: renderShareNotice,
    fixture: {
      pageTitle: 'Q4 Launch Plan',
      sharerName: 'Alex',
      link: `${FIXTURE_BASE}/page/sample-page`,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  invite_accepted: {
    title: 'Invite accepted',
    render: renderInviteAccepted,
    fixture: {
      memberName: 'Sam',
      workspaceName: 'Example Team',
      link: FIXTURE_BASE,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  welcome: {
    title: 'Welcome to Jotbury',
    render: renderWelcome,
    fixture: {
      userName: 'Sam',
      workspaceName: 'Example Team',
      link: FIXTURE_BASE,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  role_changed: {
    title: 'Workspace role changed',
    render: renderRoleChanged,
    fixture: {
      workspaceName: 'Example Team',
      newRole: 'admin',
      changedByName: 'Alex',
      link: FIXTURE_BASE,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  removed_from_workspace: {
    title: 'Removed from workspace',
    render: renderRemovedFromWorkspace,
    fixture: {
      workspaceName: 'Example Team',
      occurredAt: '2026-11-20T18:00:00Z',
    },
  },
  password_changed: {
    title: 'Password changed',
    render: renderPasswordChanged,
    fixture: {
      occurredAt: '2026-11-20T18:00:00Z',
      link: FIXTURE_BASE,
    },
  },
  forced_password_change: {
    title: 'Password change required',
    render: renderForcedPasswordChange,
    fixture: {
      userName: 'Sam',
      link: FIXTURE_BASE,
    },
  },
  comment_mention: {
    title: 'Mentioned in comment',
    render: renderCommentMention,
    fixture: {
      authorName: 'Alex',
      pageTitle: 'Q4 Launch Plan',
      link: `${FIXTURE_BASE}/page/sample-page`,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  comment_reply: {
    title: 'Reply to comment',
    render: renderCommentReply,
    fixture: {
      authorName: 'Sam',
      pageTitle: 'Q4 Launch Plan',
      link: `${FIXTURE_BASE}/page/sample-page`,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  doc_mention: {
    title: 'Mentioned in page',
    render: renderDocMention,
    fixture: {
      authorName: 'Alex',
      pageTitle: 'Q4 Launch Plan',
      link: `${FIXTURE_BASE}/page/sample-page`,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  teamspace_added: {
    title: 'Added to teamspace',
    render: renderTeamspaceAdded,
    fixture: {
      teamspaceName: 'Engineering',
      workspaceName: 'Example Team',
      addedByName: 'Alex',
      link: FIXTURE_BASE,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  api_token_created: {
    title: 'API token created',
    render: renderApiTokenCreated,
    fixture: {
      tokenName: 'CI Read Token',
      workspaceName: 'Example Team',
      occurredAt: '2026-11-20T18:00:00Z',
      link: FIXTURE_BASE,
    },
  },
  connection_created: {
    title: 'Connection created',
    render: renderConnectionCreated,
    fixture: {
      connectionName: 'n8n Workflow',
      workspaceName: 'Example Team',
      occurredAt: '2026-11-20T18:00:00Z',
      link: FIXTURE_BASE,
    },
  },
  password_reset: {
    title: 'Password reset',
    render: renderPasswordReset,
    fixture: {
      link: `${FIXTURE_BASE}/reset-password#token=sample-token`,
      expiresAt: '2026-11-21T00:00:00Z',
      occurredAt: '2026-11-20T18:00:00Z',
    },
  },
  api_token_revoked: {
    title: 'API token revoked',
    render: renderApiTokenRevoked,
    fixture: {
      tokenName: 'CI Read Token',
      workspaceName: 'Example Team',
      revokedByName: 'Alex',
      occurredAt: '2026-11-20T18:00:00Z',
      link: FIXTURE_BASE,
    },
  },
  connection_revoked: {
    title: 'Connection revoked',
    render: renderConnectionRevoked,
    fixture: {
      connectionName: 'n8n Workflow',
      workspaceName: 'Example Team',
      revokedByName: 'Alex',
      occurredAt: '2026-11-20T18:00:00Z',
      link: FIXTURE_BASE,
    },
  },
  connection_rotated: {
    title: 'Connection credentials rotated',
    render: renderConnectionRotated,
    fixture: {
      connectionName: 'n8n Workflow',
      workspaceName: 'Example Team',
      rotatedByName: 'Alex',
      occurredAt: '2026-11-20T18:00:00Z',
      link: FIXTURE_BASE,
    },
  },
  repeated_failed_signins: {
    title: 'Repeated failed sign-ins',
    render: renderRepeatedFailedSignins,
    fixture: {
      occurredAt: '2026-11-20T18:00:00Z',
      link: `${FIXTURE_BASE}/forgot-password`,
    },
  },
  invite_revoked: {
    title: 'Invitation withdrawn',
    render: renderInviteRevoked,
    fixture: {
      workspaceName: 'Example Team',
      inviterName: 'Alex',
      occurredAt: '2026-11-20T18:00:00Z',
    },
  },
  member_left: {
    title: 'Member left workspace',
    render: renderMemberLeft,
    fixture: {
      memberName: 'Sam',
      workspaceName: 'Example Team',
      link: FIXTURE_BASE,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  access_removed: {
    title: 'Page access removed',
    render: renderAccessRemoved,
    fixture: {
      pageTitle: 'Q4 Launch Plan',
      removedByName: 'Alex',
      link: FIXTURE_BASE,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  suggestion_waiting: {
    title: 'Suggestion waiting for review',
    render: renderSuggestionWaiting,
    fixture: {
      pageTitle: 'Q4 Launch Plan',
      connectionName: 'n8n Workflow',
      link: `${FIXTURE_BASE}/page/sample-page`,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
  webhook_disabled: {
    title: 'Webhook disabled',
    render: renderWebhookDisabled,
    fixture: {
      targetHost: 'hooks.example.com',
      workspaceName: 'Example Team',
      occurredAt: '2026-11-20T18:00:00Z',
      link: FIXTURE_BASE,
      preferencesLink: `${FIXTURE_BASE}/settings/notifications`,
    },
  },
} as const;
