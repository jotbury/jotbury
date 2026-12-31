// Share popover (2026-11-20): Notion-style compact dialog anchored to the
// page header's Share button (PageShareButton.tsx). Two tabs — Share (invite members, manage
// grants) and Publish (public link with permission, expiry and indexing).
// All controls call the real endpoints and refresh from the server response;
// failures show a calm one-line error. Users are rendered as text only.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  api,
  ApiError,
  type PageAccessResponse,
  type PageGrantRole,
  type WorkspaceMemberItem,
} from './api.ts';
import {
  CheckIcon,
  CopyIcon,
  FolderIcon,
  GlobeIcon,
  LockIcon,
  UserPlusIcon,
  UsersIcon,
} from './share-icons.tsx';
import { guestInviteNotice, guestRuleMessage, resolveShareInvite, shareInviteTargetKey } from '@jotbury/shared';
import { shareContextText } from './page-rights.ts';
import './share-popover.css';

const POPOVER_WIDTH = 380;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;
const SUGGESTION_LIMIT = 5;

const ROLE_LABELS: Record<PageGrantRole, string> = {
  viewer: 'Can view',
  commenter: 'Can comment',
  editor: 'Can edit',
};

type Tab = 'share' | 'publish';

type PopoverPosition = { top: number; left: number; width: number };

function computePosition(anchor: HTMLElement | null): PopoverPosition {
  const width = Math.min(POPOVER_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
  if (!anchor) return { top: VIEWPORT_MARGIN, left: VIEWPORT_MARGIN, width };
  const rect = anchor.getBoundingClientRect();
  const left = Math.min(
    Math.max(rect.right - width, VIEWPORT_MARGIN),
    Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN),
  );
  // Estimated height keeps the popover on screen when the button sits low;
  // the list scrolls inside, so the real height never exceeds this much.
  const estimatedHeight = 440;
  let top = rect.bottom + ANCHOR_GAP;
  if (top + estimatedHeight > window.innerHeight - VIEWPORT_MARGIN) {
    top = Math.max(VIEWPORT_MARGIN, rect.top - estimatedHeight - ANCHOR_GAP);
  }
  return { top, left, width };
}

