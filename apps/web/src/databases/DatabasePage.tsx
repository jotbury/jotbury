import type { DatabaseDetail, Page, WorkspaceRole } from '../api.ts';
import { DatabaseContent } from './DatabaseContent.tsx';

export function DatabasePage({
  workspaceId,
  databaseId,
  myRole: _myRole,
  allPages,
  onDatabaseUpdated,
  onOpenPage,
  locked,
}: {
  workspaceId: string;
  databaseId: string;
  myRole: WorkspaceRole | undefined;
  allPages: Page[];
  onDatabaseUpdated?: (db: DatabaseDetail) => void;
  onOpenPage?: (pageId: string) => void;
  locked?: boolean;
}) {
  return (
    <DatabaseContent
      variant="full"
      workspaceId={workspaceId}
      databaseId={databaseId}
      allPages={allPages}
      onDatabaseUpdated={onDatabaseUpdated}
      onOpenPage={onOpenPage}
      locked={locked}
    />
  );
}
