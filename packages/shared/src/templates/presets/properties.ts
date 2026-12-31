import type {
  TemplatePropertyDef,
  TemplateSelectOption,
  TemplateStatusOption,
} from '../schema.ts';

export const DEFAULT_STATUS_OPTIONS: TemplateStatusOption[] = [
  { key: 'not_started', name: 'Not started', color: 'gray', group: 'not_started' },
  { key: 'in_progress', name: 'In progress', color: 'blue', group: 'in_progress' },
  { key: 'done', name: 'Done', color: 'green', group: 'done' },
];

export const DEFAULT_PRIORITY_OPTIONS: TemplateSelectOption[] = [
  { key: 'low', name: 'Low', color: 'gray' },
  { key: 'medium', name: 'Medium', color: 'yellow' },
  { key: 'high', name: 'High', color: 'red' },
];

export function titleProperty(key = 'name', name = 'Name'): TemplatePropertyDef {
  return { key, name, type: 'title' };
}

export function statusProperty(
  key = 'status',
  name = 'Status',
  options: TemplateStatusOption[] = DEFAULT_STATUS_OPTIONS,
): TemplatePropertyDef {
  return {
    key,
    name,
    type: 'status',
    config: {
      options,
      groups: ['not_started', 'in_progress', 'done'],
    },
  };
}

export function priorityProperty(
  key = 'priority',
  name = 'Priority',
  options: TemplateSelectOption[] = DEFAULT_PRIORITY_OPTIONS,
): TemplatePropertyDef {
  return {
    key,
    name,
    type: 'select',
    config: { options },
  };
}

export function personProperty(key: string, name: string): TemplatePropertyDef {
  return { key, name, type: 'person' };
}

export function ownerProperty(key = 'owner', name = 'Owner'): TemplatePropertyDef {
  return personProperty(key, name);
}

export function assigneeProperty(key = 'assignee', name = 'Assignee'): TemplatePropertyDef {
  return personProperty(key, name);
}

export function dateRangeProperty(key = 'dates', name = 'Dates', includeTime = false): TemplatePropertyDef {
  return { key, name, type: 'date', config: { includeTime } };
}

export function dueDateProperty(key = 'due_date', name = 'Due date', includeTime = false): TemplatePropertyDef {
  return { key, name, type: 'date', config: { includeTime } };
}

export function tagsProperty(
  key = 'tags',
  name = 'Tags',
  options: TemplateSelectOption[] = [],
): TemplatePropertyDef {
  return {
    key,
    name,
    type: 'multi_select',
    config: { options },
  };
}

export function estimateProperty(key = 'estimate', name = 'Estimate'): TemplatePropertyDef {
  return {
    key,
    name,
    type: 'number',
    config: { format: 'number', precision: 1 },
  };
}

export function urlProperty(key = 'url', name = 'URL'): TemplatePropertyDef {
  return { key, name, type: 'url' };
}

export function checkboxProperty(key: string, name: string): TemplatePropertyDef {
  return { key, name, type: 'checkbox' };
}

export function textProperty(key: string, name: string): TemplatePropertyDef {
  return { key, name, type: 'text' };
}
