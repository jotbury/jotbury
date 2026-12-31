import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type CommentItem,
  type CommentThread,
  type CommentUser,
  type WorkspaceMemberItem,
  type WorkspaceRole,
} from './api.ts';
import {
  CheckIcon,
  CloseIcon,
  EditIcon,
  ReopenIcon,
  SendIcon,
  TrashIcon,
} from './icons.tsx';

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function formatRelativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(then).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function findMentionTrigger(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (query.length > 40 || /[\r\n]/.test(query)) return null;
  return { start: at, query };
}

function renderCommentBody(body: string, mentions: CommentUser[]) {
  if (mentions.length === 0) return body;
  const names = mentions
    .map((m) => m.name.trim())
    .filter((n) => n.length > 0)
    .sort((a, b) => b.length - a.length);
  if (names.length === 0) return body;

  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(@(?:${escaped.join('|')}))`, 'g');
  const parts = body.split(re);
  if (parts.length === 1) return body;

  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <span key={idx} className="comment-mention">
        {part}
      </span>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

interface MentionComposerProps {
  placeholder: string;
  submitLabel: string;
  members: WorkspaceMemberItem[];
  busy: boolean;
  autoFocus?: boolean;
  focusTrigger?: string | null;
  onSubmit: (body: string, mentionIds: string[]) => Promise<boolean>;
  onCancel?: () => void;
}

function MentionComposer({
  placeholder,
  submitLabel,
  members,
  busy,
  autoFocus = false,
  focusTrigger = null,
  onSubmit,
  onCancel,
}: MentionComposerProps) {
  const [text, setText] = useState('');
  const [selectedMentions, setSelectedMentions] = useState<CommentUser[]>([]);
  const [trigger, setTrigger] = useState<{ start: number; query: string } | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (autoFocus || focusTrigger) textareaRef.current?.focus();
  }, [autoFocus, focusTrigger]);

  const candidates = useMemo(() => {
    if (!trigger || members.length === 0) return [];
    const q = trigger.query.trim().toLowerCase();
    return members
      .filter((m) => {
        if (!q) return true;
        return (
          m.user.name.toLowerCase().includes(q) || m.user.email.toLowerCase().includes(q)
        );
      })
      .slice(0, 6);
  }, [trigger, members]);

  useEffect(() => {
    setActiveIdx(0);
  }, [trigger?.query]);

  function handleChange(val: string, caret: number) {
    setText(val);
    setTrigger(findMentionTrigger(val, caret));
    setSelectedMentions((prev) => prev.filter((m) => val.includes(`@${m.name}`)));
  }

  function insertMention(member: WorkspaceMemberItem) {
    if (!trigger) return;
    const caret = textareaRef.current?.selectionStart ?? text.length;
    const before = text.slice(0, trigger.start);
    const after = text.slice(caret);
    const token = `@${member.user.name} `;
    const next = `${before}${token}${after}`;
    setText(next);
    setTrigger(null);
    setSelectedMentions((prev) => {
      if (prev.some((m) => m.id === member.user.id) || prev.length >= 10) return prev;
      return [...prev, { id: member.user.id, name: member.user.name }];
    });
    const nextPos = before.length + token.length;
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextPos, nextPos);
    });
  }

  async function doSubmit() {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    const mentionIds = selectedMentions
      .filter((m) => trimmed.includes(`@${m.name}`))
      .map((m) => m.id);
    const ok = await onSubmit(trimmed, mentionIds);
    if (ok) {
      setText('');
      setSelectedMentions([]);
      setTrigger(null);
    }
  }

  return (
    <div className="comment-composer">
      {candidates.length > 0 && (
        <div className="mention-menu" role="listbox" aria-label="Mention a member">
          {candidates.map((m, idx) => (
            <button
              key={m.user.id}
              type="button"
              role="option"
              aria-selected={idx === activeIdx}
              className={`mention-option ${idx === activeIdx ? 'active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                insertMention(m);
              }}
            >
              <span className="comment-avatar comment-avatar-sm" aria-hidden="true">
                {initialsFor(m.user.name)}
              </span>
              <span className="mention-option-name">{m.user.name}</span>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={textareaRef}
        className="comment-textarea"
        rows={2}
        maxLength={4000}
        value={text}
        placeholder={placeholder}
        disabled={busy}
        onChange={(e) => handleChange(e.target.value, e.target.selectionStart)}
        onKeyDown={(e) => {
          if (candidates.length > 0) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActiveIdx((i) => (i + 1) % candidates.length);
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActiveIdx((i) => (i - 1 + candidates.length) % candidates.length);
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              insertMention(candidates[activeIdx]);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setTrigger(null);
              return;
            }
          }
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void doSubmit();
          } else if (e.key === 'Escape' && onCancel) {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <div className="comment-composer-actions">
        {onCancel && (
          <button type="button" className="comment-btn-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
        <button
          type="button"
          className="comment-btn-send"
          onClick={() => void doSubmit()}
          disabled={busy || text.trim().length === 0}
          aria-label={submitLabel}
        >
          <SendIcon size={15} />
          <span>{submitLabel}</span>
        </button>
      </div>
    </div>
  );
}

interface CommentRowProps {
  comment: CommentItem;
  isThreadRoot: boolean;
  currentUserId: string | null;
  role: WorkspaceRole;
  onEdit: (id: string, body: string) => Promise<boolean>;
  onDelete: (id: string) => Promise<void>;
  onToggleResolve?: (id: string, resolved: boolean) => Promise<void>;
}

function CommentRow({
  comment,
  isThreadRoot,
  currentUserId,
  role,
  onEdit,
  onDelete,
  onToggleResolve,
}: CommentRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const canComment = role !== 'viewer';
  const isAuthor = currentUserId !== null && comment.author.id === currentUserId;
  const isEditorPlus = role === 'owner' || role === 'admin' || role === 'editor';
  const isAdminPlus = role === 'owner' || role === 'admin';

  const canEdit = !comment.deleted && isAuthor && canComment;
  const canDelete = !comment.deleted && (isAdminPlus || (isAuthor && canComment));
  const canResolve = isThreadRoot && (isEditorPlus || (isAuthor && canComment));

  async function saveEdit() {
    const trimmed = draft.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    const ok = await onEdit(comment.id, trimmed);
    setBusy(false);
    if (ok) setEditing(false);
  }

  async function handleDelete() {
    setBusy(true);
    await onDelete(comment.id);
    setBusy(false);
    setConfirmDelete(false);
  }

  async function handleToggleResolve() {
    if (!onToggleResolve) return;
    setBusy(true);
    await onToggleResolve(comment.id, comment.resolvedAt === null);
    setBusy(false);
  }

  return (
    <div className={`comment-item ${isThreadRoot ? 'comment-root' : 'comment-reply'}`}>
      <div className="comment-item-head">
        <span className="comment-avatar" aria-hidden="true">
          {initialsFor(comment.author.name)}
        </span>
        <div className="comment-meta">
          <span className="comment-author">{comment.author.name}</span>
          <span className="comment-time" title={comment.createdAt}>
            {formatRelativeTime(comment.createdAt)}
          </span>
          {comment.editedAt && !comment.deleted && <span className="comment-edited">(edited)</span>}
        </div>
        <div className="comment-row-actions">
          {canResolve && onToggleResolve && (
            <button
              type="button"
              className="comment-icon-btn"
              disabled={busy}
              onClick={() => void handleToggleResolve()}
              title={comment.resolvedAt ? 'Reopen thread' : 'Resolve thread'}
              aria-label={comment.resolvedAt ? 'Reopen thread' : 'Resolve thread'}
            >
              {comment.resolvedAt ? <ReopenIcon size={15} /> : <CheckIcon size={15} />}
            </button>
          )}
          {canEdit && !editing && (
            <button
              type="button"
              className="comment-icon-btn"
              disabled={busy}
              onClick={() => {
                setDraft(comment.body);
                setEditing(true);
                setConfirmDelete(false);
              }}
              title="Edit comment"
              aria-label="Edit comment"
            >
              <EditIcon size={15} />
            </button>
          )}
          {canDelete && !confirmDelete && (
            <button
              type="button"
              className="comment-icon-btn comment-icon-btn-danger"
              disabled={busy}
              onClick={() => {
                setConfirmDelete(true);
                setEditing(false);
              }}
              title="Delete comment"
              aria-label="Delete comment"
            >
              <TrashIcon size={15} />
            </button>
          )}
        </div>
      </div>

      {confirmDelete && (
        <div className="comment-inline-confirm" role="alert">
          <span>Delete this comment?</span>
          <div className="comment-inline-confirm-btns">
            <button
              type="button"
              className="comment-btn-danger"
              disabled={busy}
              onClick={() => void handleDelete()}
            >
              Delete
            </button>
            <button
              type="button"
              className="comment-btn-ghost"
              disabled={busy}
              onClick={() => setConfirmDelete(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {editing ? (
        <div className="comment-edit-box">
          <textarea
            className="comment-textarea"
            rows={2}
            maxLength={4000}
            value={draft}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void saveEdit();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setEditing(false);
              }
            }}
          />
          <div className="comment-composer-actions">
            <button
              type="button"
              className="comment-btn-ghost"
              disabled={busy}
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="comment-btn-send"
              disabled={busy || draft.trim().length === 0}
              onClick={() => void saveEdit()}
            >
              Save
            </button>
          </div>
        </div>
      ) : comment.deleted ? (
        <p className="comment-body comment-deleted">Comment deleted</p>
      ) : (
        <p className="comment-body">{renderCommentBody(comment.body, comment.mentions)}</p>
      )}
    </div>
  );
}

export interface CommentsPanelProps {
  workspaceId: string;
  pageId: string;
  currentUserId: string | null;
  pendingAnchor?: { quote: string; blockId: string } | null;
  onClearPendingAnchor?: () => void;
  activeThreadId?: string | null;
  unmatchedThreadIds?: Set<string>;
  onSelectThread?: (threadId: string) => void;
  onThreadsChanged?: (threads: CommentThread[]) => void;
  onClose: () => void;
}

export function CommentsPanel({
  workspaceId,
  pageId,
  currentUserId,
  pendingAnchor = null,
  onClearPendingAnchor,
  activeThreadId = null,
  unmatchedThreadIds,
  onSelectThread,
  onThreadsChanged,
  onClose,
}: CommentsPanelProps) {
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const [role, setRole] = useState<WorkspaceRole>('viewer');
  const [members, setMembers] = useState<WorkspaceMemberItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [replyingTo, setReplyingTo] = useState<string | null>(null);
  const [resolvedExpanded, setResolvedExpanded] = useState(false);
  const threadRefs = useRef<Record<string, HTMLElement | null>>({});

  const onThreadsChangedRef = useRef(onThreadsChanged);
  onThreadsChangedRef.current = onThreadsChanged;

  const loadComments = useCallback(async () => {
    setError(null);
    try {
      const res = await api.listComments(pageId);
      setThreads(res.threads);
      setRole(res.role);
      onThreadsChangedRef.current?.(res.threads);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load comments.');
    } finally {
      setLoading(false);
    }
  }, [pageId]);

  useEffect(() => {
    setLoading(true);
    setReplyingTo(null);
    setActionError(null);
    void loadComments();
  }, [loadComments]);

  // Load workspace members for @-mention autocomplete; degrade gracefully if unavailable.
  useEffect(() => {
    let live = true;
    api
      .listMembers(workspaceId)
      .then((list) => {
        if (live && Array.isArray(list)) setMembers(list);
      })
      .catch(() => {
        if (live) setMembers([]);
      });
    return () => {
      live = false;
    };
  }, [workspaceId]);

  const openThreads = useMemo(() => threads.filter((t) => t.resolvedAt === null), [threads]);
  const resolvedThreads = useMemo(() => threads.filter((t) => t.resolvedAt !== null), [threads]);
  const canComment = role !== 'viewer';

  useEffect(() => {
    if (!activeThreadId) return;
    if (resolvedThreads.some((t) => t.id === activeThreadId)) {
      setResolvedExpanded(true);
    }
    const el = threadRefs.current[activeThreadId];
    if (el) {
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'nearest' });
    }
  }, [activeThreadId, resolvedThreads]);

  async function handleCreate(body: string, mentions: string[], parentId?: string): Promise<boolean> {
    setBusy(true);
    setActionError(null);
    try {
      await api.createComment(pageId, {
        body,
        ...(parentId ? { parentId } : {}),
        ...(!parentId && pendingAnchor
          ? { blockId: pendingAnchor.blockId, anchorQuote: pendingAnchor.quote }
          : {}),
        ...(mentions.length > 0 ? { mentions } : {}),
      });
      await loadComments();
      if (parentId) setReplyingTo(null);
      else onClearPendingAnchor?.();
      return true;
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not post comment.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleEdit(id: string, body: string): Promise<boolean> {
    setActionError(null);
    try {
      await api.updateComment(id, body);
      await loadComments();
      return true;
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not update comment.');
      return false;
    }
  }

  async function handleDelete(id: string): Promise<void> {
    setActionError(null);
    try {
      await api.deleteComment(id);
      await loadComments();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not delete comment.');
    }
  }

  async function handleToggleResolve(id: string, resolve: boolean): Promise<void> {
    setActionError(null);
    try {
      if (resolve) await api.resolveComment(id);
      else await api.reopenComment(id);
      await loadComments();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not update thread.');
    }
  }

  function renderThread(thread: CommentThread) {
    const isResolved = thread.resolvedAt !== null;
    const isActive = activeThreadId === thread.id;
    const isStale = Boolean(!isResolved && thread.anchorQuote && unmatchedThreadIds?.has(thread.id));
    return (
      <article
        key={thread.id}
        ref={(el) => {
          threadRefs.current[thread.id] = el;
        }}
        className={`comment-thread ${isResolved ? 'comment-thread-resolved' : ''} ${isActive ? 'comment-thread-active' : ''}`}
      >
        {thread.anchorQuote && (
          <button
            type="button"
            className="comment-anchor-quote"
            onClick={() => onSelectThread?.(thread.id)}
            title="Jump to highlighted text"
          >
            <span className="comment-anchor-quote-text">{thread.anchorQuote}</span>
            {isStale && <span className="comment-anchor-stale">Original text changed</span>}
          </button>
        )}
        <CommentRow
          comment={thread}
          isThreadRoot
          currentUserId={currentUserId}
          role={role}
          onEdit={handleEdit}
          onDelete={handleDelete}
          onToggleResolve={handleToggleResolve}
        />
        {thread.replies.length > 0 && (
          <div className="comment-replies">
            {thread.replies.map((reply) => (
              <CommentRow
                key={reply.id}
                comment={reply}
                isThreadRoot={false}
                currentUserId={currentUserId}
                role={role}
                onEdit={handleEdit}
                onDelete={handleDelete}
              />
            ))}
          </div>
        )}
        {canComment && !isResolved && (
          <div className="comment-reply-footer">
            {replyingTo === thread.id ? (
              <MentionComposer
                placeholder="Write a reply…"
                submitLabel="Reply"
                members={members}
                busy={busy}
                autoFocus
                onSubmit={(body, mentions) => handleCreate(body, mentions, thread.id)}
                onCancel={() => setReplyingTo(null)}
              />
            ) : (
              <button
                type="button"
                className="comment-reply-trigger"
                onClick={() => setReplyingTo(thread.id)}
              >
                Reply…
              </button>
            )}
          </div>
        )}
      </article>
    );
  }

  return (
    <aside className="comments-panel" aria-label="Comments">
      <div className="comments-panel-header">
        <div className="comments-panel-title-wrap">
          <h2 className="comments-panel-title">Comments</h2>
          {openThreads.length > 0 && (
            <span className="comments-count-pill">{openThreads.length}</span>
          )}
        </div>
        <button
          type="button"
          className="comment-icon-btn"
          onClick={onClose}
          aria-label="Close comments"
          title="Close comments"
        >
          <CloseIcon size={16} />
        </button>
      </div>

      {actionError && (
        <div className="comments-error" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="comment-btn-ghost"
            onClick={() => setActionError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="comments-panel-body">
        {loading ? (
          <p className="comments-empty">Loading comments…</p>
        ) : error ? (
          <div className="comments-error-block">
            <p>{error}</p>
            <button type="button" className="comment-btn-ghost" onClick={() => void loadComments()}>
              Try again
            </button>
          </div>
        ) : threads.length === 0 ? (
          <div className="comments-empty">
            <p>No comments yet.</p>
            <p className="comments-empty-sub">Start a discussion about this page.</p>
          </div>
        ) : (
          <>
            {openThreads.length > 0 ? (
              <section className="comments-group" aria-label="Open comments">
                {openThreads.map(renderThread)}
              </section>
            ) : (
              <p className="comments-empty-inline">No open comments.</p>
            )}

            {resolvedThreads.length > 0 && (
              <section className="comments-resolved-section" aria-label="Resolved comments">
                <button
                  type="button"
                  className="comments-resolved-toggle"
                  aria-expanded={resolvedExpanded}
                  onClick={() => setResolvedExpanded((v) => !v)}
                >
                  <span>
                    {resolvedExpanded ? 'Hide' : 'Show'} resolved ({resolvedThreads.length})
                  </span>
                </button>
                {resolvedExpanded && (
                  <div className="comments-group">{resolvedThreads.map(renderThread)}</div>
                )}
              </section>
            )}
          </>
        )}
      </div>

      <div className="comments-panel-footer">
        {canComment ? (
          <>
            <span className="comments-composer-label">
              {pendingAnchor ? 'Comment on selected text' : 'Comment on this page'}
            </span>
            {pendingAnchor && (
              <div className="comment-pending-anchor">
                <span className="comment-pending-anchor-quote">{pendingAnchor.quote}</span>
                <button
                  type="button"
                  className="comment-icon-btn"
                  onClick={() => onClearPendingAnchor?.()}
                  aria-label="Clear quoted text"
                  title="Clear quoted text"
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            )}
            <MentionComposer
              placeholder="Add a comment… Type @ to mention"
              submitLabel="Comment"
              members={members}
              busy={busy}
              focusTrigger={pendingAnchor ? `${pendingAnchor.blockId}:${pendingAnchor.quote}` : null}
              onSubmit={(body, mentions) => handleCreate(body, mentions)}
            />
          </>
        ) : (
          <p className="comments-readonly-note">
            Viewers can read comments but cannot post or reply.
          </p>
        )}
      </div>
    </aside>
  );
}
