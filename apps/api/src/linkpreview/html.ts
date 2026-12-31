import { storableText } from '../storable-text.ts';

// Minimal tolerant HTML <head> scanner for link-preview metadata (no regex on untrusted HTML).

export interface HeadMetadata {
  title: string;
  description: string;
  image: string;
  siteName: string;
  favicon: string;
}

const MAX_SCAN_CHARS = 256 * 1024;

function decodeEntities(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const amp = input.indexOf('&', i);
    if (amp === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);
    const semi = input.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 12) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const entity = input.slice(amp + 1, semi);
    const lower = entity.toLowerCase();
    if (lower === 'amp') out += '&';
    else if (lower === 'lt') out += '<';
    else if (lower === 'gt') out += '>';
    else if (lower === 'quot') out += '"';
    else if (lower === 'apos' || lower === '#39') out += "'";
    else if (lower === 'nbsp') out += ' ';
    else if (lower.startsWith('#x')) {
      const cp = parseInt(lower.slice(2), 16);
      out += Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : `&${entity};`;
    } else if (lower.startsWith('#')) {
      const cp = parseInt(lower.slice(1), 10);
      out += Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : `&${entity};`;
    } else {
      out += `&${entity};`;
    }
    i = semi + 1;
  }
  return out;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /\s/.test(raw[i])) i++;
    if (i >= len || raw[i] === '/') break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(raw[i])) i++;
    const name = raw.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(raw[i])) i++;
    let value = '';
    if (i < len && raw[i] === '=') {
      i++;
      while (i < len && /\s/.test(raw[i])) i++;
      if (i < len && (raw[i] === '"' || raw[i] === "'")) {
        const quote = raw[i++];
        const valStart = i;
        while (i < len && raw[i] !== quote) i++;
        value = raw.slice(valStart, i);
        if (i < len && raw[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(raw[i])) i++;
        value = raw.slice(valStart, i);
      }
    }
    if (name && !(name in attrs)) {
      attrs[name] = decodeEntities(value).trim();
    }
  }
  return attrs;
}

