import type { ViewFilterNode, ViewFilterLeaf } from './views.ts';

export type Connector = 'and' | 'or';
export type Path = readonly number[];
export const MAX_DEPTH = 4;
export const MAX_CHILDREN = 20;

export interface Group {
  connector: Connector;
  children: Item[];
}

export type Item =
  | { kind: 'rule'; rule: ViewFilterLeaf }
  | { kind: 'group'; group: Group };

function isGroupNode(node: ViewFilterNode): node is { and: ViewFilterNode[] } | { or: ViewFilterNode[] } {
  return 'and' in node || 'or' in node;
}

function toInternal(node: ViewFilterNode): Item {
  if (isGroupNode(node)) {
    const connector: Connector = 'and' in node ? 'and' : 'or';
    return {
      kind: 'group',
      group: {
        connector,
        children: ('and' in node ? node.and : node.or).map(toInternal),
      },
    };
  }
  return { kind: 'rule', rule: node };
}

export function fromAst(ast: ViewFilterNode | null | undefined): Group {
  if (ast == null) {
    return { connector: 'and', children: [] };
  }
  if (!isGroupNode(ast)) {
    return { connector: 'and', children: [{ kind: 'rule', rule: ast }] };
  }
  const connector: Connector = 'and' in ast ? 'and' : 'or';
  return {
    connector,
    children: ('and' in ast ? ast.and : ast.or).map(toInternal),
  };
}

function toExternalItem(item: Item): ViewFilterNode {
  if (item.kind === 'rule') {
    return item.rule;
  }
  const children = item.group.children.map(toExternalItem);
  if (children.length === 0) {
    return { and: [] } as ViewFilterNode;
  }
  return item.group.connector === 'and' ? { and: children } : { or: children };
}

function isAstEmpty(node: ViewFilterNode): boolean {
  if ('and' in node) return node.and.length === 0;
  if ('or' in node) return node.or.length === 0;
  return false;
}

export function toAst(root: Group): ViewFilterNode | null {
  const children = root.children.map(toExternalItem);
  const nonEmptyChildren = children.filter((c): c is ViewFilterNode => !isAstEmpty(c));
  if (nonEmptyChildren.length === 0) {
    return null;
  }
  return root.connector === 'and' ? { and: nonEmptyChildren } : { or: nonEmptyChildren };
}

function cloneItem(item: Item): Item {
  if (item.kind === 'rule') {
    return { kind: 'rule', rule: { ...item.rule } };
  }
  return {
    kind: 'group',
    group: {
      connector: item.group.connector,
      children: item.group.children.map(cloneItem),
    },
  };
}

function getGroupAt(root: Group, path: Path): Group | null {
  let current: Group = root;
  for (let i = 0; i < path.length; i++) {
    const idx = path[i];
    if (idx < 0 || idx >= current.children.length) {
      return null;
    }
    const child = current.children[idx];
    if (child.kind !== 'group') {
      return null;
    }
    current = child.group;
  }
  return current;
}

function updateGroupAt(root: Group, path: Path, fn: (g: Group) => Group): Group {
  if (path.length === 0) {
    return fn(root);
  }
  const idx = path[0];
  // The path was validated by the caller (getGroupAt), so every step is a group.
  const child = root.children[idx] as { kind: 'group'; group: Group };
  const newGroup = updateGroupAt(child.group, path.slice(1), fn);
  return {
    ...root,
    children: root.children.map((c, i): Item => (i === idx ? { kind: 'group', group: newGroup } : c)),
  };
}

function updateItemAt(root: Group, path: Path, fn: (item: Item) => Item): Group {
  const idx = path[0];
  const child = root.children[idx];
  if (path.length === 1) {
    return {
      ...root,
      children: root.children.map((c, i) => (i === idx ? fn(c) : c)),
    };
  }
  const newGroup = updateItemAt((child as { kind: 'group'; group: Group }).group, path.slice(1), fn);
  return {
    ...root,
    children: root.children.map((c, i): Item => (i === idx ? { kind: 'group', group: newGroup } : c)),
  };
}

export function addRule(root: Group, groupPath: Path, rule: ViewFilterLeaf): Group {
  const group = getGroupAt(root, groupPath);
  if (group === null || group.children.length >= MAX_CHILDREN) {
    return root;
  }
  return updateGroupAt(root, groupPath, (g) => ({
    ...g,
    children: [...g.children, { kind: 'rule', rule }],
  }));
}

export function addGroup(root: Group, groupPath: Path, connector: Connector, firstRule: ViewFilterLeaf): Group {
  const group = getGroupAt(root, groupPath);
  if (group === null || group.children.length >= MAX_CHILDREN) {
    return root;
  }
  const depthOfGroup = groupPath.length + 1;
  if (depthOfGroup + 1 > MAX_DEPTH) {
    return root;
  }
  return updateGroupAt(root, groupPath, (g) => ({
    ...g,
    children: [
      ...g.children,
      {
        kind: 'group',
        group: {
          connector,
          children: [{ kind: 'rule', rule: firstRule }],
        },
      },
    ],
  }));
}

