import { useEffect, useState } from 'react';
import { buildPagePath } from '@jotbury/shared';
import { api, type BacklinkItem } from './api.ts';
import { readWhilePossible } from './read-until-loaded.ts';
import { whenSeen } from './when-seen.ts';
import './Backlinks.css';

export function Backlinks({
  pageId,
  refreshKey,
  onOpenPage,
}: {
  pageId: string;
  refreshKey: number;
  onOpenPage: (id: string) => void;
}) {
  const [items, setItems] = useState<BacklinkItem[]>([]);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setItems([]);
    setExpanded(false);
  }, [pageId]);

  useEffect(() => {
    const controller = new AbortController();
    const stop = whenSeen(() =>
      readWhilePossible(
        () => api.listBacklinks(pageId, controller.signal),
        (res) => setItems(res.backlinks),
        () => setItems([]),
      ),
    );
    return () => {
      stop();
      controller.abort();
    };
  }, [pageId, refreshKey]);

  if (items.length === 0) return null;

  const countLabel = `${items.length} ${items.length === 1 ? 'backlink' : 'backlinks'}`;

  return (
    <section className="backlinks" aria-label="Backlinks">
      <button
        type="button"
        className="backlinks-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <strong>{countLabel}</strong>
      </button>
      {expanded && (
        <div className="backlinks-list">
          {items.map((item) => (
            <a
              key={item.id}
              className="backlinks-item"
              href={buildPagePath(item.id)}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                onOpenPage(item.id);
              }}
            >
              {item.title.trim() || 'Untitled'}{' '}
              <span className="backlinks-meta">
                {item.kind === 'mention' ? 'mentions this page' : 'links to this page'}
              </span>
            </a>
          ))}
        </div>
      )}
    </section>
  );
}
