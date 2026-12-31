import type { JSONContent } from '@tiptap/core';
import type { Block, SharedPage } from './api.ts';

export interface SharedSave {
  blockId: string;
  position: string;
  type: 'doc';
  content: string;
  baseVersion: number;
  /** The same for every save of this opened page: the page history joins only those. */
  writer: string;
}

export interface SharedPageServer {
  read: () => Promise<SharedPage>;
  /** Refuses with status 409 when another version than `baseVersion` is stored; `payload.stored` says which. */
  write: (save: SharedSave) => Promise<Pick<Block, 'id' | 'position' | 'version'>>;
}

/** What the page says about the last save. 'saving': from the first change on until a save has got through. */
export type SaveStatus = 'saved' | 'saving' | 'refused' | 'idle';

/** Somebody else has stored what this page does not show. `choice`: what the visitor has chosen, while it is carried out. */
export interface Conflict {
  choice: 'theirs' | 'mine' | null;
  error: string | null;
}

/** Whether words of the visitor would be lost if the page were left now. Who has chosen the other version wants them gone. */
export function wouldLoseWords(status: SaveStatus, conflict: Conflict | null): boolean {
  return conflict ? conflict.choice !== 'theirs' : status === 'saving' || status === 'refused';
}

/** How often one "Keep mine" tries while somebody else is writing. */
const KEEP_TRIES = 5;

/** What is saved before anybody has written on a page. The server gives the block its id. */
const UNWRITTEN = { id: 'new', position: 'V', version: 0 };

/** A random UUID. Not crypto.randomUUID: Safari before 15.4 does not have it, and a page opened without https neither. */
export function randomUuid(): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

/**
 * The text of a page that is open through a public edit link. A save replaces only the version that this browser has
 * shown, or that it has stored itself. `same`: whether two documents hold the same text.
 */
export function sharedText(server: SharedPageServer, same: (a: JSONContent, b: JSONContent) => boolean) {
  let writer: string | undefined; // made by the first save: whoever only reads needs none
  let shown = UNWRITTEN;
  /** Sent, but no answer came: it may be stored. Nothing else is sent before that is known, so there is only one. */
  let unanswered: JSONContent | null = null;

  async function read() {
    const page = await server.read();
    const block = page.blocks.find((b) => b.type === 'doc');
    return { page, block: block ?? UNWRITTEN, text: block?.content ? (JSON.parse(block.content) as JSONContent) : null };
  }

  async function store(text: JSONContent): Promise<void> {
    if (unanswered) {
      const stored = await read();
      if (stored.text && same(stored.text, unanswered)) shown = stored.block;
      unanswered = null;
    }
    writer ??= randomUuid();
    try {
      const { id, position, version } = shown;
      shown = await server.write({ blockId: id, position, type: 'doc', content: JSON.stringify(text), baseVersion: version, writer });
    } catch (error) {
      const { status = 0 } = error as { status?: number };
      if (status < 400 || status >= 500) unanswered = text;
      throw error;
    }
  }

  return {
    /** The stored page, to be shown now (sanitised, see images.ts): the next save replaces this version. */
    async load() {
      const stored = await read();
      shown = stored.block;
      unanswered = null;
      return stored;
    },
    store,
    /**
     * Stores a text over the version that is stored now, which this browser has not shown. A member's live words are stored
     * whenever a visitor saves, so while a member types the first try always finds another version than the one just read.
     * The next try follows at once: every pause would let more words come in between.
     */
    async replaceStored(text: JSONContent): Promise<void> {
      let stored: typeof shown | null | undefined;
      for (let tries = 1; ; tries += 1) {
        shown = stored ?? (await read()).block;
        unanswered = null;
        try {
          await store(text);
          break;
        } catch (error) {
          const { status, payload } = error as { status?: number; payload?: { stored?: typeof shown | null } };
          if (status !== 409 || tries === KEEP_TRIES) throw error;
          stored = payload?.stored;
        }
      }
    },
  };
}
