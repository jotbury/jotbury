import type { TemplateSampleRowDef, TemplateSampleValue } from '../schema.ts';

export function optRef(optionKey: string): TemplateSampleValue {
  return { $option: optionKey };
}

export function optsRef(optionKeys: string[]): TemplateSampleValue {
  return { $options: optionKeys };
}

export function rowRef(rowKey: string): TemplateSampleValue {
  return { $ref: rowKey };
}

export function rowRefs(rowKeys: string[]): TemplateSampleValue {
  return { $refs: rowKeys };
}

export function meRef(): TemplateSampleValue {
  return { $me: true };
}

export function relativeDate(startOffsetDays: number, endOffsetDays?: number): TemplateSampleValue {
  return {
    $dateOffsetDays: startOffsetDays,
    ...(endOffsetDays !== undefined ? { endOffsetDays } : {}),
  };
}

export function sampleRow(
  key: string,
  db: string,
  title: string,
  values: Record<string, TemplateSampleValue>,
  icon?: string | null,
): TemplateSampleRowDef {
  return {
    key,
    db,
    title,
    ...(icon !== undefined ? { icon } : {}),
    values,
  };
}
