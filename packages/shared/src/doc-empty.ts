// Decides "empty page" from the document JSON alone, so the starter chips do not depend on the order in which
// the live-editing (Yjs) sync and the editor's transaction listener happen to run.
interface DocNode {
  type?: string;
  text?: string;
  content?: DocNode[];
}

export function isDocJsonEmpty(doc: DocNode | null | undefined): boolean {
  const blocks = doc?.content;
  if (!blocks || blocks.length === 0) return true;
  return blocks.every(
    (b) =>
      b.type === 'paragraph' &&
      (b.content ?? []).every((inline) => inline.type === 'text' && (inline.text ?? '') === ''),
  );
}
