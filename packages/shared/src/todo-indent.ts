export const MAX_TODO_INDENT = 4;

export function clampTodoIndent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  if (rounded <= 0) return 0;
  if (rounded >= MAX_TODO_INDENT) return MAX_TODO_INDENT;
  return rounded;
}
