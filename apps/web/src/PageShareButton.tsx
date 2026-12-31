// Share entry point in the page header bar, right of the favourite star.
// Owns the role gate and the SharePopover for both text and database pages.
import { useEffect, useRef, useState } from 'react';
import { api, type PageAccessResponse, type WorkspaceRole } from './api.ts';
import { SharePopover } from './SharePopover.tsx';
import { canOpenShare, isShareManager } from '@jotbury/shared';
import './page-tools.css';

export function PageShareButton({
  pageId,
  workspaceId,
  myRole,
  onAccessChanged,
}: {
  pageId: string;
  workspaceId: string;
  myRole?: WorkspaceRole;
  onAccessChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const manager = isShareManager(myRole);
  const [access, setAccess] = useState<PageAccessResponse | null>(null);

  useEffect(() => {
    setOpen(false);
    setAccess(null);
    if (manager) return;
    let live = true;
    api
      .getPageAccess(pageId)
      .then((a) => {
        if (live) setAccess(a);
      })
      .catch(() => {
        if (live) setAccess(null);
      });
    return () => {
      live = false;
    };
  }, [manager, pageId]);

  if (!canOpenShare(myRole, access)) return null;

  return (
    <>
      <button
        type="button"
        ref={btnRef}
        className={`page-header-star ${open ? 'active' : ''}`}
        aria-label="Share"
        title="Share"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        Share
      </button>
      {open && (
        <SharePopover
          pageId={pageId}
          workspaceId={workspaceId}
          anchorRef={btnRef}
          onClose={() => setOpen(false)}
          onAccessChanged={onAccessChanged}
        />
      )}
    </>
  );
}
