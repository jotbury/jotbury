// Maps Notion blocks and rich text into Jotbury Tiptap/ProseMirror JSON nodes.
// All output is compatible with apps/api/src/blocks/service.ts sanitizeDocContent.

import {
  DEFAULT_CALLOUT_ICON,
  MAX_TODO_INDENT,
  STORED_COLOR_NAMES,
  canToggleHeading,
  normalizeCodeLanguage,
  resolveEmbedUrl,
  sanitizeLinkHref,
  type FileRefValue,
} from '@jotbury/shared';
import { splitCallout } from '../blocks/callout-lines.ts';
import { cutText } from '../storable-text.ts';
import type {
  DownloadedFileRecord,
  ExportManifest,
  IdMapFile,
  NotionBlock,
  NotionColor,
  NotionFileRef,
  NotionIcon,
  NotionRichText,
} from './types.ts';

export interface TiptapNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  content?: TiptapNode[];
}

export interface MediaUploader {
  uploadImage(localFile: DownloadedFileRecord): Promise<string | null>;
  uploadFile(
    localFile: DownloadedFileRecord,
    preferredKind: 'video' | 'audio' | 'file',
  ): Promise<string | null>;
}

export interface BlockMapContext {
  manifest: ExportManifest;
  idMap: IdMapFile;
  usersByNotionIdOrEmail: Map<string, { id: string; name: string }>;
  syncedBlocks: Map<string, NotionBlock[]>;
  media: MediaUploader;
  warn: (kind: string) => void;
  fileUrlKey: (url: string) => string;
  /** Linked views by their id in Notion: the table in Jotbury, and the view of it if there is one. */
  linkedViews?: Map<string, { databaseId: string; viewId: string | null }>;
  /** Told the Notion id of each table that is on the page and not in Jotbury. */
  missingTable?: (notionId: string) => void;
}

const VALID_COLORS = new Set<string>(STORED_COLOR_NAMES);

function mapNotionColor(color: NotionColor | undefined): {
  text?: string;
  background?: string;
} | null {
  if (!color || color === 'default') return null;
  if (color.endsWith('_background')) {
    const base = color.slice(0, -'_background'.length);
    return VALID_COLORS.has(base) ? { background: base } : null;
  }
  return VALID_COLORS.has(color) ? { text: color } : null;
}

function mapRichTextItem(rt: NotionRichText, ctx: BlockMapContext): TiptapNode[] {
  if (rt.type === 'equation') {
    const latex = rt.equation?.expression ?? rt.plain_text ?? '';
    return [{ type: 'mathInline', attrs: { latex } }];
  }

  if (rt.type === 'mention' && rt.mention) {
    const m = rt.mention;
    if (m.type === 'user' && m.user) {
      const email = m.user.person?.email?.toLowerCase();
      const matched =
        (email ? ctx.usersByNotionIdOrEmail.get(email) : undefined) ??
        ctx.usersByNotionIdOrEmail.get(m.user.id);
      if (matched) {
        return [{ type: 'mention', attrs: { kind: 'user', id: matched.id, label: matched.name } }];
      }
      ctx.warn('unmatched_user_mention');
      return [{ type: 'text', text: rt.plain_text || `@${m.user.name ?? 'User'}` }];
    }
    if (m.type === 'page' && m.page) {
      const entry = ctx.idMap.entries[m.page.id];
      if (entry) {
        return [
          {
            type: 'mention',
            attrs: { kind: 'page', id: entry.jotburyId, label: rt.plain_text || 'Page' },
          },
        ];
      }
      ctx.warn('unresolved_page_mention');
      return [{ type: 'text', text: rt.plain_text || '[Page]' }];
    }
    if (m.type === 'database' && m.database) {
      const entry = ctx.idMap.entries[m.database.id];
      const pageId = entry?.hostingPageId ?? entry?.jotburyId;
      if (pageId) {
        return [
          {
            type: 'mention',
            attrs: { kind: 'page', id: pageId, label: rt.plain_text || 'Database' },
          },
        ];
      }
      ctx.warn('unresolved_database_mention');
      return [{ type: 'text', text: rt.plain_text || '[Database]' }];
    }
    if (m.type === 'date' && m.date?.start) {
      const isoDate = m.date.start.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
        return [{ type: 'mention', attrs: { kind: 'date', id: isoDate, label: rt.plain_text || isoDate } }];
      }
      return [{ type: 'text', text: rt.plain_text || m.date.start }];
    }
    if (m.type === 'link_preview' || m.type === 'link_mention') {
      const url = m.link_preview?.url ?? m.link_mention?.href ?? rt.href;
      const safe = sanitizeLinkHref(url);
      const label = rt.plain_text || m.link_mention?.title || url || '';
      if (safe && label) {
        return [{ type: 'text', text: label, marks: [{ type: 'link', attrs: { href: safe } }] }];
      }
      if (url && label) ctx.warn('link_dropped');
      return label ? [{ type: 'text', text: label }] : [];
    }
  }

  const text = rt.plain_text ?? rt.text?.content ?? '';
  if (text.length === 0) return [];

  const marks: Array<{ type: string; attrs?: Record<string, unknown> }> = [];
  const ann = rt.annotations;
  if (ann?.bold) marks.push({ type: 'bold' });
  if (ann?.italic) marks.push({ type: 'italic' });
  if (ann?.strikethrough) marks.push({ type: 'strike' });
  if (ann?.underline) marks.push({ type: 'underline' });
  if (ann?.code) marks.push({ type: 'code' });

  const col = mapNotionColor(ann?.color);
  if (col?.text) marks.push({ type: 'textStyle', attrs: { color: col.text } });
  if (col?.background) marks.push({ type: 'highlight', attrs: { color: col.background } });

  const rawHref = rt.href ?? rt.text?.link?.url ?? null;
  if (rawHref) {
    const safeHref = sanitizeLinkHref(rawHref);
    if (safeHref) {
      marks.push({ type: 'link', attrs: { href: safeHref } });
    } else ctx.warn('link_dropped'); // the words stay
  }

  return [marks.length > 0 ? { type: 'text', text, marks } : { type: 'text', text }];
}

