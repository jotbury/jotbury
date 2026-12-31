// Who may open the Share popover. Managers always; viewers and commenters only
// when the page is actually shared (a public link or at least one grant). A
// failed access read (null) fails closed.
/** Structurally identical to the web client's WorkspaceRole. */
export type ShareRole = 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer';

export interface ShareAccessSummary {
  link: unknown;
  grants: readonly unknown[];
}

export function isShareManager(myRole: ShareRole | undefined): boolean {
  return !myRole || myRole === 'owner' || myRole === 'admin' || myRole === 'editor';
}

export function canOpenShare(
  myRole: ShareRole | undefined,
  access: ShareAccessSummary | null,
): boolean {
  if (isShareManager(myRole)) return true;
  if (!access) return false;
  return access.link !== null || access.grants.length > 0;
}
