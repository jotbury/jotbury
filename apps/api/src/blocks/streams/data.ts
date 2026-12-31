import { emptySanitizers, type DocStreamSanitizers } from './types.ts';

// Owned by the "data" build stream (S6): register its node and mark sanitizers here only.
const sanitizers: DocStreamSanitizers = emptySanitizers();

// Inline database view node: attrs are UUIDs only (databaseId required, viewId optional).
// Anything else drops the node. The web extension (apps/web/src/editor/streams/data.ts)
// is the matching editor side.
sanitizers.nodes.databaseView = (attrs, h) => {
  const databaseId =
    typeof attrs.databaseId === 'string' && h.UUID_RE.test(attrs.databaseId) ? attrs.databaseId : null;
  if (!databaseId) return null;
  const viewId =
    attrs.viewId === null || attrs.viewId === undefined
      ? null
      : typeof attrs.viewId === 'string' && h.UUID_RE.test(attrs.viewId)
        ? attrs.viewId
        : null;
  return { type: 'databaseView', attrs: { databaseId, viewId } };
};

export default sanitizers;