function resolveImageUrl(raw: string | undefined, baseUrl: string): string {
  if (!raw) return '';
  try {
    const u = new URL(raw, baseUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    const s = u.toString();
    return s.length <= 2048 ? s : '';
  } catch {
    return '';
  }
}

/**
 * Case-insensitive ASCII search for `</tagName` starting at `fromIndex` without
 * copying or lowercasing the scan buffer.
 */
function indexOfCloseTag(haystack: string, tagNameLower: string, fromIndex: number): number {
  const needleLen = 2 + tagNameLower.length; // '</' + tagName
  let pos = fromIndex;
  while (pos <= haystack.length - needleLen) {
    const lt = haystack.indexOf('<', pos);
    if (lt === -1 || lt + needleLen > haystack.length) return -1;
    if (haystack.charCodeAt(lt + 1) === 47) {
      let match = true;
      for (let j = 0; j < tagNameLower.length; j++) {
        let ch = haystack.charCodeAt(lt + 2 + j);
        if (ch >= 65 && ch <= 90) ch += 32;
        if (ch !== tagNameLower.charCodeAt(j)) {
          match = false;
          break;
        }
      }
      if (match) {
        const next = lt + needleLen;
        if (next === haystack.length) return lt;
        const nc = haystack.charCodeAt(next);
        // Must end tag name: '>' (62), '/' (47), or ASCII whitespace (<= 32)
        if (nc === 62 || nc === 47 || nc <= 32) return lt;
      }
    }
    pos = lt + 1;
  }
  return -1;
}

function resolveFaviconUrl(raw: string | undefined, baseUrl: string): string {
  if (!raw) return '';
  try {
    const u = new URL(raw, baseUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    const s = u.toString();
    return s.length <= 2048 ? s : '';
  } catch {
    return '';
  }
}

function cleanText(s: string | undefined, maxLen: number): string {
  if (!s) return '';
  return storableText(s.replace(/\s+/g, ' ').trim().slice(0, maxLen));
}

export function parseHeadMetadata(html: string, baseUrl: string): HeadMetadata {
  const slice = html.slice(0, MAX_SCAN_CHARS);
  let titleTag = '';
  let ogTitle = '';
  let twitterTitle = '';
  let ogDesc = '';
  let metaDesc = '';
  let twitterDesc = '';
  let ogImage = '';
  let twitterImage = '';
  let ogSiteName = '';
  let favicon = '';

  let i = 0;
  while (i < slice.length) {
    const lt = slice.indexOf('<', i);
    if (lt === -1) break;

    if (slice.startsWith('<!--', lt)) {
      const endComment = slice.indexOf('-->', lt + 4);
      if (endComment === -1) break;
      i = endComment + 3;
      continue;
    }

    const gt = slice.indexOf('>', lt + 1);
    if (gt === -1) break;

    const tagContent = slice.slice(lt + 1, gt).trim();
    if (!tagContent || tagContent.startsWith('!')) {
      i = gt + 1;
      continue;
    }

    let spaceIdx = 0;
    while (spaceIdx < tagContent.length && !/[\s/]/.test(tagContent[spaceIdx])) spaceIdx++;
    const tagName = tagContent.slice(0, spaceIdx).toLowerCase();
    const attrStr = tagContent.slice(spaceIdx);

    if (tagName === '/head' || tagName === 'body') {
      break;
    }

    if (tagName === 'script' || tagName === 'style') {
      const closeIdx = indexOfCloseTag(slice, tagName, gt + 1);
      if (closeIdx === -1) break;
      const closeGt = slice.indexOf('>', closeIdx);
      i = closeGt === -1 ? closeIdx + 2 + tagName.length : closeGt + 1;
      continue;
    }

    if (tagName === 'title' && !titleTag) {
      const closeIdx = indexOfCloseTag(slice, 'title', gt + 1);
      if (closeIdx !== -1) {
        titleTag = decodeEntities(slice.slice(gt + 1, closeIdx));
        const closeGt = slice.indexOf('>', closeIdx);
        i = closeGt === -1 ? closeIdx + 7 : closeGt + 1;
        continue;
      }
    } else if (tagName === 'meta') {
      const attrs = parseAttributes(attrStr);
      const key = (attrs.property || attrs.name || '').toLowerCase();
      const content = attrs.content ?? '';
      if (key === 'og:title' && !ogTitle) ogTitle = content;
      else if (key === 'twitter:title' && !twitterTitle) twitterTitle = content;
      else if (key === 'og:description' && !ogDesc) ogDesc = content;
      else if (key === 'description' && !metaDesc) metaDesc = content;
      else if (key === 'twitter:description' && !twitterDesc) twitterDesc = content;
      else if (key === 'og:image' && !ogImage) ogImage = content;
      else if (key === 'twitter:image' && !twitterImage) twitterImage = content;
      else if (key === 'og:site_name' && !ogSiteName) ogSiteName = content;
    } else if (tagName === 'link') {
      const attrs = parseAttributes(attrStr);
      const rel = (attrs.rel || '').toLowerCase().split(/\s+/);
      if ((rel.includes('icon') || rel.includes('shortcut')) && attrs.href && !favicon) {
        favicon = attrs.href;
      }
    }

    i = gt + 1;
  }

  let fallbackSite = '';
  try {
    fallbackSite = new URL(baseUrl).hostname;
  } catch {
    fallbackSite = '';
  }

  return {
    title: cleanText(ogTitle || twitterTitle || titleTag, 200),
    description: cleanText(ogDesc || metaDesc || twitterDesc, 300),
    image: resolveImageUrl(ogImage || twitterImage, baseUrl),
    siteName: cleanText(ogSiteName || fallbackSite, 100),
    favicon: resolveFaviconUrl(favicon, baseUrl),
  };
}
