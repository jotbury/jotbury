import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  createConcurrencyLimiter,
  executeImportPlan,
  IMPORT_CONCURRENCY,
  MAX_IMPORT_IMAGES,
  MAX_IMPORT_PAGES,
  validateStandaloneFileSize,
  withRetry,
} from '@jotbury/shared';
import { api } from '../api.ts';
import {
  finalizeImportedDoc,
  markdownFileToPage,
  stripNotionIdSuffix,
} from './import-markdown.ts';
import { NotionImport } from './NotionImport.tsx';
import {
  bytesToImageFile,
  parseZipImport,
  resolveZipImage,
  type ImportPagePlan,
  type ZipImportPlan,
} from './zip-import.ts';
import './io.css';

interface ImportSummary {
  pagesCreated: number;
  imagesUploaded: number;
  warnings: string[];
  errors: string[];
  firstPageId: string | null;
}

export function ImportDialog({
  workspaceId,
  canImportNotion,
  onClose,
  onImported,
}: {
  workspaceId: string;
  canImportNotion: boolean;
  onClose: () => void;
  onImported: (firstPageId: string | null) => Promise<void> | void;
}) {
  const [tab, setTab] = useState<'files' | 'notion'>('files');
  const [plan, setPlan] = useState<ZipImportPlan | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [notionRunning, setNotionRunning] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Something was done in this window: it does not change over to the Notion import by itself any more. */
  const usedRef = useRef(false);
  const filesTabRef = useRef<HTMLButtonElement>(null);
  const notionTabRef = useRef<HTMLButtonElement>(null);
  const handleNotionRunning = useCallback((r: boolean) => setNotionRunning(r), []);

  useEffect(() => {
    if (!canImportNotion) return;
    let cancelled = false;
    api
      .notionImport(workspaceId)
      .then((res) => {
        if (!cancelled && !usedRef.current && res.step !== 'none') setTab('notion');
      })
      .catch(() => {
        /* leave on Files tab */
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, canImportNotion]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, running]);

  function pickTab(next: 'files' | 'notion') {
    usedRef.current = true;
    setTab(next);
  }

  function onTabKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = tab === 'files' ? 'notion' : 'files';
      pickTab(next);
      if (next === 'files') filesTabRef.current?.focus();
      else notionTabRef.current?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      pickTab('files');
      filesTabRef.current?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      pickTab('notion');
      notionTabRef.current?.focus();
    }
  }

  async function handleFilesSelected(files: FileList | null) {
    if (!files || files.length === 0) return;
    usedRef.current = true;
    setParseError(null);
    setSummary(null);
    setPlan(null);

    try {
      const list = Array.from(files);
      if (list.length === 1 && list[0].name.toLowerCase().endsWith('.zip')) {
        const buf = new Uint8Array(await list[0].arrayBuffer());
        const parsed = parseZipImport(buf);
        if (parsed.pages.length === 0) {
          setParseError('No Markdown or text files were found in that archive.');
          return;
        }
        setPlan(parsed);
        return;
      }

      const pages: ImportPagePlan[] = [];
      const warnings: string[] = [];
      for (const f of list) {
        if (/\.(html?|xhtml)$/i.test(f.name)) {
          warnings.push(`Skipped ${f.name}: HTML files are not supported.`);
          continue;
        }
        if (!/\.(md|markdown|txt)$/i.test(f.name)) {
          warnings.push(`Skipped unsupported file: ${f.name}`);
          continue;
        }
        validateStandaloneFileSize(f.name, f.size);
        if (pages.length >= MAX_IMPORT_PAGES) {
          throw new Error(`Import exceeds maximum page limit (${MAX_IMPORT_PAGES}).`);
        }
        const text = await f.text();
        const stem = f.name.replace(/\.(md|markdown|txt)$/i, '');
        const parsed = markdownFileToPage(text);
        const title = parsed.titleFromH1 || stripNotionIdSuffix(stem) || 'Untitled';
        pages.push({
          key: `file:${f.name}:${pages.length}`,
          parentKey: null,
          title,
          sourcePath: f.name,
          markdown: text,
          depth: 0,
        });
      }

      if (pages.length === 0) {
        setParseError('Select one or more .md, .markdown, .txt, or .zip files (HTML is not supported).');
        return;
      }

      setPlan({ pages, imagesByPath: new Map(), warnings });
    } catch (e) {
      setParseError(e instanceof Error ? e.message : 'Could not read the selected file(s).');
    }
  }

  async function runImport() {
    if (!plan || running) return;
    setRunning(true);
    setProgress('Starting import…');
    const apiLimit = createConcurrencyLimiter(IMPORT_CONCURRENCY);
    const callApi = <T,>(fn: () => Promise<T>) => apiLimit(() => withRetry(fn));

    const result = await executeImportPlan(plan.pages, {
      concurrency: IMPORT_CONCURRENCY,
      onProgress: (completed, total, title) => {
        setProgress(`Importing ${completed} of ${total}: ${title}`);
      },
      importPage: async (item, parentId) => {
        const parsed = item.markdown ? markdownFileToPage(item.markdown) : null;
        const finalTitle = item.title || parsed?.titleFromH1 || 'Untitled';
        const created = await callApi(() => api.createPage(workspaceId, finalTitle, parentId));
        const itemWarnings: string[] = [];
        let uploadedCount = 0;

        try {
          if (parsed) {
            const uploadedBySrc = new Map<string, string>();
            for (const ref of parsed.imageRefs) {
              if (uploadedBySrc.has(ref.src)) continue;
              const imgEntry = resolveZipImage(item.sourcePath, ref.src, plan.imagesByPath);
              if (!imgEntry) {
                itemWarnings.push(`${item.sourcePath}: missing image "${ref.src}" (skipped)`);
                continue;
              }
              const file = bytesToImageFile(imgEntry.name, imgEntry.bytes);
              const uploaded = await callApi(() => api.uploadImage(created.id, file));
              uploadedBySrc.set(ref.src, uploaded.id);
              uploadedCount++;
            }

            const cleanDoc = finalizeImportedDoc(parsed.doc, uploadedBySrc);
            await callApi(() => api.createBlock(created.id, 'doc', JSON.stringify(cleanDoc)));
          }
          return { pageId: created.id, imagesUploaded: uploadedCount, warnings: itemWarnings };
        } catch (err) {
          // Clean up the empty/partial page so failed imports never leave empty pages behind.
          try {
            await callApi(() => api.deletePage(created.id));
          } catch {
            /* best-effort rollback */
          }
          throw err;
        }
      },
    });

    setRunning(false);
    setProgress(null);
    setSummary({
      pagesCreated: result.pagesCreated,
      imagesUploaded: result.imagesUploaded,
      warnings: [...plan.warnings, ...result.warnings],
      errors: result.errors,
      firstPageId: result.firstPageId,
    });
    await onImported(result.firstPageId);
  }

  return (
    <div
      className="io-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) onClose();
      }}
    >
      <div className="io-modal" role="dialog" aria-modal="true" aria-labelledby="io-import-title">
        <div className="io-modal-header">
          <h2 id="io-import-title" className="io-modal-title">
            Import pages
          </h2>
          <button
            type="button"
            className="io-modal-close"
            onClick={onClose}
            disabled={running}
            aria-label="Close import dialog"
          >
            ✕
          </button>
        </div>

        {canImportNotion && (
          <div
            className="io-tabs"
            role="tablist"
            aria-label="Import source"
            onKeyDown={onTabKeyDown}
          >
            <button
              ref={filesTabRef}
              id="io-tab-files"
              type="button"
              role="tab"
              aria-selected={tab === 'files'}
              aria-controls="io-panel-files"
              tabIndex={tab === 'files' ? 0 : -1}
              className={`io-tab${tab === 'files' ? ' is-active' : ''}`}
              disabled={running}
              onClick={() => pickTab('files')}
            >
              Files
            </button>
            <button
              ref={notionTabRef}
              id="io-tab-notion"
              type="button"
              role="tab"
              aria-selected={tab === 'notion'}
              aria-controls="io-panel-notion"
              tabIndex={tab === 'notion' ? 0 : -1}
              className={`io-tab${tab === 'notion' ? ' is-active' : ''}`}
              disabled={running}
              onClick={() => pickTab('notion')}
            >
              From Notion{notionRunning ? ' (running)' : ''}
            </button>
          </div>
        )}

        {canImportNotion && tab === 'notion' ? (
          <div
            id="io-panel-notion"
            role="tabpanel"
            aria-labelledby="io-tab-notion"
          >
            <NotionImport
              workspaceId={workspaceId}
              onImported={onImported}
              onClose={onClose}
              onRunning={handleNotionRunning}
            />
          </div>
        ) : (
        <div
          id="io-panel-files"
          role={canImportNotion ? 'tabpanel' : undefined}
          aria-labelledby={canImportNotion ? 'io-tab-files' : undefined}
          className="io-files-panel"
        >
        <div className="io-file-picker">
          <p className="muted small">
            Choose Markdown (<code>.md</code>, <code>.markdown</code>, <code>.txt</code>) files or a{' '}
            <code>.zip</code> archive (max {MAX_IMPORT_PAGES.toLocaleString()} pages and{' '}
            {MAX_IMPORT_IMAGES} images; HTML files are not supported).
          </p>
          <input
            ref={inputRef}
            type="file"
            accept=".md,.markdown,.txt,.zip"
            multiple
            disabled={running}
            onChange={(e) => void handleFilesSelected(e.target.files)}
            aria-label="Choose files to import"
          />
        </div>

        {parseError && <div className="error">{parseError}</div>}

        {plan && !summary && (
          <div className="io-preview-box">
            <div className="small">
              <strong>Preview:</strong> {plan.pages.length} page{plan.pages.length === 1 ? '' : 's'}
              {plan.imagesByPath.size > 0
                ? `, ${plan.imagesByPath.size} image asset${plan.imagesByPath.size === 1 ? '' : 's'}`
                : ''}
            </div>
            <ul className="io-tree-list">
              {plan.pages.slice(0, 100).map((p) => (
                <li
                  key={p.key}
                  className="io-tree-item"
                  style={{ paddingLeft: `${p.depth * 14}px` }}
                >
                  {p.depth > 0 ? '└ ' : ''}
                  {p.title}
                </li>
              ))}
              {plan.pages.length > 100 && (
                <li className="io-tree-item muted">…and {plan.pages.length - 100} more</li>
              )}
            </ul>
            {plan.warnings.length > 0 && (
              <ul className="io-warnings">
                {plan.warnings.slice(0, 10).map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {progress && <div className="small muted">{progress}</div>}

        {summary && (
          <div className="io-preview-box">
            <div>
              <strong>Import complete:</strong> created {summary.pagesCreated} page
              {summary.pagesCreated === 1 ? '' : 's'}
              {summary.imagesUploaded > 0
                ? ` and uploaded ${summary.imagesUploaded} image${summary.imagesUploaded === 1 ? '' : 's'}`
                : ''}
              .
            </div>
            {summary.warnings.length > 0 && (
              <ul className="io-warnings">
                {summary.warnings.slice(0, 10).map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}
            {summary.errors.length > 0 && (
              <ul className="io-errors">
                {summary.errors.map((err, idx) => (
                  <li key={idx}>{err}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="io-modal-actions">
          {!summary ? (
            <>
              <button
                type="button"
                className="io-btn-secondary"
                onClick={onClose}
                disabled={running}
              >
                Cancel
              </button>
              <button
                type="button"
                className="io-btn-primary"
                disabled={!plan || running}
                onClick={() => void runImport()}
              >
                {running ? 'Importing…' : 'Start import'}
              </button>
            </>
          ) : (
            <button type="button" className="io-btn-primary" onClick={onClose}>
              Done
            </button>
          )}
        </div>
        </div>
        )}
      </div>
    </div>
  );
}
