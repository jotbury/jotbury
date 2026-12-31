import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { findQuoteInBlocks, type TextRun } from '@jotbury/shared';

export interface CommentAnchorThread {
  id: string;
  blockId: string | null;
  anchorQuote: string | null;
  resolvedAt: string | null;
}

export interface CommentAnchorMeta {
  threads?: CommentAnchorThread[];
  docBlockId?: string | null;
  flashingThreadId?: string | null;
}

export interface CommentAnchorPluginState {
  threads: CommentAnchorThread[];
  docBlockId: string | null;
  flashingThreadId: string | null;
  decorations: DecorationSet;
  unmatchedIds: Set<string>;
}

export const commentAnchorPluginKey = new PluginKey<CommentAnchorPluginState>('commentAnchor');

/**
 * Extracts plain-text runs with ProseMirror positions for each top-level block.
 */
export function extractTopLevelBlockRuns(doc: PmNode): TextRun[][] {
  const blocks: TextRun[][] = [];
  doc.forEach((blockNode, blockOffset) => {
    const runs: TextRun[] = [];
    if (blockNode.isText) {
      if (blockNode.text) {
        runs.push({ text: blockNode.text, from: blockOffset });
      }
    } else {
      blockNode.descendants((node, pos) => {
        const docPos = blockOffset + 1 + pos;
        if (node.isText && node.text) {
          runs.push({ text: node.text, from: docPos });
          return false;
        }
        if (node.isInline && node.isLeaf) {
          runs.push({ text: '\uFFFC', from: docPos });
          return false;
        }
        return true;
      });
    }
    blocks.push(runs);
  });
  return blocks;
}

function buildDecorations(
  doc: PmNode,
  threads: CommentAnchorThread[],
  docBlockId: string | null,
  flashingThreadId: string | null,
): { decorations: DecorationSet; unmatchedIds: Set<string> } {
  const unmatchedIds = new Set<string>();
  const openAnchored = threads.filter(
    (t) => t.resolvedAt === null && Boolean(t.anchorQuote) && Boolean(t.blockId),
  );
  if (openAnchored.length === 0) {
    return { decorations: DecorationSet.empty, unmatchedIds };
  }

  const blockRuns = extractTopLevelBlockRuns(doc);
  const decos: Decoration[] = [];

  for (const thread of openAnchored) {
    const quote = thread.anchorQuote;
    if (!quote) continue;
    if (docBlockId !== null && thread.blockId !== docBlockId) {
      unmatchedIds.add(thread.id);
      continue;
    }
    const range = findQuoteInBlocks(blockRuns, quote);
    if (!range) {
      unmatchedIds.add(thread.id);
      continue;
    }
    const isFlashing = flashingThreadId === thread.id;
    decos.push(
      Decoration.inline(range.from, range.to, {
        class: isFlashing ? 'comment-anchor-hl comment-anchor-hl-flash' : 'comment-anchor-hl',
        'data-comment-id': thread.id,
      }),
    );
  }

  return {
    decorations: decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty,
    unmatchedIds,
  };
}

export interface CommentAnchorOptions {
  onClickAnchor?: (threadId: string) => void;
}

export const CommentAnchor = Extension.create<CommentAnchorOptions>({
  name: 'commentAnchor',

  addOptions() {
    return {
      onClickAnchor: undefined,
    };
  },

  addProseMirrorPlugins() {
    const onClickAnchor = this.options.onClickAnchor;
    return [
      new Plugin<CommentAnchorPluginState>({
        key: commentAnchorPluginKey,
        state: {
          init: () => ({
            threads: [],
            docBlockId: null,
            flashingThreadId: null,
            decorations: DecorationSet.empty,
            unmatchedIds: new Set<string>(),
          }),
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(commentAnchorPluginKey) as CommentAnchorMeta | undefined;
            if (!meta && !tr.docChanged) {
              return prev;
            }
            const threads = meta?.threads !== undefined ? meta.threads : prev.threads;
            const docBlockId = meta?.docBlockId !== undefined ? meta.docBlockId : prev.docBlockId;
            const flashingThreadId =
              meta?.flashingThreadId !== undefined ? meta.flashingThreadId : prev.flashingThreadId;

            const { decorations, unmatchedIds } = buildDecorations(
              newState.doc,
              threads,
              docBlockId,
              flashingThreadId,
            );
            return {
              threads,
              docBlockId,
              flashingThreadId,
              decorations,
              unmatchedIds,
            };
          },
        },
        props: {
          decorations(state) {
            return commentAnchorPluginKey.getState(state)?.decorations ?? DecorationSet.empty;
          },
          handleDOMEvents: {
            click(_view, event) {
              const target = event.target as HTMLElement | null;
              const el = target?.closest?.('[data-comment-id]') as HTMLElement | null;
              const threadId = el?.getAttribute('data-comment-id');
              if (threadId) {
                onClickAnchor?.(threadId);
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});
