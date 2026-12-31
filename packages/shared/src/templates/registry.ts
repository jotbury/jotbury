import type { TemplateCategory, TemplateDefinition } from './schema.ts';
import { projectsTemplate } from './projects.ts';
import { tasksOnlyTemplate } from './tasks-only.ts';

export interface TemplateSummary {
  id: string;
  name: string;
  description: string;
  icon: string;
  category: TemplateCategory;
  version: number;
  databaseCount: number;
}

/**
 * Server- and client-shared registry of built-in templates.
 * Adding a new template = one definition file + one entry here.
 */
export const TEMPLATES: Record<string, TemplateDefinition> = {
  [projectsTemplate.id]: projectsTemplate,
  [tasksOnlyTemplate.id]: tasksOnlyTemplate,
};

export function getTemplate(id: string): TemplateDefinition | undefined {
  return Object.prototype.hasOwnProperty.call(TEMPLATES, id) ? TEMPLATES[id] : undefined;
}

export function listTemplates(): TemplateSummary[] {
  return Object.values(TEMPLATES).map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description,
    icon: t.icon,
    category: t.category,
    version: t.version,
    databaseCount: t.databases.length,
  }));
}
