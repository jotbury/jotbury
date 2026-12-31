import { resolveEmbedUrl } from '@jotbury/shared';
import type { DocStreamSanitizers, NodeSanitizer } from './types.ts';

function sanitizeString(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.slice(0, maxLen);
}

function sanitizeHttpUrl(val: unknown, httpsOnly: boolean): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (httpsOnly) {
    if (u.protocol !== 'https:') return null;
  } else if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return null;
  }
  if (u.username || u.password) return null;
  return u.toString();
}

function makeMediaNodeSanitizer(type: 'video' | 'audio' | 'fileBlock'): NodeSanitizer {
  return (attrs, h) => {
    const fileId = typeof attrs.fileId === 'string' && h.UUID_RE.test(attrs.fileId) ? attrs.fileId : null;
    if (!fileId) return null;
    const caption = sanitizeString(attrs.caption, 500);
    return { type, attrs: { fileId, caption } };
  };
}

const LINK_PREVIEW_IMAGE_RE = /^\/api\/link-preview\/image\/[0-9a-f]{64}$/;

const sanitizeBookmark: NodeSanitizer = (attrs) => {
  const url = sanitizeHttpUrl(attrs.url, false);
  if (!url) return null;
  const title = sanitizeString(attrs.title, 200);
  const description = sanitizeString(attrs.description, 300);
  const rawImage = typeof attrs.image === 'string' ? attrs.image.trim() : '';
  const image = LINK_PREVIEW_IMAGE_RE.test(rawImage) ? rawImage : '';
  const siteName = sanitizeString(attrs.siteName, 100);
  return {
    type: 'bookmark',
    attrs: { url, title, description, image, siteName },
  };
};

const sanitizeEmbed: NodeSanitizer = (attrs) => {
  if (typeof attrs.url !== 'string') return null;
  const resolved = resolveEmbedUrl(attrs.url);
  if (!resolved) return null;
  return {
    type: 'embed',
    attrs: {
      url: resolved.originalUrl,
      provider: resolved.provider,
    },
  };
};

function makeMathSanitizer(type: 'mathInline' | 'mathBlock'): NodeSanitizer {
  return (attrs) => {
    if (typeof attrs.latex !== 'string') return null;
    return {
      type,
      attrs: { latex: attrs.latex.slice(0, 2000) },
    };
  };
}

// Owned by the "blocks" build stream: register its node and mark sanitizers here only.
const sanitizers: DocStreamSanitizers = {
  nodes: {
    video: makeMediaNodeSanitizer('video'),
    audio: makeMediaNodeSanitizer('audio'),
    fileBlock: makeMediaNodeSanitizer('fileBlock'),
    bookmark: sanitizeBookmark,
    embed: sanitizeEmbed,
    mathInline: makeMathSanitizer('mathInline'),
    mathBlock: makeMathSanitizer('mathBlock'),
  },
  marks: {},
};

export default sanitizers;
