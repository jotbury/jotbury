import { detectImage } from '../images/service.ts';
import { cutText } from '../storable-text.ts';

export type FileKind = 'video' | 'audio' | 'file';

export interface DetectedFile {
  kind: FileKind;
  mime: string;
  ext: string;
}

export const ALLOWED_FILE_EXTS = new Set([
  'mp4',
  'webm',
  'mov',
  'mp3',
  'ogg',
  'wav',
  'm4a',
  'flac',
  'pdf',
  'zip',
  'txt',
  'csv',
  'docx',
  'xlsx',
  'pptx',
]);

const EXECUTABLE_PREFIXES: Buffer[] = [
  Buffer.from([0x4d, 0x5a]), // PE/MZ
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from([0x23, 0x21]), // #! script
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]), // Mach-O 32
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]), // Mach-O 64
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), // Mach-O 64 LE
  Buffer.from([0xce, 0xfa, 0xed, 0xfe]), // Mach-O 32 LE
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // Mach-O universal / Java class
];

const EBML_SIG = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const OGG_SIG = Buffer.from('OggS', 'ascii');
const RIFF_SIG = Buffer.from('RIFF', 'ascii');
const WAVE_SIG = Buffer.from('WAVE', 'ascii');
const FLAC_SIG = Buffer.from('fLaC', 'ascii');
const PDF_SIG = Buffer.from('%PDF-', 'ascii');
const ZIP_SIG = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ZIP_EMPTY_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const ID3_SIG = Buffer.from('ID3', 'ascii');
const FTYP_SIG = Buffer.from('ftyp', 'ascii');

const MP4_VIDEO_BRANDS = new Set([
  'isom',
  'iso2',
  'mp41',
  'mp42',
  'avc1',
  'hev1',
  'hvc1',
  'dash',
  'mmp4',
  'M4V ',
  'MSNV',
]);

const M4A_AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'F4A ', 'F4B ']);

export function sanitizeOriginalName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return 'file';
  // Take only the basename (strip any directory components).
  const base = raw.split(/[/\\]/).pop() ?? '';
  // Strip control chars, null bytes, quotes, and angle brackets.
  const cleaned = cutText(
    base
      .replace(/[\x00-\x1f\x7f"<>|:*?]/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
    200,
  );
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
  return cleaned;
}

function fileExtension(filename: string | null | undefined): string {
  if (!filename) return '';
  const base = filename.split(/[/\\]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

function isPlainTextOrCsv(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  // Reject any null byte or disallowed ASCII control char.
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return false;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  // Reject HTML, SVG, XML, or script payloads disguised as .txt/.csv.
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 64).toLowerCase();
  if (
    head.startsWith('<!doctype') ||
    head.startsWith('<html') ||
    head.startsWith('<svg') ||
    head.startsWith('<script') ||
    head.startsWith('<?xml') ||
    head.startsWith('<head') ||
    head.startsWith('<body')
  ) {
    return false;
  }
  return true;
}

/**
 * Magic-byte file type detection. Plain images, executables, HTML, SVG, and scripts
 * are always rejected (returns null).
 */
export function detectFile(
  bytes: Buffer,
  opts: { filename?: string | null; claimedMime?: string | null; preferredKind?: string | null } = {},
): DetectedFile | null {
  if (bytes.length === 0) return null;

  // Plain images belong on /pages/:pageId/images, never this endpoint.
  if (detectImage(bytes) !== null) return null;

  // Reject executables and scripts by magic bytes.
  for (const prefix of EXECUTABLE_PREFIXES) {
    if (bytes.length >= prefix.length && bytes.subarray(0, prefix.length).equals(prefix)) {
      return null;
    }
  }

  const extHint = fileExtension(opts.filename);
  const claimed = (opts.claimedMime ?? '').toLowerCase();
  const preferAudio =
    opts.preferredKind === 'audio' || claimed.startsWith('audio/') || extHint === 'm4a';

  // ISO BMFF (mp4 / mov / m4a)
  if (bytes.length >= 12 && bytes.subarray(4, 8).equals(FTYP_SIG)) {
    const brand = bytes.subarray(8, 12).toString('ascii');
    if (brand === 'qt  ') {
      return { kind: 'video', mime: 'video/quicktime', ext: 'mov' };
    }
    if (M4A_AUDIO_BRANDS.has(brand) || (preferAudio && MP4_VIDEO_BRANDS.has(brand))) {
      return { kind: 'audio', mime: 'audio/mp4', ext: 'm4a' };
    }
    if (MP4_VIDEO_BRANDS.has(brand)) {
      return { kind: 'video', mime: 'video/mp4', ext: 'mp4' };
    }
  }

  // WebM (video/webm or audio/webm)
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(EBML_SIG)) {
    if (opts.preferredKind === 'audio' || claimed === 'audio/webm') {
      return { kind: 'audio', mime: 'audio/webm', ext: 'webm' };
    }
    return { kind: 'video', mime: 'video/webm', ext: 'webm' };
  }

  // Audio: MP3 (ID3 or MPEG frame sync), OGG, WAV, FLAC
  if (
    (bytes.length >= 3 && bytes.subarray(0, 3).equals(ID3_SIG)) ||
    (bytes.length >= 2 &&
      bytes[0] === 0xff &&
      (bytes[1] & 0xe0) === 0xe0 &&
      (bytes[1] & 0x06) !== 0x00 &&
      (bytes[1] & 0x18) !== 0x08)
  ) {
    return { kind: 'audio', mime: 'audio/mpeg', ext: 'mp3' };
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(OGG_SIG)) {
    return { kind: 'audio', mime: 'audio/ogg', ext: 'ogg' };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).equals(RIFF_SIG) &&
    bytes.subarray(8, 12).equals(WAVE_SIG)
  ) {
    return { kind: 'audio', mime: 'audio/wav', ext: 'wav' };
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(FLAC_SIG)) {
    return { kind: 'audio', mime: 'audio/flac', ext: 'flac' };
  }

  // PDF
  if (bytes.length >= 5 && bytes.subarray(0, 5).equals(PDF_SIG)) {
    return { kind: 'file', mime: 'application/pdf', ext: 'pdf' };
  }

  // ZIP and Office Open XML (docx / xlsx / pptx verified by ZIP signature + extension)
  if (
    bytes.length >= 4 &&
    (bytes.subarray(0, 4).equals(ZIP_SIG) || bytes.subarray(0, 4).equals(ZIP_EMPTY_SIG))
  ) {
    if (extHint === 'docx') {
      return {
        kind: 'file',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ext: 'docx',
      };
    }
    if (extHint === 'xlsx') {
      return {
        kind: 'file',
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ext: 'xlsx',
      };
    }
    if (extHint === 'pptx') {
      return {
        kind: 'file',
        mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        ext: 'pptx',
      };
    }
    return { kind: 'file', mime: 'application/zip', ext: 'zip' };
  }

  // Plain text / CSV (verified by extension/mime + strict UTF-8 + non-HTML/SVG/script check)
  if (
    extHint === 'csv' ||
    extHint === 'txt' ||
    (!extHint && (claimed === 'text/plain' || claimed === 'text/csv'))
  ) {
    if (!isPlainTextOrCsv(bytes)) return null;
    if (extHint === 'csv' || (!extHint && claimed === 'text/csv')) {
      return { kind: 'file', mime: 'text/csv', ext: 'csv' };
    }
    return { kind: 'file', mime: 'text/plain', ext: 'txt' };
  }

  return null;
}
