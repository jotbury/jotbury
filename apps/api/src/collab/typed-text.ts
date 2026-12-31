import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';

/** A piece of a document as it is stored in the page's block. */
export interface DocNode {
  type?: string;
  text?: string;
  content?: DocNode[];
}

/**
 * The text that `updates` would add to a page, line by line, without taking them in: that may be what cannot be done with
 * them. In the order in which it would be read, as far as it was typed in one place; what was typed in several places comes
 * place by place, in the order it was typed. What is on the page (`known`, its state vector) is left out, and what the updates delete again.
 *
 * For this they are taken into an empty document, where whatever hangs on the page hangs on nothing. That is quick: what
 * makes edits slow is what others have typed in the same place.
 */
export function typedText(updates: Uint8Array[], known: Uint8Array): string[] {
  const { structs, ds } = Y.decodeUpdate(Y.diffUpdate(Y.mergeUpdates(updates), known));
  const own = new Map<number, Array<Y.Item | Y.GC>>();
  for (const struct of structs) {
    const { client, clock } = struct.id;
    let list = own.get(client);
    if (!list) {
      own.set(client, (list = []));
      if (clock > 0) list.push(new Y.GC(Y.createID(client, 0), clock)); // what the page has already
    }
    list.push(struct instanceof Y.Skip ? new Y.GC(struct.id, struct.length) : struct);
  }
  const isOwn = (id: Y.ID | null): boolean => {
    const list = id && own.get(id.client);
    return !!list && id.clock < list.at(-1)!.id.clock + list.at(-1)!.length && list[Y.findIndexSS(list, id.clock)] instanceof Y.Item;
  };
  let places = 0;
  const encoder = new Y.UpdateEncoderV1();
  const out = encoder.restEncoder;
  const write = (...numbers: number[]) => numbers.forEach((n) => encoding.writeVarUint(out, n));
  write(own.size);
  for (const [client, list] of own) {
    write(list.length, client, 0);
    for (const struct of list) {
      if (struct instanceof Y.Item) {
        if (!isOwn(struct.origin)) struct.origin = null;
        if (!isOwn(struct.rightOrigin)) struct.rightOrigin = null;
        const inside = struct.parent instanceof Y.ID && isOwn(struct.parent);
        if (!struct.origin && !struct.rightOrigin && !inside) {
          // Another place on the page. An attribute of something there stays one, and is not read.
          (struct as { parent: unknown }).parent = `place ${places++}`;
        }
      }
      struct.write(encoder, 0);
    }
  }
  write(ds.clients.size);
  for (const [client, ranges] of ds.clients) {
    write(client, ranges.length);
    for (const { clock, len } of ranges) write(clock, len);
  }
  const doc = new Y.Doc();
  Y.applyUpdate(doc, encoder.toUint8Array());
  return [...doc.share.values()].flatMap((place) => linesOf(place));
}

/** The lines of text in a part of a live document, without the empty ones. */
export function linesOf(part: Y.AbstractType<any>): string[] {
  const lines = [''];
  const read = (type: Y.AbstractType<any>): void => {
    for (let item = type._start; item; item = item.right) {
      if (item.deleted) continue;
      const { content } = item;
      if (content instanceof Y.ContentString) lines[lines.length - 1] += content.str;
      if (!(content instanceof Y.ContentType)) continue;
      if (content.type instanceof Y.XmlElement && content.type._start === null) {
        lines[lines.length - 1] += ' '; // a line break, a picture, somebody mentioned
        continue;
      }
      if (content.type instanceof Y.XmlElement) lines.push('');
      read(content.type);
      if (content.type instanceof Y.XmlElement) lines.push('');
    }
  };
  read(part);
  return lines.filter((line) => line.trim() !== '');
}

/** The same for a stored document. */
export function linesOfBlock(doc: DocNode): string[] {
  const lines = [''];
  const read = ({ text, content }: DocNode): void => {
    if (text !== undefined) lines[lines.length - 1] += text;
    else if (!content?.length) lines[lines.length - 1] += ' ';
    else {
      lines.push('');
      content.forEach(read);
      lines.push('');
    }
  };
  read(doc);
  return lines.filter((line) => line.trim() !== '');
}
