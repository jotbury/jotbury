// An ordinary batch of edits, taken in, written and read the way a room does it, as one fingerprint. Run as a program it
// prints the fingerprint that a fresh process gets; collab-work-limit.test.ts compares.
import { createHash } from 'node:crypto';
import * as Y from 'yjs';
import { encodeIntegratedState, parkedPart } from '../../src/collab/rooms.ts';
import { takeIn } from '../../src/collab/take-in.ts';
import { validateYDoc } from '../../src/collab/validate.ts';
import { paragraph } from './collab-room.ts';
import { editOf, pageOf } from './yjs-attacks.ts';

const PAGE = pageOf(40);
const link = (text: string, href: string): Y.XmlText => {
  const words = new Y.XmlText();
  words.insert(0, text, { link: { href, target: '_blank', rel: 'noopener noreferrer nofollow' }, bold: true });
  return words;
};
const first = editOf(PAGE, 2, (root) => {
  const line = paragraph('');
  line.insert(0, [link('a link', 'https://example.com/a?b=c')]);
  root.insert(3, [line, paragraph('été 中文 🎉')]);
  root.delete(10, 4);
  (root.get(0) as Y.XmlElement).setAttribute('blockColor', { background: 'red' } as never);
});
const more = editOf(Y.mergeUpdates([PAGE, first]), 2, (root) => root.push([paragraph('typed on top of that')]));
const other = editOf(PAGE, 3, (root) => ((root.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(2, 'by another', { italic: true }));

/** `more` comes before `first`, so it is parked and then released. */
export function ordinaryBatch(): string {
  const hash = createHash('sha256');
  const doc = new Y.Doc();
  Y.applyUpdate(doc, PAGE, 'server');
  for (const update of [more, other, first]) {
    takeIn(doc, update, 'candidate');
    hash.update(parkedPart(update, doc) ?? 'nothing parked');
  }
  hash.update(Y.encodeStateAsUpdate(doc)).update(encodeIntegratedState(doc)).update(Y.encodeStateVector(doc));
  hash.update(Y.mergeUpdates([other, first, more]));
  const { reason, sanitizedJson } = validateYDoc(doc);
  if (!sanitizedJson?.includes('typed on top of that')) throw new Error(`not an ordinary batch: ${reason}`);
  doc.destroy();
  return hash.update(sanitizedJson).digest('hex');
}

if (process.argv[1]?.endsWith('ordinary-batch.ts')) {
  console.log(ordinaryBatch());
  process.exit(0);
}
