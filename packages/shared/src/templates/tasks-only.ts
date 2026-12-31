import { TEMPLATE_SCHEMA_VERSION, type TemplateDefinition } from './schema.ts';
import {
  assigneeProperty,
  assignedToMeView,
  boardByStatusView,
  calendarView,
  dueDateProperty,
  overdueView,
  priorityProperty,
  statusProperty,
  tableView,
  titleProperty,
} from './presets/index.ts';

export const tasksOnlyTemplate: TemplateDefinition = {
  schemaVersion: TEMPLATE_SCHEMA_VERSION,
  id: 'tasks-only',
  name: 'Tasks',
  description: 'A lightweight task tracker with status board, calendar, my tasks, and overdue views.',
  icon: '✅',
  category: 'personal',
  version: 1,
  databases: [
    {
      key: 'tasks',
      name: 'Tasks',
      icon: '✅',
      properties: [
        titleProperty('name', 'Task'),
        statusProperty(),
        priorityProperty(),
        assigneeProperty(),
        dueDateProperty(),
      ],
      views: [
        tableView('all_tasks', 'All tasks'),
        boardByStatusView(),
        assignedToMeView('my_tasks', 'My tasks', 'assignee'),
        calendarView('due_dates', 'Due dates', 'due_date'),
        overdueView(),
      ],
    },
  ],
  relations: [],
  rollups: [],
};
