import { ioApi } from '../api.ts';
import type { ContextMenuItem } from '../ContextMenu.tsx';

/** The export actions, as entries of the page's "⋯" menu. */
export function pageExportItems(pageId: string, pageTitle: string | null): ContextMenuItem[] {
  const download = (format: 'md' | 'html') => () => {
    ioApi.exportPage(pageId, format, pageTitle).catch((e: unknown) => {
      window.alert(e instanceof Error ? e.message : 'Export failed');
    });
  };
  return [
    { id: 'export-md', label: 'Export as Markdown (.md)', separatorBefore: true, onSelect: download('md') },
    { id: 'export-html', label: 'Export as HTML (.html)', onSelect: download('html') },
    { id: 'export-pdf', label: 'Export as PDF', onSelect: () => window.print() },
  ];
}
