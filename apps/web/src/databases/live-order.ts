import type { ViewConfig, ViewFilterNode } from '@jotbury/shared';
import type { DatabaseProperty } from '../api.ts';

// Types whose value the server updates when another cell of the row is saved.
const SERVER_VALUES = new Set<DatabaseProperty['type']>([
  'formula',
  'rollup',
  'last_edited_time',
  'last_edited_by',
]);

function filterUses(node: ViewFilterNode, ids: ReadonlySet<string>): boolean {
  if ('and' in node) return node.and.some((child) => filterUses(child, ids));
  if ('or' in node) return node.or.some((child) => filterUses(child, ids));
  return ids.has(node.propertyId);
}

/** Whether saving `propId` can move a row in this view: a sort or filter names it, or a value the server updates. */
export function cellChangesOrder(
  config: Pick<ViewConfig, 'filter' | 'sorts'>,
  propId: string,
  properties: readonly DatabaseProperty[],
): boolean {
  const sorts = config.sorts ?? [];
  const filter = config.filter;
  if (sorts.length === 0 && !filter) return false;
  const watched = new Set([propId]);
  for (const prop of properties) {
    if (SERVER_VALUES.has(prop.type)) watched.add(prop.id);
  }
  if (sorts.some((s) => watched.has(s.propertyId))) return true;
  return filter ? filterUses(filter, watched) : false;
}

/** The position in `after` of the row id that stood at `r` in `before`; null when it is gone. */
export function movedRow(r: number, before: readonly string[], after: readonly string[]): number | null {
  const id = before[r];
  if (id === undefined) return null;
  const next = after.indexOf(id);
  return next === -1 ? null : next;
}

/**
 * Decides when to re-read the rows of a view after cells are saved.
 * Asks once when something is due, no save is under way, and no cell is being edited.
 * Cancels an in-flight re-read when a new save starts, because its answer would show old values.
 */
export class OrderAsks {
  private due = false;
  private saves = 0;
  private isEditing = false;
  private inFlight = false;
  private asked = 0;
  private readonly ask: () => void;
  private readonly cancel: () => void;

  constructor(ask: () => void, cancel: () => void) {
    this.ask = ask;
    this.cancel = cancel;
  }

  private maybeAsk(): void {
    if (this.due && this.saves === 0 && !this.isEditing && !this.inFlight) {
      this.due = false;
      this.ask();
    }
  }

  editing(on: boolean): void {
    this.isEditing = on;
    this.maybeAsk();
  }

  saving(): void {
    this.saves++;
    if (this.inFlight) {
      this.inFlight = false;
      this.due = true;
      this.cancel();
    }
  }

  saved(changesOrder: boolean): void {
    if (this.saves > 0) this.saves--;
    if (changesOrder) this.due = true;
    this.maybeAsk();
  }

  failed(): void {
    if (this.saves > 0) this.saves--;
    this.maybeAsk();
  }

  /** A re-read starts. What it returns is given back to `answered`. */
  asking(): number {
    this.due = false;
    this.inFlight = true;
    return ++this.asked;
  }

  /** That re-read has ended. One that was cancelled ends too, and must not pass for the one after it. */
  answered(which: number | undefined): void {
    if (which !== this.asked) return;
    this.inFlight = false;
    this.maybeAsk();
  }

  /** Another view was opened: forget what is due, but keep the count of saves under way. */
  clear(): void {
    this.due = false;
  }
}
