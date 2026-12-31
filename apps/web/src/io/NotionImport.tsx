import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  NOTION_IMPORT_MAX_CHOSEN,
  type NotionImportFindings,
  type NotionImportItem,
  type NotionImportStatus,
} from '@jotbury/shared';
import { api, ApiError } from '../api.ts';
import {
  buildTree,
  chosenIds,
  failureText,
  missedText,
  noteText,
  refusalText,
  type NotionImportTreeNode,
} from './notion-import-words.ts';

const POLL_MS = 1500;
/** The server keeps an import in memory only: this is what a restart looks like from here. */
const GONE_TEXT = 'The import is no longer running, probably because the server was restarted. What had been copied stays.';

function isPollingStep(step: NotionImportStatus['step']): boolean {
  return step === 'listing' || step === 'reading' || step === 'importing';
}

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 409) return refusalText(err.message);
    if (err.status === 400) return 'Check your input and try again.';
    if (err.status === 429) return 'Too many attempts. Please wait a moment and try again.';
    return refusalText(err.message);
  }
  return 'Could not reach the server. Please try again.';
}

function FindingsSummary({ findings, done = false }: { findings: NotionImportFindings; done?: boolean }) {
  const { counts, notes, missed, missedMore } = findings;
  return (
    <div className="ni-findings">
      <div className="ni-counts">
        <span>{counts.pages} {counts.pages === 1 ? 'page' : 'pages'}</span>
        <span>{counts.tables} {counts.tables === 1 ? 'table' : 'tables'}</span>
        <span>{counts.rows} {counts.rows === 1 ? 'row' : 'rows'}</span>
        <span>{counts.files} {counts.files === 1 ? 'file' : 'files'}</span>
      </div>

      {notes.length > 0 && (
        <div className="ni-section">
          <h4 className="ni-subheading">{done ? 'What is different' : 'What will be different'}</h4>
          <ul className="io-warnings">
            {notes.map((n) => (
              <li key={n.kind}>{noteText(n.kind, n.count)}</li>
            ))}
          </ul>
        </div>
      )}

      {(missed.length > 0 || missedMore > 0) && (
        <div className="ni-section">
          <h4 className="ni-subheading">{done ? 'What was not copied' : 'What cannot be copied'}</h4>
          <ul className="io-errors">
            {missed.map((m, idx) => (
              <li key={`${m.kind}-${m.code}-${idx}`}>{missedText(m)}</li>
            ))}
            {missedMore > 0 && <li>And {missedMore} more.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

function TreeCheckbox({
  node,
  depth,
  ticked,
  ancestorTicked,
  onToggle,
}: {
  node: NotionImportTreeNode;
  depth: number;
  ticked: ReadonlySet<string>;
  ancestorTicked: boolean;
  onToggle: (id: string) => void;
}) {
  const isChecked = ancestorTicked || ticked.has(node.id);
  const label = node.title.trim() || (node.kind === 'table' ? 'Untitled table' : 'Untitled');
  return (
    <li className="ni-tree-node">
      <label className="ni-tree-row" style={{ paddingLeft: `${depth * 18}px` }}>
        <input
          type="checkbox"
          className="ni-checkbox"
          checked={isChecked}
          disabled={ancestorTicked}
          onChange={() => onToggle(node.id)}
        />
        <span className="ni-tree-title">{label}</span>
        {node.kind === 'table' && <span className="ni-tree-kind">Table</span>}
      </label>
      {node.children.length > 0 && (
        <ul className="ni-tree-children">
          {node.children.map((child) => (
            <TreeCheckbox
              key={child.id}
              node={child}
              depth={depth + 1}
              ticked={ticked}
              ancestorTicked={isChecked}
              onToggle={onToggle}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function NotionImport({
  workspaceId,
  onImported,
  onClose,
  onRunning,
}: {
  workspaceId: string;
  onImported: (firstPageId: string | null) => Promise<void> | void;
  onClose: () => void;
  onRunning: (running: boolean) => void;
}) {
  const [status, setStatus] = useState<NotionImportStatus | null>(null);
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState<Set<string>>(() => new Set());
  const [confirmStop, setConfirmStop] = useState(false);
  const [wantsNewImport, setWantsNewImport] = useState(false);

  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const actionInFlightRef = useRef(false);
  const cancelledRef = useRef(false);
  const refreshedJobRef = useRef<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const lastStepRef = useRef<string | null>(null);

  const effectiveStep = wantsNewImport ? 'none' : (status?.step ?? null);

  useEffect(() => {
    mountedRef.current = true;
    const seq = ++seqRef.current;
    api
      .notionImport(workspaceId)
      .then((next) => {
        if (!mountedRef.current || seq !== seqRef.current) return;
        setStatus(next);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current || seq !== seqRef.current) return;
        setError(errorMessage(err));
        setStatus({ job: '', step: 'none' });
      });
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      onRunning(false);
    };
  }, [workspaceId, onRunning]);

  // Keep parent informed whether a Notion import is running.
  useEffect(() => {
    const running = Boolean(status && isPollingStep(status.step));
    onRunning(running);
  }, [status, onRunning]);

  // Poll every 1.5s while listing, reading, or importing.
  useEffect(() => {
    if (!status || !isPollingStep(status.step)) return;
    let active = true;
    let asking = false;
    const timer = window.setInterval(() => {
      // One question at a time: a slow answer is waited for, not replaced by the next question.
      if (!active || asking || actionInFlightRef.current) return;
      asking = true;
      const seq = seqRef.current;
      api
        .notionImport(workspaceId)
        .then((next) => {
          if (!mountedRef.current || !active || seq !== seqRef.current) return;
          if (next.step === 'none') setError(GONE_TEXT);
          setStatus(next);
        })
        .catch((err: unknown) => {
          if (!mountedRef.current || !active || seq !== seqRef.current) return;
          // Not allowed any more. Anything else may pass: asked again at the next tick.
          if (!(err instanceof ApiError) || ![403, 404].includes(err.status)) return;
          setError('You can no longer import into this workspace. An import that was running is stopped.');
          setStatus({ job: '', step: 'none' });
        })
        .finally(() => (asking = false));
    }, POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [workspaceId, status?.step, status?.job]);

  // Refresh the sidebar once when 'done' is first seen for a job.
  useEffect(() => {
    if (!status || status.step !== 'done' || wantsNewImport) return;
    if (refreshedJobRef.current === status.job) return;
    refreshedJobRef.current = status.job;
    void onImported(null);
  }, [status, wantsNewImport, onImported]);

  // Reset inline stop confirmation when leaving the importing step.
  useEffect(() => {
    if (status?.step !== 'importing') setConfirmStop(false);
  }, [status?.step]);

  // Reset selection when a new choose list arrives.
  useEffect(() => {
    if (status?.step === 'choose') setTicked(new Set());
  }, [status?.job, status?.step]);

  // Move focus to the step heading whenever the visible step changes.
  useEffect(() => {
    if (!effectiveStep) return;
    if (lastStepRef.current !== null && lastStepRef.current !== effectiveStep) {
      headingRef.current?.focus();
    }
    lastStepRef.current = effectiveStep;
  }, [effectiveStep]);

  async function runAction(fn: () => Promise<NotionImportStatus>, onSuccess?: () => void) {
    const seq = ++seqRef.current;
    actionInFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      if (!mountedRef.current || seq !== seqRef.current) return;
      setStatus(next);
      onSuccess?.();
    } catch (err) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError(errorMessage(err));
      // Refused because it is somewhere else by now: show where.
      if (err instanceof ApiError && err.status === 409) {
        const now = await api.notionImport(workspaceId).catch(() => null);
        if (now && mountedRef.current && seq === seqRef.current) setStatus(now);
      }
    } finally {
      if (seq === seqRef.current) {
        actionInFlightRef.current = false;
        setBusy(false);
      }
    }
  }

  function handleConnect(e: FormEvent) {
    e.preventDefault();
    const secret = key.trim();
    if (!secret || busy) return;
    // Clear the key from state immediately as soon as it is sent.
    setKey('');
    void runAction(
      async () => {
        cancelledRef.current = false;
        const next = await api.notionImportConnect(workspaceId, secret);
        // Cancelled before the server had answered: it must not keep the key.
        return cancelledRef.current ? api.notionImportStop(workspaceId, next.job) : next;
      },
      () => setWantsNewImport(false),
    );
  }

  function handleToggle(id: string) {
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const items: NotionImportItem[] = status?.step === 'choose' ? status.items : [];
  const tree = useMemo(() => buildTree(items), [items]);
  const selectedTopIds = useMemo(() => chosenIds(ticked, items), [ticked, items]);
  const allRootsSelected = tree.length > 0 && tree.every((r) => ticked.has(r.id));

  function handleSelectAll() {
    if (allRootsSelected) {
      setTicked(new Set());
    } else {
      setTicked(new Set(tree.map((r) => r.id)));
    }
  }

  function handleRead() {
    if (!status || status.step !== 'choose') return;
    if (selectedTopIds.length === 0 || selectedTopIds.length > NOTION_IMPORT_MAX_CHOSEN) return;
    void runAction(() => api.notionImportRead(workspaceId, status.job, selectedTopIds));
  }

  function handleStart() {
    if (!status || status.step !== 'preview') return;
    void runAction(() => api.notionImportStart(workspaceId, status.job));
  }

  function handleStop() {
    if (!status || !status.job) return;
    setConfirmStop(false);
    void runAction(() => api.notionImportStop(workspaceId, status.job));
  }

  if (!status) {
    return (
      <div className="ni-step" aria-live="polite">
        <p className="small muted">Checking for an import in progress…</p>
      </div>
    );
  }

  if (wantsNewImport || status.step === 'none') {
    return (
      <form className="ni-step" onSubmit={handleConnect}>
        <h3 ref={headingRef} tabIndex={-1} className="ni-heading">
          Connect to Notion
        </h3>
        <ol className="ni-steps-list">
          <li>
            Open{' '}
            <a
              href="https://www.notion.so/profile/integrations"
              target="_blank"
              rel="noreferrer"
              className="ni-link"
            >
              notion.so/profile/integrations
            </a>{' '}
            and make a new internal integration.
          </li>
          <li>Copy its secret.</li>
          <li>
            In Notion, open each page you want to bring over, choose <code>...</code> &gt;{' '}
            Connections, and add the integration.
          </li>
        </ol>
        <p className="small muted ni-note">
          The key is used for this import only and is never saved.
        </p>
        <div className="ni-field">
          <label htmlFor="notion-import-key" className="ni-label">
            Notion key
          </label>
          <input
            id="notion-import-key"
            name="notion-key"
            type="password"
            className="ni-input"
            autoComplete="off"
            value={key}
            disabled={busy}
            onChange={(e) => setKey(e.target.value)}
          />
        </div>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="io-modal-actions">
          <button
            type="button"
            className="io-btn-secondary"
            onClick={() => {
              cancelledRef.current = true;
              onClose();
            }}
          >
            Cancel
          </button>
          <button type="submit" className="io-btn-primary" disabled={!key.trim() || busy}>
            {busy ? 'Connecting…' : 'Continue'}
          </button>
        </div>
      </form>
    );
  }

  if (status.step === 'listing') {
    return (
      <div className="ni-step">
        <h3 ref={headingRef} tabIndex={-1} className="ni-heading">
          Connecting to Notion
        </h3>
        <p className="small muted" aria-live="polite">
          Looking up pages and tables in Notion…
        </p>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="io-modal-actions">
          <button type="button" className="io-btn-secondary" disabled={busy} onClick={handleStop}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  if (status.step === 'choose') {
    const overLimit = selectedTopIds.length > NOTION_IMPORT_MAX_CHOSEN;
    return (
      <div className="ni-step">
        <h3 ref={headingRef} tabIndex={-1} className="ni-heading">
          Choose pages and tables
        </h3>
        <div className="ni-choose-bar">
          <label className="ni-select-all">
            <input
              type="checkbox"
              className="ni-checkbox"
              checked={allRootsSelected}
              onChange={handleSelectAll}
            />
            <span>Select all</span>
          </label>
          <span className="small muted" aria-live="polite">
            {selectedTopIds.length} selected (max {NOTION_IMPORT_MAX_CHOSEN.toLocaleString()})
          </span>
        </div>
        <div className="io-preview-box ni-tree-box">
          <ul className="ni-tree-list">
            {tree.map((node) => (
              <TreeCheckbox
                key={node.id}
                node={node}
                depth={0}
                ticked={ticked}
                ancestorTicked={false}
                onToggle={handleToggle}
              />
            ))}
          </ul>
        </div>
        {overLimit && (
          <div className="error" role="alert">
            Select at most {NOTION_IMPORT_MAX_CHOSEN.toLocaleString()} items at a time.
          </div>
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="io-modal-actions">
          <button type="button" className="io-btn-secondary" disabled={busy} onClick={handleStop}>
            Cancel
          </button>
          <button
            type="button"
            className="io-btn-primary"
            disabled={busy || selectedTopIds.length === 0 || overLimit}
            onClick={handleRead}
          >
            Continue
          </button>
        </div>
      </div>
    );
  }

  if (status.step === 'reading') {
    return (
      <div className="ni-step">
        <h3 ref={headingRef} tabIndex={-1} className="ni-heading">
          Reading from Notion
        </h3>
        <p className="small muted" aria-live="polite">
          {status.done} {status.done === 1 ? 'page or row' : 'pages and rows'} read so far
        </p>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="io-modal-actions">
          <button type="button" className="io-btn-secondary" disabled={busy} onClick={handleStop}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  if (status.step === 'preview') {
    return (
      <div className="ni-step">
        <h3 ref={headingRef} tabIndex={-1} className="ni-heading">
          Preview import
        </h3>
        <div className="io-preview-box" aria-live="polite">
          <FindingsSummary findings={status} />
        </div>
        <p className="small muted ni-note">
          Everything stays private to you until you share it. Importing a page again makes a second copy.
        </p>
        {status.refused && (
          <div className="error" role="alert">
            Another import into this workspace is running. Try again when it is done.
          </div>
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="io-modal-actions">
          <button type="button" className="io-btn-secondary" disabled={busy} onClick={handleStop}>
            Cancel
          </button>
          <button type="button" className="io-btn-primary" disabled={busy} onClick={handleStart}>
            Import
          </button>
        </div>
      </div>
    );
  }

  if (status.step === 'importing') {
    const max = status.total > 0 ? status.total : 1;
    const value = Math.min(status.done, max);
    return (
      <div className="ni-step">
        <h3 ref={headingRef} tabIndex={-1} className="ni-heading">
          Importing from Notion
        </h3>
        <div className="ni-progress-wrap" aria-live="polite">
          <progress className="ni-progress" value={value} max={max} />
          <span className="small muted">
            {status.done} / {status.total}
          </span>
        </div>
        <p className="small muted ni-note">You can close this window. The import goes on.</p>
        {confirmStop && (
          <div className="ni-confirm-stop" role="group" aria-label="Confirm stop">
            <span className="small">Stop the import? What has been copied stays.</span>
            <div className="ni-confirm-actions">
              <button
                type="button"
                className="io-btn-secondary"
                disabled={busy}
                onClick={() => setConfirmStop(false)}
              >
                Keep going
              </button>
              <button
                type="button"
                className="io-btn-primary"
                disabled={busy}
                onClick={handleStop}
              >
                Stop import
              </button>
            </div>
          </div>
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="io-modal-actions">
          <button type="button" className="io-btn-secondary" onClick={onClose}>
            Close
          </button>
          {!confirmStop && (
            <button
              type="button"
              className="io-btn-secondary"
              disabled={busy}
              onClick={() => setConfirmStop(true)}
            >
              Stop
            </button>
          )}
        </div>
      </div>
    );
  }

  if (status.step === 'done') {
    return (
      <div className="ni-step">
        <h3 ref={headingRef} tabIndex={-1} className="ni-heading">
          Import complete
        </h3>
        <div className="io-preview-box" aria-live="polite">
          <FindingsSummary findings={status} done />
          {status.links.length > 0 && (
            <div className="ni-section">
              <h4 className="ni-subheading">Imported pages</h4>
              <ul className="ni-links-list">
                {status.links.map((link) => (
                  <li key={link.pageId}>
                    <button
                      type="button"
                      className="ni-page-link"
                      onClick={() => {
                        void onImported(link.pageId);
                        onClose();
                      }}
                    >
                      {link.title.trim() || (link.kind === 'table' ? 'Untitled table' : 'Untitled')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="io-modal-actions">
          <button
            type="button"
            className="io-btn-secondary"
            onClick={() => {
              setError(null);
              setKey('');
              setWantsNewImport(true);
            }}
          >
            Import more
          </button>
          <button type="button" className="io-btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="ni-step">
      <h3 ref={headingRef} tabIndex={-1} className="ni-heading">
        Import stopped
      </h3>
      <div className="io-preview-box" aria-live="polite">
        <p className="small">{failureText(status.code, status.during)}</p>
      </div>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <div className="io-modal-actions">
        <button type="button" className="io-btn-secondary" onClick={onClose}>
          Close
        </button>
        <button
          type="button"
          className="io-btn-primary"
          onClick={() => {
            setError(null);
            setKey('');
            setWantsNewImport(true);
          }}
        >
          Start again
        </button>
      </div>
    </div>
  );
}
