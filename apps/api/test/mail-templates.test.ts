import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainMailFailure } from '../src/mail/diagnose.ts';
import {
  TEMPLATE_IDS,
  TEMPLATES,
  buildInviteLink,
  escapeHtml,
  renderAccessRemoved,
  renderApiTokenCreated,
  renderApiTokenRevoked,
  renderCommentMention,
  renderCommentReply,
  renderConnectionCreated,
  renderConnectionRevoked,
  renderConnectionRotated,
  renderForcedPasswordChange,
  renderInvite,
  renderInviteAccepted,
  renderInviteRevoked,
  renderMemberLeft,
  renderPasswordChanged,
  renderPasswordReset,
  renderRemovedFromWorkspace,
  renderRepeatedFailedSignins,
  renderRoleChanged,
  renderShareNotice,
  renderSuggestionWaiting,
  renderTeamspaceAdded,
  renderTest,
  renderWebhookDisabled,
  renderWelcome,
  sanitizeLink,
  type TemplateId,
} from '../src/mail/templates.ts';

const SECURITY_TEMPLATES = new Set<TemplateId>([
  'password_changed',
  'removed_from_workspace',
  'api_token_created',
  'api_token_revoked',
  'connection_created',
  'connection_revoked',
  'connection_rotated',
  'password_reset',
  'repeated_failed_signins',
  'invite_revoked',
]);

const NO_OPT_OUT_NON_SECURITY_TEMPLATES = new Set<TemplateId>([
  'test',
  'invite',
]);

const CONFIGURABLE_NOTIFICATION_TEMPLATES = new Set<TemplateId>([
  'invite_accepted',
  'welcome',
  'role_changed',
  'teamspace_added',
  'comment_mention',
  'comment_reply',
  'doc_mention',
  'share_notice',
  'member_left',
  'access_removed',
  'suggestion_waiting',
  'webhook_disabled',
]);

const OPT_OUT_LINE = 'You can turn these emails off in your Jotbury notification settings.';
const PREFS_LINK = 'https://jotbury.example.com/settings/notifications';

test('every registered template renders valid subject, text, and safe html from its fixture', () => {
  for (const id of TEMPLATE_IDS) {
    assert.ok(Object.hasOwn(TEMPLATES, id), `TEMPLATES has ${id}`);
    const entry = TEMPLATES[id];
    assert.ok(entry.title.trim().length > 0, `${id} has non-empty title`);

    const rendered = entry.render(entry.fixture as never);
    assert.ok(rendered.subject.trim().length > 0, `${id} subject is non-empty`);
    assert.ok(!/[\r\n]/.test(rendered.subject), `${id} subject is CR/LF free`);
    assert.ok(rendered.text.trim().length > 0, `${id} text twin is non-empty`);
    assert.ok(rendered.html.trim().length > 0, `${id} html is non-empty`);
    assert.ok(rendered.html.includes('Jotbury'), `${id} html includes Jotbury word-mark`);
    assert.ok(!/<script/i.test(rendered.html), `${id} html has no unescaped <script`);
    assert.ok(!/<table/i.test(rendered.html), `${id} html has no <table>`);
    assert.ok(!/<img/i.test(rendered.html), `${id} html has no <img>`);

    if (SECURITY_TEMPLATES.has(id)) {
      assert.ok(!rendered.text.includes(OPT_OUT_LINE), `${id} security mail has no opt-out line`);
      assert.ok(!rendered.html.includes('Manage these emails'), `${id} security mail has no manage link`);
      assert.ok(!rendered.text.includes('/settings/notifications'), `${id} security mail has no prefs link`);
      assert.match(rendered.text, /time|requested at/i, `${id} security mail states time`);
      assert.match(rendered.text, /if this was not/i, `${id} security mail states what to do if not you`);
    } else if (NO_OPT_OUT_NON_SECURITY_TEMPLATES.has(id)) {
      assert.ok(!rendered.text.includes(OPT_OUT_LINE), `${id} text omits opt-out line`);
      assert.ok(!rendered.html.includes(OPT_OUT_LINE), `${id} html omits opt-out line`);
      assert.ok(!rendered.html.includes('Manage these emails'), `${id} required mail has no manage link`);
      assert.ok(!rendered.text.includes('/settings/notifications'), `${id} required mail has no prefs link`);
    } else if (CONFIGURABLE_NOTIFICATION_TEMPLATES.has(id)) {
      assert.ok(rendered.html.includes('Manage these emails'), `${id} html includes manage link label`);
      assert.ok(rendered.html.includes(`href="${PREFS_LINK}"`), `${id} html includes escaped prefs href`);
      assert.ok(rendered.text.split('\n').includes(PREFS_LINK), `${id} text includes plain prefs URL on its own line`);
      if (id !== 'share_notice') {
        assert.ok(rendered.text.includes(OPT_OUT_LINE), `${id} non-security text includes opt-out line`);
        assert.ok(rendered.html.includes(OPT_OUT_LINE), `${id} non-security html includes opt-out line`);
      }
    } else {
      assert.ok(rendered.text.includes(OPT_OUT_LINE), `${id} non-security text includes opt-out line`);
      assert.ok(rendered.html.includes(OPT_OUT_LINE), `${id} non-security html includes opt-out line`);
    }
  }
});

