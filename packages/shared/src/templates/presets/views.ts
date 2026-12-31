import type { GroupSortMode, TimelineZoom } from '../../databases/index.ts';
import type { TemplateFilterNode, TemplateViewDef } from '../schema.ts';

export interface TableViewOptions {
  visibleProperties?: string[];
  sorts?: Array<{ propertyKey: string; direction: 'asc' | 'desc' }>;
  filter?: TemplateFilterNode;
}

export function tableView(key: string, name: string, opts: TableViewOptions = {}): TemplateViewDef {
  return {
    key,
    name,
    type: 'table',
    config: {
      ...(opts.visibleProperties ? { visibleProperties: opts.visibleProperties } : {}),
      ...(opts.sorts ? { sorts: opts.sorts } : {}),
      ...(opts.filter ? { filter: opts.filter } : {}),
    },
  };
}

export interface BoardViewOptions {
  cardProperties?: string[];
  colorColumns?: boolean;
  hideEmpty?: boolean;
  sortGroups?: GroupSortMode;
  sorts?: Array<{ propertyKey: string; direction: 'asc' | 'desc' }>;
}

export function boardByStatusView(
  key = 'by_status',
  name = 'By status',
  statusPropertyKey = 'status',
  opts: BoardViewOptions = {},
): TemplateViewDef {
  return {
    key,
    name,
    type: 'board',
    config: {
      groupBy: {
        propertyKey: statusPropertyKey,
        ...(opts.hideEmpty !== undefined ? { hideEmpty: opts.hideEmpty } : {}),
        ...(opts.sortGroups !== undefined ? { sortGroups: opts.sortGroups } : {}),
      },
      board: {
        ...(opts.cardProperties ? { cardProperties: opts.cardProperties } : {}),
        colorColumns: opts.colorColumns ?? true,
      },
      ...(opts.sorts ? { sorts: opts.sorts } : {}),
    },
  };
}

export function timelineView(
  key = 'timeline',
  name = 'Timeline',
  startPropertyKey = 'dates',
  opts: { endPropertyKey?: string | null; zoom?: TimelineZoom } = {},
): TemplateViewDef {
  return {
    key,
    name,
    type: 'timeline',
    config: {
      timeline: {
        startPropertyKey,
        ...(opts.endPropertyKey !== undefined ? { endPropertyKey: opts.endPropertyKey } : {}),
        zoom: opts.zoom ?? 'month',
      },
    },
  };
}

export function calendarView(
  key = 'calendar',
  name = 'Calendar',
  datePropertyKey = 'due_date',
  opts: { showWeekends?: boolean } = {},
): TemplateViewDef {
  return {
    key,
    name,
    type: 'calendar',
    config: {
      calendar: {
        datePropertyKey,
        showWeekends: opts.showWeekends ?? true,
      },
    },
  };
}

export function assignedToMeView(
  key: string,
  name: string,
  personPropertyKey: string,
  opts: { visibleProperties?: string[]; sorts?: Array<{ propertyKey: string; direction: 'asc' | 'desc' }> } = {},
): TemplateViewDef {
  return tableView(key, name, {
    ...opts,
    filter: {
      propertyKey: personPropertyKey,
      op: 'has_any',
      value: { $me: true },
    },
  });
}

export function overdueView(
  key = 'overdue',
  name = 'Overdue',
  dueDatePropertyKey = 'due_date',
  statusPropertyKey = 'status',
  doneOptionKey = 'done',
  opts: { visibleProperties?: string[] } = {},
): TemplateViewDef {
  return tableView(key, name, {
    ...opts,
    filter: {
      and: [
        { propertyKey: dueDatePropertyKey, op: 'before', value: { $today: true } },
        { propertyKey: statusPropertyKey, op: 'ne', value: { $option: doneOptionKey } },
      ],
    },
    sorts: [{ propertyKey: dueDatePropertyKey, direction: 'asc' }],
  });
}

/**
 * Table view highlighting the relation to a parent project.
 * Note: groupBy and sort on relation properties are not supported in v1;
 * this view surfaces the relation column prominently and sorts by status/due date.
 */
export function byProjectView(
  key = 'by_project',
  name = 'By project',
  opts: { visibleProperties?: string[]; sorts?: Array<{ propertyKey: string; direction: 'asc' | 'desc' }> } = {},
): TemplateViewDef {
  return tableView(key, name, opts);
}