export function mapRichTextArray(items: unknown, ctx: BlockMapContext): TiptapNode[] {
  if (!Array.isArray(items)) return [];
  const out: TiptapNode[] = [];
  for (const item of items) {
    for (const node of mapRichTextItem(item as NotionRichText, ctx)) out.push(...withLineBreaks(node));
  }
  return out;
}

/** A line break inside a text as the editor writes it. As a character it is shown, but gone in what is exported from Jotbury. */
function withLineBreaks(node: TiptapNode): TiptapNode[] {
  if (!node.text?.includes('\n')) return [node];
  return node.text.split('\n').flatMap((text, i) => [...(i > 0 ? [{ type: 'hardBreak' }] : []), ...(text ? [{ ...node, text }] : [])]);
}

function richTextToPlain(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return (items as NotionRichText[]).map((r) => r.plain_text ?? '').join('');
}

/** Notion's own icons are drawings that only Notion has, by name. Those that were in use on 2026-12-22, as an emoji. */
const NOTION_ICONS: Readonly<Record<string, string>> = {
  checklist: '✅',
  compass: '🧭',
  'user-circle': '👤',
  'video-camera': '🎥',
};

/** The emoji for an icon; null for none, and for a picture or a drawing that there is no emoji for, which is counted. */
export function iconEmoji(icon: NotionIcon | null | undefined, warn: (kind: string) => void): string | null {
  if (!icon) return null;
  const emoji = icon.type === 'emoji' ? icon.emoji : icon.type === 'icon' ? NOTION_ICONS[icon.icon?.name ?? ''] : undefined;
  if (!emoji) warn('icon_dropped');
  return emoji ?? null;
}

/** The colour of a whole line on its texts, those that have one of their own left out. */
function tinted(nodes: TiptapNode[], color: { text?: string; background?: string } | null): TiptapNode[] {
  if (!color) return nodes;
  const mark = color.text
    ? { type: 'textStyle', attrs: { color: color.text } }
    : { type: 'highlight', attrs: { color: color.background } };
  return nodes.map((n) => {
    const own = n.marks?.some((m) => m.type === 'textStyle' || m.type === 'highlight');
    return n.type !== 'text' || own ? n : { ...n, marks: [...(n.marks ?? []), mark] };
  });
}

