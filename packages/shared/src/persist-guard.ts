/**
 * REST/fallback autosave guard. Schema normalisation or `setContent` can fire editor updates without the user
 * typing, and saving then would overwrite newer server content (e.g. a restore) with the stale loaded doc.
 * A save is only sent when the serialized doc differs from the last loaded or last saved serialized doc.
 */
export function shouldPersist(currentJson: string, lastPersistedJson: string | null): boolean {
  return currentJson !== lastPersistedJson;
}

/** Save paths that can fire without a fresh user edit (all guarded), plus the explicit user force-save (never guarded). */
export type PersistPath = 'autosave' | 'flush' | 'reconnect-snapshot' | 'user-force';

export function shouldPersistPath(path: PersistPath, currentJson: string, lastPersistedJson: string | null): boolean {
  if (path === 'user-force') return true;
  return shouldPersist(currentJson, lastPersistedJson);
}
