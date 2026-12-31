export type SearchKindFilter = 'page' | 'row';
export type SearchEditedWithinDays = 1 | 7 | 30;

export interface SearchFilterState {
  kind?: SearchKindFilter;
  createdBy?: string;
  editedWithinDays?: SearchEditedWithinDays;
  teamspaceId?: string;
}

export interface SearchQueryOptions {
  kind?: SearchKindFilter;
  createdBy?: string;
  editedWithinDays?: number;
  teamspaceId?: string;
}

/**
 * Toggles a `kind` filter chip (`page` or `row`): clicking the active chip clears it,
 * while clicking the other chip switches to it.
 */
export function toggleKindFilter(
  current: SearchKindFilter | undefined,
  target: SearchKindFilter,
): SearchKindFilter | undefined {
  return current === target ? undefined : target;
}

/**
 * Converts UI search filter state into clean `api.search` options, omitting empty or unset fields.
 */
export function buildSearchQueryOptions(filters: SearchFilterState): SearchQueryOptions {
  const opts: SearchQueryOptions = {};
  if (filters.kind === 'page' || filters.kind === 'row') {
    opts.kind = filters.kind;
  }
  const createdBy = filters.createdBy?.trim();
  if (createdBy) {
    opts.createdBy = createdBy;
  }
  const teamspaceId = filters.teamspaceId?.trim();
  if (teamspaceId) {
    opts.teamspaceId = teamspaceId;
  }
  if (
    typeof filters.editedWithinDays === 'number' &&
    Number.isFinite(filters.editedWithinDays) &&
    filters.editedWithinDays > 0
  ) {
    opts.editedWithinDays = Math.trunc(filters.editedWithinDays);
  }
  return opts;
}

/**
 * Returns true if at least one search filter is active.
 */
export function hasActiveSearchFilters(filters: SearchFilterState): boolean {
  const opts = buildSearchQueryOptions(filters);
  return (
    opts.kind !== undefined ||
    opts.createdBy !== undefined ||
    opts.teamspaceId !== undefined ||
    opts.editedWithinDays !== undefined
  );
}

/**
 * Builds `URLSearchParams` for `GET /search` from workspace, query, filters, and optional limit.
 */
export function buildSearchQueryParams(
  workspaceId: string,
  query: string,
  filters: SearchFilterState,
  limit?: number,
): URLSearchParams {
  const params = new URLSearchParams({
    workspaceId,
    q: query.trim(),
  });
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    params.set('limit', String(Math.trunc(limit)));
  }
  const opts = buildSearchQueryOptions(filters);
  if (opts.kind !== undefined) params.set('kind', opts.kind);
  if (opts.createdBy !== undefined) params.set('createdBy', opts.createdBy);
  if (opts.teamspaceId !== undefined) params.set('teamspaceId', opts.teamspaceId);
  if (opts.editedWithinDays !== undefined) {
    params.set('editedWithinDays', String(opts.editedWithinDays));
  }
  return params;
}