export function removeAt(root: Group, path: Path): Group {
  if (path.length === 0) {
    return root;
  }
  function removeAndPrune(group: Group, p: Path): Group {
    const idx = p[0];
    if (idx < 0 || idx >= group.children.length) {
      return group;
    }
    const child = group.children[idx];
    if (p.length === 1) {
      const newChildren = group.children.filter((_, i) => i !== idx);
      return { ...group, children: newChildren };
    }
    if (child.kind !== 'group') {
      return group;
    }
    const newGroup = removeAndPrune(child.group, p.slice(1));
    if (newGroup.children.length === 0) {
      const newChildren = group.children.filter((_, i) => i !== idx);
      return { ...group, children: newChildren };
    }
    return {
      ...group,
      children: group.children.map((c, i) => (i === idx ? { kind: 'group', group: newGroup } : c)),
    };
  }
  return removeAndPrune(root, path);
}

export function updateRule(root: Group, path: Path, patch: Partial<ViewFilterLeaf>): Group {
  if (path.length === 0) {
    return root;
  }
  const parentPath = path.slice(0, -1);
  const parent = getGroupAt(root, parentPath);
  if (parent === null) {
    return root;
  }
  const idx = path[path.length - 1];
  if (idx < 0 || idx >= parent.children.length) {
    return root;
  }
  const item = parent.children[idx];
  if (item.kind !== 'rule') {
    return root;
  }
  const newRule = { ...item.rule };
  for (const key of Object.keys(patch) as (keyof ViewFilterLeaf)[]) {
    if (patch[key] === undefined) {
      delete (newRule as Record<string, unknown>)[key];
    } else {
      (newRule as Record<string, unknown>)[key] = patch[key];
    }
  }
  return updateItemAt(root, path, () => ({ kind: 'rule', rule: newRule }));
}

export function setConnector(root: Group, groupPath: Path, connector: Connector): Group {
  const group = getGroupAt(root, groupPath);
  if (group === null) {
    return root;
  }
  return updateGroupAt(root, groupPath, (g) => ({ ...g, connector }));
}

export function ungroup(root: Group, groupPath: Path): Group {
  if (groupPath.length === 0) {
    return root;
  }
  const parentPath = groupPath.slice(0, -1);
  const parent = getGroupAt(root, parentPath);
  if (parent === null) {
    return root;
  }
  const idx = groupPath[groupPath.length - 1];
  if (idx < 0 || idx >= parent.children.length) {
    return root;
  }
  const child = parent.children[idx];
  if (child.kind !== 'group') {
    return root;
  }
  if (parent.children.length - 1 + child.group.children.length > MAX_CHILDREN) {
    return root;
  }
  const newChildren = [
    ...parent.children.slice(0, idx),
    ...child.group.children,
    ...parent.children.slice(idx + 1),
  ];
  return updateGroupAt(root, parentPath, (g) => ({ ...g, children: newChildren }));
}

export function duplicateAt(root: Group, path: Path): Group {
  if (path.length === 0) {
    return root;
  }
  const parentPath = path.slice(0, -1);
  const parent = getGroupAt(root, parentPath);
  if (parent === null) {
    return root;
  }
  const idx = path[path.length - 1];
  if (idx < 0 || idx >= parent.children.length) {
    return root;
  }
  if (parent.children.length >= MAX_CHILDREN) {
    return root;
  }
  const item = parent.children[idx];
  const newChildren = [
    ...parent.children.slice(0, idx + 1),
    cloneItem(item),
    ...parent.children.slice(idx + 1),
  ];
  return updateGroupAt(root, parentPath, (g) => ({ ...g, children: newChildren }));
}

export function countRules(root: Group): number {
  let count = 0;
  function walk(items: Item[]): void {
    for (const item of items) {
      if (item.kind === 'rule') {
        count++;
      } else {
        walk(item.group.children);
      }
    }
  }
  walk(root.children);
  return count;
}

export function depthOf(root: Group): number {
  let maxDepth = 1;
  function walk(items: Item[], depth: number): void {
    if (depth > maxDepth) {
      maxDepth = depth;
    }
    for (const item of items) {
      if (item.kind === 'group') {
        walk(item.group.children, depth + 1);
      }
    }
  }
  walk(root.children, 1);
  return maxDepth;
}

export function canAddRule(root: Group, groupPath: Path): boolean {
  const group = getGroupAt(root, groupPath);
  if (group === null) {
    return false;
  }
  return group.children.length < MAX_CHILDREN;
}

export function canAddGroup(root: Group, groupPath: Path): boolean {
  const group = getGroupAt(root, groupPath);
  if (group === null) {
    return false;
  }
  if (group.children.length >= MAX_CHILDREN) {
    return false;
  }
  const depthOfGroup = groupPath.length + 1;
  if (depthOfGroup + 1 > MAX_DEPTH) {
    return false;
  }
  return true;
}

export function summarize(root: Group): string {
  const count = countRules(root);
  if (count === 0) {
    return '';
  }
  if (count === 1) {
    return '1 rule';
  }
  return `${count} rules`;
}