test('hostile inputs (XSS, quotes, CRLF, huge strings) never break out of templates', () => {
  const hostile = '<script>alert(1)</script> "><img onerror=alert(1)>\r\nBcc: evil@example.com ' + 'X'.repeat(500);
  const safeLink = 'https://jotbury.example.com/safe';

  const renderedCases = [
    renderTest({ workspaceName: hostile, sentByName: hostile }),
    renderInvite({ workspaceName: hostile, inviterName: hostile, role: hostile, link: safeLink, expiresAt: '2026-12-01' }),
    renderShareNotice({ pageTitle: hostile, sharerName: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderInviteAccepted({ memberName: hostile, workspaceName: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderWelcome({ userName: hostile, workspaceName: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderRoleChanged({ workspaceName: hostile, newRole: hostile, changedByName: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderRemovedFromWorkspace({ workspaceName: hostile, occurredAt: '2026-11-20T18:00:00Z' }),
    renderPasswordChanged({ occurredAt: '2026-11-20T18:00:00Z', link: safeLink }),
    renderForcedPasswordChange({ userName: hostile, link: safeLink }),
    renderCommentMention({ authorName: hostile, pageTitle: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderCommentReply({ authorName: hostile, pageTitle: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderTeamspaceAdded({ teamspaceName: hostile, workspaceName: hostile, addedByName: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderApiTokenCreated({ tokenName: hostile, workspaceName: hostile, occurredAt: '2026-11-20T18:00:00Z', link: safeLink }),
    renderApiTokenRevoked({ tokenName: hostile, workspaceName: hostile, revokedByName: hostile, occurredAt: '2026-11-20T18:00:00Z', link: safeLink }),
    renderConnectionCreated({ connectionName: hostile, workspaceName: hostile, occurredAt: '2026-11-20T18:00:00Z', link: safeLink }),
    renderConnectionRevoked({ connectionName: hostile, workspaceName: hostile, revokedByName: hostile, occurredAt: '2026-11-20T18:00:00Z', link: safeLink }),
    renderConnectionRotated({ connectionName: hostile, workspaceName: hostile, rotatedByName: hostile, occurredAt: '2026-11-20T18:00:00Z', link: safeLink }),
    renderPasswordReset({ link: safeLink, expiresAt: '2026-11-21', occurredAt: '2026-11-20T18:00:00Z' }),
    renderRepeatedFailedSignins({ occurredAt: '2026-11-20T18:00:00Z', link: safeLink }),
    renderInviteRevoked({ workspaceName: hostile, inviterName: hostile, occurredAt: '2026-11-20T18:00:00Z' }),
    renderMemberLeft({ memberName: hostile, workspaceName: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderAccessRemoved({ pageTitle: hostile, removedByName: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderSuggestionWaiting({ pageTitle: hostile, connectionName: hostile, link: safeLink, preferencesLink: PREFS_LINK }),
    renderWebhookDisabled({ targetHost: hostile, workspaceName: hostile, occurredAt: '2026-11-20T18:00:00Z', link: safeLink, preferencesLink: PREFS_LINK }),
  ];

  for (const r of renderedCases) {
    assert.ok(!/[\r\n]/.test(r.subject), 'subject must not contain CR/LF');
    assert.ok(r.subject.length <= 260, 'subject length is bounded');
    assert.ok(!/<script/i.test(r.html), 'no unescaped <script in html');
    assert.ok(!/<img/i.test(r.html), 'no unescaped <img in html');
    assert.ok(!/onerror=/i.test(r.html) || r.html.includes('&quot;&gt;&lt;img'), 'attribute breakout is escaped');
  }

  assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
  assert.equal(buildInviteLink('https://jotbury.example.com/', 'a/b+c'), 'https://jotbury.example.com/invite/a%2Fb%2Bc');
});

test('javascript: and non-http(s) links are rejected', () => {
  assert.throws(() => sanitizeLink('javascript:alert(1)'));
  assert.throws(() => sanitizeLink('data:text/html,<script>alert(1)</script>'));
  assert.throws(() => sanitizeLink('vbscript:msgbox(1)'));
  assert.throws(() =>
    renderInvite({
      workspaceName: 'Team',
      inviterName: 'Alex',
      role: 'editor',
      link: 'javascript:alert(1)',
      expiresAt: '2026-12-01',
    }),
  );
  assert.throws(() =>
    renderPasswordReset({
      link: 'javascript:alert(1)',
      expiresAt: '2026-12-01',
    }),
  );
  assert.throws(() =>
    renderShareNotice({
      pageTitle: 'Plan',
      sharerName: 'Alex',
      link: 'https://jotbury.example.com/',
      preferencesLink: 'javascript:alert(1)',
    }),
  );
});

test('explainMailFailure returns fixed plain-words strings without echoing input', () => {
  const cases = [
    'not_configured',
    'rate_limited',
    'timeout',
    'ETIMEDOUT',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EAUTH',
    'EENVELOPE',
    'ETLS',
    'ESOCKET',
    'send_failed',
  ];

  for (const code of cases) {
    const msg = explainMailFailure(code);
    assert.ok(msg.length > 10, `explanation for ${code} is non-empty`);
    assert.ok(!msg.includes(code), `explanation does not echo raw code ${code}`);
  }

  const probe = 'weird_unknown_<script>_probe';
  const generic = explainMailFailure(probe);
  assert.equal(generic, explainMailFailure('send_failed'));
  assert.ok(!generic.includes(probe), 'generic explanation never echoes input');
});

test('notification templates omit the manage link when no preferences link is given, and include it when given', () => {
  const link = 'https://jotbury.example.com/';
  const prefs = 'https://jotbury.example.com/settings/notifications';
  const render: Array<(preferencesLink?: string) => ReturnType<typeof renderMemberLeft>> = [
    (p) => renderMemberLeft({ memberName: 'M', workspaceName: 'W', link, preferencesLink: p }),
    (p) => renderAccessRemoved({ pageTitle: 'P', removedByName: 'A', link, preferencesLink: p }),
    (p) => renderSuggestionWaiting({ pageTitle: 'P', connectionName: 'C', link, preferencesLink: p }),
    (p) =>
      renderWebhookDisabled({
        targetHost: 'h.example.org',
        workspaceName: 'W',
        occurredAt: '2026-11-20T18:00:00Z',
        link,
        preferencesLink: p,
      }),
  ];
  for (const r of render) {
    const without = r();
    assert.ok(!without.html.includes('Manage these emails'));
    assert.ok(!without.html.includes('/settings/notifications'));
    assert.ok(!without.text.includes('/settings/notifications'));
    const withPrefs = r(prefs);
    assert.ok(withPrefs.html.includes('Manage these emails'));
    assert.ok(withPrefs.text.includes(prefs));
  }
});