function toLocalDateInput(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

// A date picked in the user's local calendar, sent as strict ISO-8601.
function fromLocalDateInput(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function calmError(e: unknown): string {
  if (e instanceof ApiError) {
    const rule = guestRuleMessage(e.status, e.message);
    if (rule) return rule;
    if (e.status === 403) return "You don't have permission to change sharing.";
    if (e.status === 404) return 'This page is no longer available.';
  }
  return 'Something went wrong. Please try again.';
}

function initials(name: string): string {
  const first = name.trim().charAt(0);
  return first ? first.toUpperCase() : '?';
}

const FOCUSABLE =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function SharePopover({
  pageId,
  workspaceId,
  anchorRef,
  onClose,
  onAccessChanged,
}: {
  pageId: string;
  workspaceId: string;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onAccessChanged?: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const inviteInputRef = useRef<HTMLInputElement>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refocusInvite = useRef(false);

  const [access, setAccess] = useState<PageAccessResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [members, setMembers] = useState<WorkspaceMemberItem[]>([]);
  const [workspaceName, setWorkspaceName] = useState('your workspace');
  const [teamspaceName, setTeamspaceName] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('share');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Invite box state.
  const [inviteText, setInviteText] = useState('');
  const [selectedMember, setSelectedMember] = useState<WorkspaceMemberItem | null>(null);
  const [inviteRole, setInviteRole] = useState<PageGrantRole>('viewer');
  // True once the user picked a role themselves: members default to Can view, guests never get a silent default.
  const [roleChosen, setRoleChosen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(0);
  // Guests (server flag JOTBURY_GUESTS): a typed non-member email is invited as a guest, and the role is always
  // chosen (no default). guestsOn is learned from /auth/me (no guest request when the flag is off).
  const [guestsOn, setGuestsOn] = useState(false);

  // Publish tab local draft for the expiry date.
  const [expiryDraft, setExpiryDraft] = useState('');

  const [position, setPosition] = useState<PopoverPosition>(() =>
    computePosition(anchorRef.current),
  );

  const refresh = useCallback(async () => {
    try {
      setAccess(await api.getPageAccess(pageId));
      setLoadError(null);
    } catch (e) {
      setLoadError(calmError(e));
    }
  }, [pageId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let live = true;
    api
      .guestsEnabled()
      .then((on) => live && setGuestsOn(on))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  // Workspace members (invite autocomplete) plus the names for the context line.
  useEffect(() => {
    let live = true;
    api
      .listMembers(workspaceId)
      .then((list) => live && setMembers(list))
      .catch(() => {});
    api
      .workspaces()
      .then((list) => {
        if (!live) return;
        const found = list.find((w) => w.id === workspaceId);
        if (found?.name) setWorkspaceName(found.name);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [workspaceId]);

  useEffect(() => {
    if (!access?.teamspaceId) {
      setTeamspaceName(null);
      return;
    }
    let live = true;
    api
      .listTeamspaces(workspaceId)
      .then((list) => {
        if (!live) return;
        const found = list.find((t) => t.id === access.teamspaceId);
        setTeamspaceName(found?.name ?? null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [access?.teamspaceId, workspaceId]);

  useEffect(() => {
    setExpiryDraft(toLocalDateInput(access?.link?.expiresAt ?? null));
  }, [access?.link?.expiresAt]);

  // Keep the popover anchored while the page scrolls or the window resizes.
  useEffect(() => {
    const update = () => setPosition(computePosition(anchorRef.current));
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [anchorRef]);

  // Focus management: focus the invite box (or the first tab when it is
  // unavailable), and restore focus to the Share button on close.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first =
      inviteInputRef.current ??
      dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE) ??
      null;
    first?.focus();
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
      previous?.focus();
    };
  }, []);

  useEffect(() => {
    if (busy || !refocusInvite.current) return;
    refocusInvite.current = false;
    inviteInputRef.current?.focus();
  }, [busy]);

  // Close on outside click (clicks on the anchor button are handled by it).
  useEffect(() => {
    function onPointerDown(e: MouseEvent) {
      const target = e.target as Node | null;
      if (!target) return;
      if (dialogRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    }
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [onClose, anchorRef]);

  const canManage = access?.canManage ?? false;
  const link = access?.link ?? null;
  const grants = access?.grants ?? [];
  const fullAccessMembers = useMemo(
    () => members.filter((m) => m.role === 'owner' || m.role === 'admin'),
    [members],
  );
  const grantUserIds = useMemo(() => new Set(grants.map((g) => g.userId)), [grants]);

  const suggestions = useMemo(() => {
    const query = inviteText.trim().toLowerCase();
    return members
      .filter((m) => !grantUserIds.has(m.userId) && m.role !== 'owner' && m.role !== 'admin')
      .filter(
        (m) =>
          query === '' ||
          m.user.name.toLowerCase().includes(query) ||
          m.user.email.toLowerCase().includes(query),
      )
      .slice(0, SUGGESTION_LIMIT);
  }, [members, grantUserIds, inviteText]);

  // What the invite box offers (packages/shared share-invite.ts): the role picker and Invite are always shown; a typed
  // member email counts as picking that member; a non-member email is a guest (flag on) or a clear message (flag off).
  const inviteInput = {
    text: inviteText,
    selected: selectedMember,
    members,
    grantedUserIds: grantUserIds,
    guestsOn: guestsOn && canManage,
    role: inviteRole,
    roleChosen,
    busy,
  };
  const invite = resolveShareInvite(inviteInput);

  // A role picked for one target never carries over to another (a guest is always asked): reset it whenever the
  // text or a picked suggestion changes who the invite goes to.
  function retarget(text: string, selected: WorkspaceMemberItem | null) {
    const next = resolveShareInvite({ ...inviteInput, text, selected });
    if (shareInviteTargetKey(next.target) !== shareInviteTargetKey(invite.target)) {
      setRoleChosen(false);
      setInviteRole('viewer');
    }
  }

  // A typed email that already resolves to someone needs no list (and the list would cover the Invite row).
  const listShown = suggestionsOpen && suggestions.length > 0 && !(invite.target && inviteText.trim() !== '');

  async function sendInvite() {
    const target = invite.target;
    const role = invite.role;
    if (!invite.canInvite || !target || role === '') return;
    setNotice(null);
    let message: string | null = null;
    const ok = await run(async () => {
      if (target.kind === 'member') {
        await api.grantPageAccess(pageId, { userId: target.member.userId, role });
      } else {
        const result = await api.inviteGuest(pageId, { email: target.email, role });
        message = guestInviteNotice(result, target.email, role);
      }
    }, true);
    if (ok) {
      setSelectedMember(null);
      setInviteText('');
      setInviteRole('viewer');
      setRoleChosen(false);
      setNotice(message);
    }
    // The box is disabled while busy; focus it once it is enabled again (the effect below).
    refocusInvite.current = true;
  }

  async function run(action: () => Promise<unknown>, accessChanged = false): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await action();
      await refresh();
      if (accessChanged) onAccessChanged?.();
      return true;
    } catch (e) {
      setError(calmError(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function selectMember(member: WorkspaceMemberItem) {
    retarget('', member);
    setSelectedMember(member);
    setInviteText('');
    setSuggestionsOpen(false);
  }

  function onInviteKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown' && suggestions.length > 0) {
      e.preventDefault();
      setSuggestionsOpen(true);
      setActiveSuggestion((cur) => (cur + 1) % suggestions.length);
      return;
    }
    if (e.key === 'ArrowUp' && suggestions.length > 0) {
      e.preventDefault();
      setSuggestionsOpen(true);
      setActiveSuggestion((cur) => (cur - 1 + suggestions.length) % suggestions.length);
      return;
    }
    if (e.key === 'Enter') {
      // A ready invite (a picked member, a typed member email, or a guest with a chosen role) is sent first, so typing
      // a full email and pressing Enter shares it; otherwise Enter picks the highlighted suggestion.
      if (invite.canInvite) {
        e.preventDefault();
        void sendInvite();
        return;
      }
      if (listShown) {
        e.preventDefault();
        selectMember(suggestions[activeSuggestion]);
      }
      return;
    }
    if (e.key === 'Escape' && suggestionsOpen) {
      e.stopPropagation();
      setSuggestionsOpen(false);
    }
  }

  function onDialogKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      if (suggestionsOpen) {
        setSuggestionsOpen(false);
        return;
      }
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'Tab') {
      const container = dialogRef.current;
      if (!container) return;
      // Skip elements inside the hidden tab panel (display:none can't take focus).
      const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null,
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !container.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !container.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  function onTabsKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next: Tab = tab === 'share' ? 'publish' : 'share';
    setTab(next);
    document
      .getElementById(next === 'share' ? 'sp-tab-share' : 'sp-tab-publish')
      ?.focus();
  }

  async function copyLink() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/p/${link.token}`);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Could not copy the link.');
    }
  }

  function contextLine(): { icon: React.ReactNode; text: string } | null {
    if (!access) return null;
    const text = shareContextText(access, workspaceName, teamspaceName);
    if (access.visibility === 'workspace') {
      return { icon: <UsersIcon size={14} />, text };
    }
    if (access.visibility === 'private') {
      const hasPeople =
        access.sharedThroughTable === true ||
        !access.canManage ||
        access.grants.length > 0;
      return { icon: hasPeople ? <UsersIcon size={14} /> : <LockIcon size={14} />, text };
    }
    return { icon: <FolderIcon size={14} />, text };
  }

  const context = contextLine();
  const shareUrl = link ? `${window.location.origin}/p/${link.token}` : '';

  function renderShareTab() {
    if (!access) return null;
    return (
      <div className="sp-body">
        {canManage && (
          <div className="sp-invite">
            <div className="sp-invite-box">
              <UserPlusIcon size={16} />
              <input
                ref={inviteInputRef}
                type="text"
                value={inviteText}
                placeholder={guestsOn ? 'Add people by name or email' : 'Add a member by name or email'}
                aria-label={guestsOn ? 'Add people by name or email' : 'Add a member by name or email'}
                disabled={busy}
                onChange={(e) => {
                  retarget(e.target.value, null);
                  setInviteText(e.target.value);
                  setSelectedMember(null);
                  setNotice(null);
                  setSuggestionsOpen(true);
                  setActiveSuggestion(0);
                }}
                onFocus={() => setSuggestionsOpen(true)}
                onBlur={() => setSuggestionsOpen(false)}
                onKeyDown={onInviteKeyDown}
                autoComplete="off"
              />
              {listShown && (
                <ul className="sp-suggestions" role="listbox" aria-label="Workspace members">
                  {suggestions.map((member, index) => (
                    <li key={member.userId} role="option" aria-selected={index === activeSuggestion}>
                      <button
                        type="button"
                        className={index === activeSuggestion ? 'active' : ''}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => selectMember(member)}
                      >
                        <span className="sp-avatar" aria-hidden="true">
                          {initials(member.user.name)}
                        </span>
                        <span className="sp-suggest-name">{member.user.name}</span>
                        <span className="sp-suggest-email">{member.user.email}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="sp-invite-actions">
              <span className="sp-selected-name">
                {invite.target?.kind === 'member' ? invite.target.member.user.name : invite.target?.email ?? ''}
              </span>
              {invite.target?.kind === 'guest' && <span className="sp-row-role-static">Guest</span>}
              <select
                className="sp-select"
                value={invite.role}
                aria-label="Permission for the invite"
                disabled={busy}
                onChange={(e) => {
                  setInviteRole(e.target.value as PageGrantRole);
                  setRoleChosen(true);
                }}
              >
                {invite.role === '' && (
                  <option value="" disabled>
                    Choose a role
                  </option>
                )}
                <option value="viewer">Can view</option>
                <option value="commenter">Can comment</option>
                <option value="editor">Can edit</option>
              </select>
              <button
                type="button"
                className="sp-primary"
                disabled={!invite.canInvite}
                onClick={() => void sendInvite()}
              >
                {busy ? 'Inviting…' : 'Invite'}
              </button>
            </div>
            {invite.helper && (
              <p className={invite.tone === 'warning' ? 'sp-invite-help sp-invite-warning' : 'sp-invite-help'} role="status">
                {invite.helper}
              </p>
            )}
            {notice && (
              <p className="sp-invite-help" role="status">
                {notice}
              </p>
            )}
          </div>
        )}

        <h4 className="sp-section-label" id="sp-people-label">
          People with access
        </h4>
        <ul className="sp-list" aria-labelledby="sp-people-label" tabIndex={0}>
          {fullAccessMembers.map((member) => (
            <li key={member.userId} className="sp-row">
              <span className="sp-avatar" aria-hidden="true">
                {initials(member.user.name)}
              </span>
              <span className="sp-row-text">
                <span className="sp-row-name">{member.user.name}</span>
                <span className="sp-row-email">{member.user.email}</span>
              </span>
              <span className="sp-row-role-static">Full access</span>
            </li>
          ))}
          {grants.map((grant) => (
            <li key={grant.userId} className="sp-row">
              <span className="sp-avatar" aria-hidden="true">
                {initials(grant.name)}
              </span>
              <span className="sp-row-text">
                <span className="sp-row-name">
                  {grant.name}
                  {grant.guest ? <span className="sp-row-email"> (guest)</span> : null}
                </span>
                <span className="sp-row-email">{grant.email}</span>
              </span>
              {canManage ? (
                <>
                  <select
                    className="sp-select"
                    value={grant.role}
                    aria-label={`Role for ${grant.name}`}
                    disabled={busy}
                    onChange={(e) =>
                      void run(
                        () =>
                          api.grantPageAccess(pageId, {
                            userId: grant.userId,
                            role: e.target.value as PageGrantRole,
                          }),
                        true,
                      )
                    }
                  >
                    <option value="viewer">Can view</option>
                    <option value="commenter">Can comment</option>
                    <option value="editor">Can edit</option>
                  </select>
                  <button
                    type="button"
                    className="sp-remove"
                    disabled={busy}
                    onClick={() =>
                      void run(() => api.revokePageGrant(pageId, grant.userId), true)
                    }
                  >
                    Remove access
                  </button>
                </>
              ) : (
                <span className="sp-row-role-static">{ROLE_LABELS[grant.role]}</span>
              )}
            </li>
          ))}
        </ul>
        {context && (
          <p className="sp-context">
            {context.icon}
            <span>{context.text}</span>
          </p>
        )}
        {error && (
          <p className="sp-error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }

  function renderPublishTab() {
    if (!access) return null;
    return (
      <div className="sp-body">
        <div className="sp-row sp-toggle-row">
          <span className="sp-toggle-label">
            <GlobeIcon size={16} />
            <span>Share to web</span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={link !== null}
            aria-label="Share to web"
            className="sp-switch"
            disabled={busy || !canManage}
            onClick={() =>
              void run(() =>
                link ? api.revokeShare(pageId) : api.createShare(pageId, 'view'),
              )
            }
          >
            <span className="sp-switch-knob" aria-hidden="true" />
          </button>
        </div>

        {link ? (
          <div className="sp-publish-fields">
            <div className="sp-field-row">
              <label className="sp-field-label" htmlFor="sp-permission">
                Permission
              </label>
              <select
                id="sp-permission"
                className="sp-select"
                value={link.permission}
                disabled={busy || !canManage}
                onChange={(e) =>
                  void run(() =>
                    api.updateShare(pageId, { permission: e.target.value as 'view' | 'edit' }),
                  )
                }
              >
                <option value="view">Can view</option>
                <option value="edit">Can edit</option>
              </select>
            </div>

            <div className="sp-field-row">
              <label className="sp-field-label" htmlFor="sp-expiry">
                Link expires
              </label>
              <input
                id="sp-expiry"
                type="date"
                className="sp-date"
                value={expiryDraft}
                disabled={busy || !canManage}
                onChange={(e) => {
                  setExpiryDraft(e.target.value);
                  void run(() =>
                    api.updateShare(pageId, {
                      expiresAt: fromLocalDateInput(e.target.value),
                    }),
                  );
                }}
              />
              <button
                type="button"
                className="sp-link-btn"
                disabled={busy || !canManage || expiryDraft === ''}
                onClick={() => {
                  setExpiryDraft('');
                  void run(() => api.updateShare(pageId, { expiresAt: null }));
                }}
              >
                No expiry
              </button>
            </div>

            <div className="sp-row sp-toggle-row">
              <span className="sp-toggle-label">
                <span className="sp-toggle-title">Search engine indexing</span>
                <span className="sp-toggle-help">
                  Let search engines like Google find and show this page.
                </span>
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={link.allowIndexing}
                aria-label="Search engine indexing"
                className="sp-switch"
                disabled={busy || !canManage}
                onClick={() =>
                  void run(() => api.updateShare(pageId, { allowIndexing: !link.allowIndexing }))
                }
              >
                <span className="sp-switch-knob" aria-hidden="true" />
              </button>
            </div>

            <div className="sp-link-row">
              <span className="sp-link-icon" aria-hidden="true">
                <CheckIcon size={14} />
              </span>
              <input readOnly value={shareUrl} aria-label="Share link" onFocus={(e) => e.target.select()} />
              <button
                type="button"
                className="sp-copy-btn"
                disabled={busy}
                onClick={() => void copyLink()}
              >
                {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                {copied ? 'Copied' : 'Copy link'}
              </button>
              <span className="sp-copy-status" role="status" aria-live="polite">
                {copied ? 'Link copied' : ''}
              </span>
            </div>

            <button
              type="button"
              className="sp-revoke"
              disabled={busy || !canManage}
              onClick={() => void run(() => api.revokeShare(pageId))}
            >
              Revoke link
            </button>
          </div>
        ) : (
          <p className="sp-muted">
            Turn on sharing to create a link anyone with it can open — no Jotbury account needed.
          </p>
        )}
        {error && (
          <p className="sp-error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }

  return createPortal(
    <div
      ref={dialogRef}
      className="sp-popover"
      role="dialog"
      aria-label="Share page"
      style={{ top: position.top, left: position.left, width: position.width }}
      onKeyDown={onDialogKeyDown}
    >
      <div role="tablist" aria-label="Share page" className="sp-tabs" onKeyDown={onTabsKeyDown}>
        <button
          type="button"
          role="tab"
          id="sp-tab-share"
          aria-selected={tab === 'share'}
          aria-controls="sp-panel-share"
          tabIndex={tab === 'share' ? 0 : -1}
          className="sp-tab"
          onClick={() => {
            setTab('share');
            setError(null);
          }}
        >
          Share
        </button>
        <button
          type="button"
          role="tab"
          id="sp-tab-publish"
          aria-selected={tab === 'publish'}
          aria-controls="sp-panel-publish"
          tabIndex={tab === 'publish' ? 0 : -1}
          className="sp-tab"
          onClick={() => {
            setTab('publish');
            setError(null);
          }}
        >
          Publish
        </button>
      </div>

      {access === null && loadError === null ? (
        <p className="sp-muted" role="status">
          Loading…
        </p>
      ) : loadError ? (
        <p className="sp-error" role="alert">
          {loadError}
        </p>
      ) : (
        <>
          <div
            role="tabpanel"
            id="sp-panel-share"
            aria-labelledby="sp-tab-share"
            hidden={tab !== 'share'}
          >
            {renderShareTab()}
          </div>
          <div
            role="tabpanel"
            id="sp-panel-publish"
            aria-labelledby="sp-tab-publish"
            hidden={tab !== 'publish'}
          >
            {renderPublishTab()}
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}
