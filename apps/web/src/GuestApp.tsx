// Guests (the guests design, behind JOTBURY_GUESTS on the server): the app for someone who is a member of no
// workspace but holds shared pages. A "Shared with me" list and the page itself (editor for their role, comments
// for commenters and editors). No workspace tree, search, teamspaces, trash, settings, history, Share or page
// menu. Built only from the existing sidebar, page and comment classes: no new visual language.
import { useCallback, useEffect, useState } from 'react';
import { api, type GuestPage } from './api.ts';
import { readWhilePossible } from './read-until-loaded.ts';
import { PageEditor } from './Editor.tsx';
import { guestCommentReplies, initialSharedPageId, sharedPagesList, type SharedGroup } from '@jotbury/shared';

interface GuestComment {
  id: string;
  body: string;
  author: { name: string };
  createdAt: string;
  deleted: boolean;
  /** Present on thread roots only: a reply carries no replies of its own. */
  replies?: GuestComment[];
}

function GuestComments({ pageId, canComment }: { pageId: string; canComment: boolean }) {
  const [threads, setThreads] = useState<GuestComment[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setThreads(await api.guestComments(pageId));
      setError(null);
    } catch {
      setError('Could not load comments.');
    }
  }, [pageId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function send() {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      await api.guestAddComment(pageId, body);
      setDraft('');
      await load();
    } catch {
      setError('Could not add the comment.');
    } finally {
      setBusy(false);
    }
  }

  const renderOne = (c: GuestComment, root: boolean) => (
    <div key={c.id} className={`comment-item ${root ? 'comment-root' : 'comment-reply'}`}>
      <div className="comment-item-head">
        <div className="comment-meta">
          <span className="comment-author">{c.author.name}</span>
        </div>
      </div>
      <p>{c.deleted ? 'Deleted comment' : c.body}</p>
      {guestCommentReplies(c, root).map((r) => renderOne(r, false))}
    </div>
  );

  return (
    <aside className="comments-panel" aria-label="Comments">
      <div className="comments-panel-header">
        <div className="comments-panel-title-wrap">
          <h2 className="comments-panel-title">Comments</h2>
        </div>
      </div>
      <div className="comments-panel-body">
        {error && <p className="comments-error">{error}</p>}
        {threads.length === 0 ? <p className="comments-empty">No comments yet.</p> : threads.map((t) => renderOne(t, true))}
      </div>
      <div className="comments-panel-footer">
        {canComment ? (
          <div className="comment-composer">
            <textarea
              className="comment-textarea"
              value={draft}
              placeholder="Add a comment"
              aria-label="Add a comment"
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className="comment-composer-actions">
              <button type="button" className="comment-btn-send" disabled={busy || draft.trim() === ''} onClick={() => void send()}>
                Comment
              </button>
            </div>
          </div>
        ) : (
          <p className="comments-readonly-note">You can view this page.</p>
        )}
      </div>
    </aside>
  );
}

/**
 * The "Shared with me" sidebar list. The guest app shows it; a member who is also a guest elsewhere sees the same
 * list in their normal sidebar (section 1 of the guests design). Existing sidebar classes only.
 */
export function SharedWithMeSection({
  groups,
  activeId,
  onSelect,
}: {
  groups: SharedGroup[];
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  const list = sharedPagesList(groups);
  return (
    <section className="fav-section" aria-label="Shared with me">
      <div className="fav-header">
        <span className="fav-toggle">Shared with me</span>
      </div>
      {list.map((g) => (
        <div key={g.workspaceName} className="fav-list" role="list" aria-label={g.workspaceName}>
          <p className="muted small">{g.workspaceName}</p>
          {g.items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="listitem"
              className={`page-row ${activeId === item.id ? 'active' : ''}`}
              onClick={() => onSelect(item.id)}
            >
              <span className="page-icon" aria-hidden>
                {item.icon || ''}
              </span>
              <span className="search-hit-name">{item.label}</span>
            </button>
          ))}
        </div>
      ))}
    </section>
  );
}

export function GuestApp({
  groups,
  onSignOut,
  initialPageId,
  onExit,
}: {
  groups: SharedGroup[];
  onSignOut: () => void;
  /** A member opening one of their shared pages: that page first (else the share link's page or the first one). */
  initialPageId?: string;
  /** A member in the guest view: back to their workspaces. Absent for someone who is only a guest. */
  onExit?: () => void;
}) {
  const [activeId, setActiveId] = useState<string | null>(
    () => initialPageId ?? initialSharedPageId(sharedPagesList(groups), window.location.search),
  );
  const [page, setPage] = useState<GuestPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!activeId) return;
    setPage(null);
    return readWhilePossible(
      () => api.guestPage(activeId),
      (p) => {
        setPage(p);
        setError(null);
      },
      (saidNo) => saidNo && setError('This page is no longer shared with you.'),
    );
  }, [activeId]);

  return (
    <div className="layout">
      <aside className="sidebar">
        <SharedWithMeSection groups={groups} activeId={activeId} onSelect={setActiveId} />
        {onExit && (
          <button type="button" className="btn-ghost-sm" onClick={onExit}>
            Back to workspace
          </button>
        )}
        <button type="button" className="btn-ghost-sm" onClick={onSignOut}>
          Sign out
        </button>
      </aside>
      <main className="content">
        {error && <p className="muted">{error}</p>}
        {page && (
          <div className="page-workspace-split">
            <div className="page-workspace-main">
              <PageEditor
                key={page.id}
                workspaceId=""
                pageId={page.id}
                title={page.title}
                icon={page.icon}
                onUpdatePage={() => Promise.resolve(false)}
                myRole={page.role === 'editor' ? 'editor' : 'viewer'}
                guestRole={page.role}
              />
            </div>
            <GuestComments pageId={page.id} canComment={page.role !== 'viewer'} />
          </div>
        )}
      </main>
    </div>
  );
}
