import { isDateCapableProperty, type ViewConfig, type ViewType } from './views.ts';

interface DatePropertyLike {
  id: string;
  type: string;
  config?: unknown;
}

/**
 * The date properties a calendar or a timeline places its rows by: the one chosen in the view, else the first one there
 * is; `end` only for a timeline with an end property of its own. Null for every other view, and without a date property.
 * The browser and the server both use this, so the server sends the rows the browser is going to show.
 */
export function viewDateProperties<P extends DatePropertyLike>(
  viewType: ViewType,
  config: Pick<ViewConfig, 'calendar' | 'timeline'>,
  properties: readonly P[],
): { start: P; end: P | null } | null {
  if (viewType !== 'calendar' && viewType !== 'timeline') return null;
  const startId = viewType === 'calendar' ? config.calendar?.datePropertyId : config.timeline?.startPropertyId;
  const start = properties.find((p) => p.id === startId && isDateCapableProperty(p)) ?? properties.find((p) => isDateCapableProperty(p));
  if (!start) return null;
  const endId = viewType === 'timeline' ? config.timeline?.endPropertyId : undefined;
  return { start, end: properties.find((p) => p.id === endId && p.id !== start.id && p.type === 'date') ?? null };
}
