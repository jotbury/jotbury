import type { RelationLimit } from '../../databases/index.ts';
import type { TemplateRelationDef, TemplateRollupDef } from '../schema.ts';

export function relationPair(opts: {
  fromDb: string;
  fromProp: string;
  fromName: string;
  toDb: string;
  toProp: string;
  backName: string;
  limit?: RelationLimit;
  backLimit?: RelationLimit;
}): TemplateRelationDef {
  return {
    from: {
      db: opts.fromDb,
      prop: opts.fromProp,
      name: opts.fromName,
      limit: opts.limit ?? 'many',
    },
    to: {
      db: opts.toDb,
      prop: opts.toProp,
    },
    backName: opts.backName,
    backLimit: opts.backLimit ?? 'many',
  };
}

export function selfRelationPair(opts: {
  db: string;
  prop: string;
  name: string;
  backProp: string;
  backName: string;
  limit?: RelationLimit;
  backLimit?: RelationLimit;
}): TemplateRelationDef {
  return relationPair({
    fromDb: opts.db,
    fromProp: opts.prop,
    fromName: opts.name,
    toDb: opts.db,
    toProp: opts.backProp,
    backName: opts.backName,
    limit: opts.limit,
    backLimit: opts.backLimit,
  });
}

export function rollupCount(
  db: string,
  key: string,
  name: string,
  relationPropertyKey: string,
): TemplateRollupDef {
  return {
    db,
    key,
    name,
    relationPropertyKey,
    targetPropertyKey: null,
    fn: 'count',
  };
}

export function rollupPercentDone(
  db: string,
  key: string,
  name: string,
  relationPropertyKey: string,
  statusPropertyKey = 'status',
): TemplateRollupDef {
  return {
    db,
    key,
    name,
    relationPropertyKey,
    targetPropertyKey: statusPropertyKey,
    fn: 'percent_done',
  };
}

export function rollupSum(
  db: string,
  key: string,
  name: string,
  relationPropertyKey: string,
  numberPropertyKey: string,
): TemplateRollupDef {
  return {
    db,
    key,
    name,
    relationPropertyKey,
    targetPropertyKey: numberPropertyKey,
    fn: 'sum',
  };
}

export function rollupDate(
  db: string,
  key: string,
  name: string,
  relationPropertyKey: string,
  datePropertyKey: string,
  fn: 'earliest' | 'latest',
): TemplateRollupDef {
  return {
    db,
    key,
    name,
    relationPropertyKey,
    targetPropertyKey: datePropertyKey,
    fn,
  };
}
