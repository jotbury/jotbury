import { unzipSync } from 'fflate';
import {
  createZipEntryFilter,
  isUnsafeZipPath,
  MAX_IMPORT_IMAGES,
  MAX_IMPORT_PAGES,
  MAX_ZIP_EXPANDED_BYTES,
  type ImportPagePlan,
} from '@jotbury/shared';
import { stripNotionIdSuffix } from './import-markdown.ts';

export type { ImportPagePlan };

const DOC_EXT_RE = /\.(md|markdown|txt)$/i;
const HTML_EXT_RE = /\.(html?|xhtml)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|heic|heif)$/i;

export interface ZipImportPlan {
  pages: ImportPagePlan[];
  imagesByPath: Map<string, { name: string; bytes: Uint8Array }>;
  warnings: string[];
}

function shouldIgnoreEntry(normalizedPath: string): boolean {
  if (!normalizedPath || normalizedPath.endsWith('/')) return true;
  const parts = normalizedPath.split('/');
  if (parts[0] === '__MACOSX') return true;
  const base = parts[parts.length - 1];
  if (base === '.DS_Store' || base === 'Thumbs.db') return true;
  if (base === 'index.json' || base === 'README.txt' || base === 'EXPORT-INFO.md') return true;
  return false;
}

function mimeForExt(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.heic')) return 'image/heic';
  if (lower.endsWith('.heif')) return 'image/heif';
  return 'application/octet-stream';
}

export function bytesToImageFile(name: string, bytes: Uint8Array): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type: mimeForExt(name) });
}

/**
 * Resolve a relative image reference from a markdown file's sourcePath against the zip's image map.
 */
export function resolveZipImage(
  sourcePath: string,
  refSrc: string,
  imagesByPath: Map<string, { name: string; bytes: Uint8Array }>,
): { name: string; bytes: Uint8Array } | null {
  let decoded = refSrc;
  try {
    decoded = decodeURIComponent(refSrc);
  } catch {
    decoded = refSrc;
  }
  const cleanRef = decoded.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cleanRef.startsWith('/') || /^[a-z]+:/i.test(cleanRef)) return null;

  const baseDir = sourcePath.includes('/') ? sourcePath.slice(0, sourcePath.lastIndexOf('/')) : '';
  const combined = baseDir ? `${baseDir}/${cleanRef}` : cleanRef;
  const stack: string[] = [];
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  const resolved = stack.join('/');
  return imagesByPath.get(resolved) ?? imagesByPath.get(cleanRef) ?? null;
}

export function parseZipImport(zipBytes: Uint8Array): ZipImportPlan {
  const warnings: string[] = [];
  const filter = createZipEntryFilter();
  const unzipped = unzipSync(zipBytes, { filter });

  // Double-check actual decompressed byte sum after inflation.
  let actualTotal = 0;
  for (const data of Object.values(unzipped)) {
    actualTotal += data.byteLength;
    if (actualTotal > MAX_ZIP_EXPANDED_BYTES) {
      throw new Error('Archive exceeds maximum expanded size (200 MB).');
    }
  }

  const imagesByPath = new Map<string, { name: string; bytes: Uint8Array }>();
  const docFiles: Array<{ path: string; markdown: string }> = [];
  const decoder = new TextDecoder('utf-8', { fatal: false });

  for (const [rawName, bytes] of Object.entries(unzipped)) {
    if (isUnsafeZipPath(rawName)) {
      warnings.push(`Skipped unsafe path: ${rawName}`);
      continue;
    }
    if (shouldIgnoreEntry(rawName)) continue;

    if (HTML_EXT_RE.test(rawName)) {
      warnings.push(`Skipped ${rawName}: HTML files are not supported.`);
      continue;
    }

    if (DOC_EXT_RE.test(rawName)) {
      docFiles.push({ path: rawName, markdown: decoder.decode(bytes) });
    } else if (IMAGE_EXT_RE.test(rawName)) {
      if (imagesByPath.size >= MAX_IMPORT_IMAGES) {
        throw new Error(`Archive exceeds maximum image limit (${MAX_IMPORT_IMAGES}).`);
      }
      const base = rawName.split('/').pop() || 'image.png';
      imagesByPath.set(rawName, { name: base, bytes });
    }
  }

  // Sort doc files so shallower paths come first, then alphabetically.
  docFiles.sort((a, b) => {
    const da = a.path.split('/').length;
    const db = b.path.split('/').length;
    return da !== db ? da - db : a.path.localeCompare(b.path);
  });

  const pages: ImportPagePlan[] = [];
  const dirKeyMap = new Map<string, string>(); // folder path -> page key

  function ensureFolderChain(segments: string[]): string | null {
    if (segments.length === 0) return null;
    let parentKey: string | null = null;
    for (let i = 0; i < segments.length; i++) {
      const dirPath = segments.slice(0, i + 1).join('/');
      let existing = dirKeyMap.get(dirPath);
      if (!existing) {
        const title = stripNotionIdSuffix(segments[i]) || 'Untitled';
        existing = `dir:${dirPath}`;
        dirKeyMap.set(dirPath, existing);
        pages.push({
          key: existing,
          parentKey,
          title,
          sourcePath: dirPath,
          markdown: '',
          depth: i,
        });
      }
      parentKey = existing;
    }
    return parentKey;
  }

  for (const doc of docFiles) {
    const parts = doc.path.split('/');
    const filename = parts[parts.length - 1];
    const dirParts = parts.slice(0, -1);
    const stem = filename.replace(DOC_EXT_RE, '');
    const title = stripNotionIdSuffix(stem) || 'Untitled';
    const asDirPath = [...dirParts, stem].join('/');

    // If a folder note already created a virtual dir entry for `asDirPath`, populate it.
    const existingDirKey = dirKeyMap.get(asDirPath);
    if (existingDirKey) {
      const existing = pages.find((p) => p.key === existingDirKey);
      if (existing) {
        existing.markdown = doc.markdown;
        existing.sourcePath = doc.path;
        existing.title = title;
      }
      continue;
    }

    const parentKey = ensureFolderChain(dirParts);
    const key = `file:${doc.path}`;
    // Register this file's folder-note path so any children under `asDirPath/` nest beneath it.
    dirKeyMap.set(asDirPath, key);
    pages.push({
      key,
      parentKey,
      title,
      sourcePath: doc.path,
      markdown: doc.markdown,
      depth: dirParts.length,
    });
  }

  if (pages.length > MAX_IMPORT_PAGES) {
    throw new Error(`Archive exceeds maximum page limit (${MAX_IMPORT_PAGES}).`);
  }

  return { pages, imagesByPath, warnings };
}