function makeCalloutNode(text: string, icon = '⚠️', color = 'yellow'): TiptapNode {
  return {
    type: 'callout',
    attrs: { icon, color },
    content: [{ type: 'text', text }],
  };
}

function getFileUrlFromPayload(payload: Record<string, unknown>): string | null {
  if (payload.type === 'file') {
    const f = payload.file as { url?: string } | undefined;
    return typeof f?.url === 'string' ? f.url : null;
  }
  if (payload.type === 'external') {
    const e = payload.external as { url?: string } | undefined;
    return typeof e?.url === 'string' ? e.url : null;
  }
  return null;
}

async function mapSingleBlock(blk: NotionBlock, ctx: BlockMapContext): Promise<TiptapNode[]> {
  const payload = (blk[blk.type] as Record<string, unknown> | undefined) ?? {};
  const color = mapNotionColor(payload.color as NotionColor | undefined);
  const handlesOwnChildren = blk.type === 'table' || blk.type === 'column_list';
  const childBlocks = !handlesOwnChildren && Array.isArray(blk.children) && blk.children.length > 0
    ? await mapNotionBlocks(blk.children, ctx)
    : [];

  switch (blk.type) {
    case 'paragraph': {
      const content = mapRichTextArray(payload.rich_text, ctx);
      const node: TiptapNode = {
        type: 'paragraph',
        ...(color ? { attrs: { blockColor: color } } : {}),
        ...(content.length > 0 ? { content } : {}),
      };
      return [node, ...childBlocks];
    }

    case 'heading_1':
    case 'heading_2':
    case 'heading_3':
    case 'heading_4': {
      const level = Number(blk.type.slice(-1));
      const isToggleable = payload.is_toggleable === true && canToggleHeading(level);
      const content = mapRichTextArray(payload.rich_text, ctx);
      const node: TiptapNode = {
        type: 'heading',
        attrs: {
          level,
          ...(isToggleable ? { collapsible: true, open: false } : {}),
          ...(color ? { blockColor: color } : {}),
        },
        ...(content.length > 0 ? { content } : {}),
      };
      return [node, ...childBlocks];
    }

    case 'toggle': {
      const summary = tinted(mapRichTextArray(payload.rich_text, ctx), color); // a toggle has no colour in Jotbury, its text has
      const body = childBlocks.length > 0 ? childBlocks : [{ type: 'paragraph' }];
      return [
        {
          type: 'toggle',
          attrs: { open: false },
          content: [
            { type: 'toggleSummary', ...(summary.length > 0 ? { content: summary } : {}) },
            { type: 'toggleContent', content: body },
          ],
        },
      ];
    }

    case 'quote': {
      const content = mapRichTextArray(payload.rich_text, ctx);
      const inner: TiptapNode[] = [
        { type: 'paragraph', ...(content.length > 0 ? { content } : {}) },
        ...childBlocks,
      ];
      return [
        {
          type: 'blockquote',
          ...(color ? { attrs: { blockColor: color } } : {}),
          content: inner,
        },
      ];
    }

    case 'callout': {
      const icon = iconEmoji(payload.icon as NotionIcon | null | undefined, ctx.warn) ?? DEFAULT_CALLOUT_ICON;
      const content = mapRichTextArray(payload.rich_text, ctx);
      const calloutColor = color?.background ?? color?.text ?? null;
      const node: TiptapNode = {
        type: 'callout',
        attrs: {
          icon,
          color: calloutColor,
          ...(color ? { blockColor: color } : {}),
        },
        content: [{ type: 'paragraph', content }, ...childBlocks],
      };
      // Jotbury's callout holds text only: the lines inside become lines of it, what is no line stands below it.
      return splitCallout(node, null) as TiptapNode[];
    }

    case 'code': {
      const text = richTextToPlain(payload.rich_text);
      const lang = normalizeCodeLanguage(payload.language);
      return [
        {
          type: 'codeBlock',
          attrs: { language: lang },
          content: text.length > 0 ? [{ type: 'text', text }] : [],
        },
      ];
    }

    case 'equation': {
      const latex = typeof payload.expression === 'string' ? payload.expression : '';
      return [{ type: 'mathBlock', attrs: { latex } }];
    }

    case 'divider':
      return [{ type: 'horizontalRule' }];

    case 'table_of_contents':
      return [{ type: 'tableOfContents' }];

    case 'table_row':
    case 'column':
      return [];

    case 'table': {
      const hasColumnHeader = payload.has_column_header === true;
      const hasRowHeader = payload.has_row_header === true;
      const rawRows = Array.isArray(blk.children) ? blk.children : [];
      const rows: TiptapNode[] = [];
      for (let rIdx = 0; rIdx < rawRows.length; rIdx++) {
        const rowBlk = rawRows[rIdx];
        if (rowBlk.type !== 'table_row') continue;
        const rowPayload = (rowBlk.table_row as { cells?: unknown[] } | undefined) ?? {};
        const cells = Array.isArray(rowPayload.cells) ? rowPayload.cells : [];
        rows.push({
          type: 'tableRow',
          attrs: {},
          content: cells.map((cell, cIdx) => {
            const isHeader = (hasColumnHeader && rIdx === 0) || (hasRowHeader && cIdx === 0);
            const cellInline = mapRichTextArray(cell, ctx);
            return {
              type: isHeader ? 'tableHeader' : 'tableCell',
              attrs: { colspan: 1, rowspan: 1, colwidth: null },
              content: [{ type: 'paragraph', ...(cellInline.length > 0 ? { content: cellInline } : {}) }],
            };
          }),
        });
      }
      return rows.length > 0 ? [{ type: 'table', attrs: {}, content: rows }] : [];
    }

    case 'column_list': {
      const rawCols = Array.isArray(blk.children) ? blk.children : [];
      const columns: TiptapNode[] = [];
      for (const col of rawCols) {
        if (col.type !== 'column') continue;
        const colContent = Array.isArray(col.children)
          ? await mapNotionBlocks(col.children, ctx)
          : [];
        columns.push({
          type: 'column',
          content: colContent.length > 0 ? colContent : [{ type: 'paragraph' }],
        });
      }
      if (columns.length >= 2) {
        return [{ type: 'columnList', content: columns }];
      }
      return columns.flatMap((c) => c.content!);
    }

    case 'image': {
      const url = getFileUrlFromPayload(payload);
      const caption = richTextToPlain(payload.caption);
      if (url && payload.type === 'file') {
        const rec = ctx.manifest.files[ctx.fileUrlKey(url)];
        if (rec) {
          const imageId = await ctx.media.uploadImage(rec);
          if (imageId) {
            return [{ type: 'image', attrs: { imageId, alt: caption, width: 100, layout: 'center' } }];
          }
        }
      }
      // A picture of Notion's own that did not come along is lost. One from elsewhere is still there, behind its link.
      ctx.warn(payload.type === 'file' ? 'file_missing' : 'image_fallback');
      if (url) {
        const safe = sanitizeLinkHref(url);
        if (safe) {
          return [
            {
              type: 'paragraph',
              content: [
                {
                  type: 'text',
                  text: caption || safe,
                  marks: [{ type: 'link', attrs: { href: safe } }],
                },
              ],
            },
          ];
        }
      }
      return [makeCalloutNode(`Unsupported Notion image block`)];
    }

    case 'video':
    case 'audio':
    case 'file':
    case 'pdf': {
      const kind: 'video' | 'audio' | 'file' =
        blk.type === 'video' ? 'video' : blk.type === 'audio' ? 'audio' : 'file';
      const nodeType = blk.type === 'video' ? 'video' : blk.type === 'audio' ? 'audio' : 'fileBlock';
      const url = getFileUrlFromPayload(payload);
      const caption = richTextToPlain(payload.caption);
      if (url && payload.type === 'file') {
        const rec = ctx.manifest.files[ctx.fileUrlKey(url)];
        if (rec) {
          const fileId = await ctx.media.uploadFile(rec, kind);
          if (fileId) {
            return [{ type: nodeType, attrs: { fileId, caption } }];
          }
        }
      }
      ctx.warn(payload.type === 'file' ? 'file_missing' : 'file_fallback');
      if (url) {
        const safe = sanitizeLinkHref(url);
        if (safe) {
          return [{ type: 'bookmark', attrs: { url: safe, title: caption, description: '', image: '', siteName: '' } }];
        }
      }
      return [makeCalloutNode(`Unsupported Notion ${blk.type} block`)];
    }

    case 'bookmark':
    case 'link_preview': {
      const url = typeof payload.url === 'string' ? payload.url : null;
      const safe = sanitizeLinkHref(url);
      if (safe) {
        const caption = richTextToPlain(payload.caption);
        return [{ type: 'bookmark', attrs: { url: safe, title: caption, description: '', image: '', siteName: '' } }];
      }
      ctx.warn('invalid_bookmark_url');
      return [makeCalloutNode(`Unsupported Notion ${blk.type} block`)];
    }

    case 'embed': {
      const url = typeof payload.url === 'string' ? payload.url : null;
      if (url) {
        const resolved = resolveEmbedUrl(url);
        if (resolved) {
          return [{ type: 'embed', attrs: { url: resolved.originalUrl, provider: resolved.provider } }];
        }
        const safe = sanitizeLinkHref(url);
        if (safe) {
          ctx.warn('embed_to_bookmark');
          return [{ type: 'bookmark', attrs: { url: safe, title: '', description: '', image: '', siteName: '' } }];
        }
      }
      ctx.warn('unsupported_embed');
      return [makeCalloutNode('Unsupported Notion block: embed')];
    }

    case 'child_page': {
      const entry = ctx.idMap.entries[blk.id];
      if (entry) {
        return [{ type: 'pageLink', attrs: { pageId: entry.jotburyId } }];
      }
      ctx.warn('child_page_missing');
      const title = typeof payload.title === 'string' ? payload.title : 'Subpage';
      return [{ type: 'paragraph', content: [{ type: 'text', text: title }] }];
    }

    case 'child_database': {
      const entry = ctx.idMap.entries[blk.id];
      if (entry) {
        return [{ type: 'databaseView', attrs: { databaseId: entry.jotburyId, viewId: null } }];
      }
      const linked = ctx.linkedViews?.get(blk.id);
      if (linked) return [{ type: 'databaseView', attrs: { ...linked } }];
      ctx.warn('child_database_missing');
      ctx.missingTable?.(blk.id);
      const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title : 'Database';
      return [{ type: 'paragraph', content: [{ type: 'text', text: title }] }];
    }

    case 'link_to_page': {
      const targetId =
        typeof payload.page_id === 'string'
          ? payload.page_id
          : typeof payload.database_id === 'string'
            ? payload.database_id
            : null;
      const entry = targetId ? ctx.idMap.entries[targetId] : undefined;
      const pageId = entry?.hostingPageId ?? entry?.jotburyId;
      if (pageId) {
        return [{ type: 'pageLink', attrs: { pageId } }];
      }
      ctx.warn('unresolved_link_to_page');
      return [makeCalloutNode('Unsupported Notion block: link_to_page')];
    }

    case 'synced_block': {
      const syncedFrom = payload.synced_from as { block_id?: string } | null | undefined;
      if (syncedFrom?.block_id) {
        const sourceBlocks = ctx.syncedBlocks.get(syncedFrom.block_id) ?? [];
        return mapNotionBlocks(sourceBlocks, ctx);
      }
      return childBlocks;
    }

    default: {
      ctx.warn('unsupported_block');
      return [makeCalloutNode(`Unsupported Notion block: ${blk.type}`), ...childBlocks];
    }
  }
}

