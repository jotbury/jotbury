import * as Y from 'yjs';

interface PmNode {
  type?: unknown;
  text?: unknown;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type?: unknown; attrs?: Record<string, unknown> }>;
  content?: PmNode[];
}

function buildTextAttrs(marks: PmNode['marks']): Record<string, unknown> | undefined {
  if (!Array.isArray(marks) || marks.length === 0) return undefined;
  const attrs: Record<string, unknown> = {};
  for (const mark of marks) {
    if (!mark || typeof mark.type !== 'string' || mark.type.length === 0) continue;
    if (mark.attrs && typeof mark.attrs === 'object' && !Array.isArray(mark.attrs) && Object.keys(mark.attrs).length > 0) {
      attrs[mark.type] = { ...mark.attrs };
    } else {
      attrs[mark.type] = true;
    }
  }
  return Object.keys(attrs).length > 0 ? attrs : undefined;
}

/** ProseMirror nodes in JSON as new Y elements, to be put into a document. */
export function convertChildren(nodes: PmNode[] | undefined): Array<Y.XmlElement | Y.XmlText> {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const out: Array<Y.XmlElement | Y.XmlText> = [];
  let pendingDelta: Array<{ insert: string; attributes?: Record<string, unknown> }> = [];

  const flushText = () => {
    if (pendingDelta.length === 0) return;
    const xmlText = new Y.XmlText();
    xmlText.applyDelta(pendingDelta);
    out.push(xmlText);
    pendingDelta = [];
  };

  for (const child of nodes) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'text' && typeof child.text === 'string') {
      if (child.text.length > 0) {
        const attributes = buildTextAttrs(child.marks);
        pendingDelta.push(attributes ? { insert: child.text, attributes } : { insert: child.text });
      }
      continue;
    }

    flushText();
    if (typeof child.type !== 'string' || child.type.length === 0) continue;
    const el = new Y.XmlElement(child.type);
    if (child.attrs && typeof child.attrs === 'object' && !Array.isArray(child.attrs)) {
      for (const [k, v] of Object.entries(child.attrs)) {
        if (v !== undefined) {
          el.setAttribute(k, v as string);
        }
      }
    }
    const sub = convertChildren(child.content);
    if (sub.length > 0) {
      el.insert(0, sub);
    }
    out.push(el);
  }

  flushText();
  return out;
}

/**
 * Server-side schema-less conversion from ProseMirror `doc` JSON into a Y.Doc
 * (`Y.XmlFragment('default')`).
 */
export function docJsonToYDoc(docJson: unknown, targetDoc?: Y.Doc): Y.Doc {
  const doc = targetDoc ?? new Y.Doc();
  if (!docJson || typeof docJson !== 'object' || Array.isArray(docJson)) {
    return doc;
  }
  const root = docJson as PmNode;
  if (root.type !== 'doc' || !Array.isArray(root.content)) {
    return doc;
  }
  const fragment = doc.getXmlFragment('default');
  const children = convertChildren(root.content);
  if (children.length > 0) {
    doc.transact(() => {
      fragment.insert(0, children);
    }, 'server');
  }
  return doc;
}
