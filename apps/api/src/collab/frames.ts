import * as decoding from 'lib0/decoding';

/** How deep a value inside an update may nest. Marks and attributes nest two or three levels; a value nested thousands
 *  deep decodes, but runs the serialiser out of stack whenever the document is written out again. */
const MAX_VALUE_DEPTH = 64;

/** Bits of a struct's info byte (Yjs update format V1). */
const CONTENT_REF = 0b11111;
const FLAGS = 0b11100000;
const HAS_ORIGIN = 0b10000000;
const HAS_RIGHT_ORIGIN = 0b01000000;
const HAS_PARENT_SUB = 0b00100000;
const GC = 0;
const SKIP = 10;
/** Yjs type refs: array, map, text, element (named), fragment, hook (named), XML text. */
const NAMED_TYPES = new Set([3, 5]);
const LAST_TYPE = 6;

/** Thrown for an update no Yjs client produces. */
export class UnusableUpdateError extends Error {}

function refuse(why: string): never {
  throw new UnusableUpdateError(why);
}

function checkValueDepth(value: unknown): void {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_VALUE_DEPTH) refuse('value nested too deep');
    level = level.flatMap((v) => (v !== null && typeof v === 'object' && !(v instanceof Uint8Array) ? Object.values(v) : []));
  }
}

function readJson(decoder: decoding.Decoder): void {
  const text = decoding.readVarString(decoder);
  if (text !== 'undefined') checkValueDepth(JSON.parse(text));
}

/** Reads one struct's content; its length in clock ticks. */
function readContent(decoder: decoding.Decoder, ref: number): number {
  switch (ref) {
    case 1: // deleted
      return decoding.readVarUint(decoder);
    case 2: // JSON values
    case 8: {
      // any values
      const count = decoding.readVarUint(decoder);
      for (let i = 0; i < count; i++) {
        if (ref === 2) readJson(decoder);
        else checkValueDepth(decoding.readAny(decoder));
      }
      return count;
    }
    case 3: // binary
      decoding.readVarUint8Array(decoder);
      return 1;
    case 4: // text
      return decoding.readVarString(decoder).length;
    case 5: // embed
      readJson(decoder);
      return 1;
    case 6: // format
      decoding.readVarString(decoder);
      readJson(decoder);
      return 1;
    case 7: {
      const type = decoding.readVarUint(decoder);
      if (type > LAST_TYPE) refuse('unknown type');
      if (NAMED_TYPES.has(type)) decoding.readVarString(decoder);
      return 1;
    }
    default:
      // 9 is a subdocument: nothing here uses one, and each costs the server a whole Y.Doc for a few bytes.
      return refuse('unknown content');
  }
}

/**
 * Reads a Yjs update (V1) from start to end without building anything from it, and throws unless it is one that Yjs can
 * be given. Yjs trusts what it decodes: an update that is cut off, that announces more structs than it holds, or whose
 * numbers contradict each other (a struct or delete of length 0, a clock past what a number can count, a struct that
 * depends on itself) makes it throw halfway through a change, loop for hours, allocate hundreds of megabytes, or store
 * a document that cannot be loaded again (review 2026-12-22). What depends on the room's document (an update can still
 * contradict it) is caught where the update is applied.
 *
 * Returns, for each Yjs id the update has something of, up to which clock it goes.
 */
export function assertUsableUpdate(update: Uint8Array): Map<number, number> {
  const ends = new Map<number, number>();
  const decoder = decoding.createDecoder(update);
  const readId = (): [client: number, clock: number] => [decoding.readVarUint(decoder), decoding.readVarUint(decoder)];
  const clients = decoding.readVarUint(decoder);
  for (let c = 0; c < clients; c++) {
    const structs = decoding.readVarUint(decoder);
    const client = decoding.readVarUint(decoder);
    let clock = decoding.readVarUint(decoder);
    const readDependency = (): void => {
      const [onClient, onClock] = readId();
      if (onClient === client && onClock >= clock) refuse('struct depends on itself');
    };
    for (let s = 0; s < structs; s++) {
      const info = decoding.readUint8(decoder);
      const ref = info & CONTENT_REF;
      let length: number;
      if (ref === GC || ref === SKIP) {
        // These carry no flags; Yjs's two readers disagree on what one with flags is.
        if (info & FLAGS) refuse('unknown content');
        length = decoding.readVarUint(decoder);
      } else {
        if (info & HAS_ORIGIN) readDependency();
        if (info & HAS_RIGHT_ORIGIN) readDependency();
        if ((info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN)) === 0) {
          if (decoding.readVarUint(decoder) === 1) decoding.readVarString(decoder);
          else readDependency();
          if (info & HAS_PARENT_SUB) decoding.readVarString(decoder);
        }
        length = readContent(decoder, ref);
      }
      clock += length;
      if (length === 0 || !Number.isSafeInteger(clock)) refuse('impossible struct length');
      if (ref !== SKIP) ends.set(client, Math.max(clock, ends.get(client) ?? 0));
    }
  }
  const deleters = decoding.readVarUint(decoder);
  for (let c = 0; c < deleters; c++) {
    decoding.readVarUint(decoder); // whose
    const ranges = decoding.readVarUint(decoder);
    for (let r = 0; r < ranges; r++) {
      const [from, length] = readId();
      if (length === 0 || !Number.isSafeInteger(from + length)) refuse('impossible delete length');
    }
  }
  return ends;
}