export async function mapNotionBlocks(
  blocks: NotionBlock[],
  ctx: BlockMapContext,
): Promise<TiptapNode[]> {
  const out: TiptapNode[] = [];
  let i = 0;

  while (i < blocks.length) {
    const blk = blocks[i];

    if (blk.type === 'bulleted_list_item' || blk.type === 'numbered_list_item') {
      const listType = blk.type;
      const items: TiptapNode[] = [];
      while (i < blocks.length && blocks[i].type === listType) {
        const cur = blocks[i];
        const p = (cur[listType] as Record<string, unknown> | undefined) ?? {};
        const col = mapNotionColor(p.color as NotionColor | undefined);
        const inline = mapRichTextArray(p.rich_text, ctx);
        const children = Array.isArray(cur.children) && cur.children.length > 0
          ? await mapNotionBlocks(cur.children, ctx)
          : [];
        items.push({
          type: 'listItem',
          ...(col ? { attrs: { blockColor: col } } : {}),
          content: [
            { type: 'paragraph', ...(inline.length > 0 ? { content: inline } : {}) },
            ...children,
          ],
        });
        i++;
      }
      out.push(
        listType === 'numbered_list_item'
          ? { type: 'orderedList', attrs: { start: 1 }, content: items }
          : { type: 'bulletList', content: items },
      );
      continue;
    }

    if (blk.type === 'to_do') {
      let items: TiptapNode[] = [];
      const flushItems = () => {
        if (items.length > 0) {
          out.push({ type: 'taskList', content: items });
          items = [];
        }
      };
      const visitTodo = async (todoBlk: NotionBlock, indent: number): Promise<void> => {
        const p = (todoBlk.to_do as Record<string, unknown> | undefined) ?? {};
        const checked = p.checked === true;
        const inline = mapRichTextArray(p.rich_text, ctx);
        items.push({
          type: 'taskItem',
          attrs: { checked, ...(indent > 0 ? { indent } : {}) },
          ...(inline.length > 0 ? { content: inline } : {}),
        });
        if (!Array.isArray(todoBlk.children) || todoBlk.children.length === 0) return;
        const childIndent = Math.min(indent + 1, MAX_TODO_INDENT);
        let k = 0;
        while (k < todoBlk.children.length) {
          const child = todoBlk.children[k];
          if (child.type === 'to_do') {
            await visitTodo(child, childIndent);
            k++;
          } else {
            flushItems();
            const nonTodoStart = k;
            while (k < todoBlk.children.length && todoBlk.children[k].type !== 'to_do') {
              k++;
            }
            out.push(...(await mapNotionBlocks(todoBlk.children.slice(nonTodoStart, k), ctx)));
          }
        }
      };
      while (i < blocks.length && blocks[i].type === 'to_do') {
        await visitTodo(blocks[i], 0);
        i++;
      }
      flushItems();
      continue;
    }

    out.push(...(await mapSingleBlock(blk, ctx)));
    i++;
  }

  return out;
}

/** A file that is only a link in Notion, as a link. An address that a link cannot have stays readable. */
function linkedFile(url: string, name: string): TiptapNode {
  const safe = sanitizeLinkHref(url.trim().replaceAll(' ', '%20')); // Notion lets a space stand, a browser writes it like this
  return safe
    ? { type: 'bookmark', attrs: { url: safe, title: name, description: '', image: '', siteName: '' } }
    : { type: 'paragraph', content: [{ type: 'text', text: `${name} (${url})` }] };
}

/**
 * The files of one cell of a row. `refs` is what stands in the cell: files, `room` at most. A picture, a link and whatever is
 * over that number cannot stand in a cell of Jotbury; they come back as blocks, for the row's page, under the column's name.
 */
export async function mapCellFiles(
  columnName: string,
  files: NotionFileRef[],
  room: number,
  ctx: Pick<BlockMapContext, 'manifest' | 'media' | 'fileUrlKey' | 'warn'>,
): Promise<{ refs: FileRefValue[]; blocks: TiptapNode[] }> {
  const refs: FileRefValue[] = [];
  const blocks: TiptapNode[] = [];
  for (const f of files) {
    if (f.external?.url) {
      blocks.push(linkedFile(f.external.url, f.name || f.external.url));
      continue;
    }
    const rec = f.file?.url ? ctx.manifest.files[ctx.fileUrlKey(f.file.url)] : undefined;
    if (!rec) {
      ctx.warn('row_file_missing');
      continue;
    }
    const name = f.name ?? rec.originalName;
    const mime = (rec.mime ?? '').toLowerCase();
    const imageId = mime.startsWith('image/') ? await ctx.media.uploadImage(rec) : null;
    if (imageId) {
      blocks.push({ type: 'image', attrs: { imageId, alt: name, width: 100, layout: 'center' } });
      continue;
    }
    const kind = mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'file';
    const fileId = await ctx.media.uploadFile(rec, kind);
    if (!fileId) ctx.warn('row_file_upload_failed');
    else if (refs.length < room) refs.push({ fileId, name: cutText(name, 200) });
    else blocks.push({ type: kind === 'file' ? 'fileBlock' : kind, attrs: { fileId, caption: name } });
  }
  if (blocks.length > 0) {
    blocks.unshift({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: columnName }] });
  }
  return { refs, blocks };
}
