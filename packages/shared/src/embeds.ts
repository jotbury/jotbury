// Pure embed URL allowlist & canonicaliser shared by the API sanitiser and web editor.
// Only these six providers are permitted; arbitrary iframes and CodePen are rejected.

export type EmbedProvider =
  | 'youtube'
  | 'vimeo'
  | 'google_maps'
  | 'figma'
  | 'loom'
  | 'spotify';

export interface ResolvedEmbed {
  provider: EmbedProvider;
  id: string;
  embedUrl: string;
  originalUrl: string;
  isVideo: boolean;
}

export const EMBED_FRAME_SRC_HOSTS = [
  'https://www.youtube-nocookie.com',
  'https://player.vimeo.com',
  'https://www.google.com',
  'https://www.figma.com',
  'https://www.loom.com',
  'https://open.spotify.com',
] as const;

export const MAX_EMBED_URL_LENGTH = 2048;

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const VIMEO_ID_RE = /^\d{1,15}$/;
const LOOM_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{10,40}$/;
const SPOTIFY_TYPES = new Set(['track', 'album', 'playlist', 'episode', 'show', 'artist']);

function parseSafeHttpUrl(raw: string): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EMBED_URL_LENGTH) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  return u;
}

function resolveYoutube(u: URL): ResolvedEmbed | null {
  const host = u.hostname.toLowerCase();
  let id: string | null = null;
  const parts = u.pathname.split('/').filter(Boolean);

  if (host === 'youtu.be') {
    id = parts[0] ?? null;
  } else if (
    host === 'youtube.com' ||
    host === 'www.youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'www.youtube-nocookie.com' ||
    host === 'youtube-nocookie.com'
  ) {
    if (u.pathname === '/watch') {
      id = u.searchParams.get('v');
    } else if (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') {
      id = parts[1] ?? null;
    }
  } else {
    return null;
  }

  if (!id || !YOUTUBE_ID_RE.test(id)) return null;
  return {
    provider: 'youtube',
    id,
    embedUrl: `https://www.youtube-nocookie.com/embed/${id}`,
    originalUrl: u.toString(),
    isVideo: true,
  };
}

function resolveVimeo(u: URL): ResolvedEmbed | null {
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);
  let id: string | null = null;

  if (host === 'vimeo.com' || host === 'www.vimeo.com') {
    id = parts[0] ?? null;
  } else if (host === 'player.vimeo.com') {
    if (parts[0] === 'video') id = parts[1] ?? null;
  } else {
    return null;
  }

  if (!id || !VIMEO_ID_RE.test(id)) return null;
  return {
    provider: 'vimeo',
    id,
    embedUrl: `https://player.vimeo.com/video/${id}`,
    originalUrl: u.toString(),
    isVideo: true,
  };
}

function resolveGoogleMaps(u: URL): ResolvedEmbed | null {
  const host = u.hostname.toLowerCase();
  if (host !== 'www.google.com' && host !== 'google.com' && host !== 'maps.google.com') {
    return null;
  }
  // Only URLs already in embed form are accepted (no arbitrary /maps/place or goo.gl links).
  if (!u.pathname.startsWith('/maps/embed')) return null;
  if (u.pathname.includes('..')) return null;
  if (!u.search && u.pathname === '/maps/embed') return null;
  const canonical = `https://www.google.com${u.pathname}${u.search}`;
  if (canonical.length > MAX_EMBED_URL_LENGTH) return null;
  return {
    provider: 'google_maps',
    id: u.pathname + u.search,
    embedUrl: canonical,
    originalUrl: u.toString(),
    isVideo: false,
  };
}

const FIGMA_PREFIXES = ['/file/', '/design/', '/proto/', '/board/', '/slides/'];

function resolveFigma(u: URL): ResolvedEmbed | null {
  const host = u.hostname.toLowerCase();
  if (host !== 'www.figma.com' && host !== 'figma.com') return null;

  let targetUrl: URL = u;
  if (u.pathname === '/embed') {
    const inner = u.searchParams.get('url');
    if (!inner) return null;
    const parsedInner = parseSafeHttpUrl(inner);
    if (!parsedInner) return null;
    const innerHost = parsedInner.hostname.toLowerCase();
    if (innerHost !== 'www.figma.com' && innerHost !== 'figma.com') return null;
    targetUrl = parsedInner;
  }

  if (!FIGMA_PREFIXES.some((p) => targetUrl.pathname.startsWith(p))) return null;
  const parts = targetUrl.pathname.split('/').filter(Boolean);
  const fileKey = parts[1];
  if (!fileKey || !/^[A-Za-z0-9_-]{6,64}$/.test(fileKey)) return null;

  const canonicalTarget = `https://www.figma.com${targetUrl.pathname}${targetUrl.search}`;
  const embedUrl = `https://www.figma.com/embed?embed_host=jotbury&url=${encodeURIComponent(canonicalTarget)}`;
  if (embedUrl.length > MAX_EMBED_URL_LENGTH) return null;

  return {
    provider: 'figma',
    id: fileKey,
    embedUrl,
    originalUrl: u.toString(),
    isVideo: false,
  };
}

function resolveLoom(u: URL): ResolvedEmbed | null {
  const host = u.hostname.toLowerCase();
  if (host !== 'www.loom.com' && host !== 'loom.com') return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'share' && parts[0] !== 'embed') return null;
  const id = parts[1] ?? null;
  if (!id || !LOOM_ID_RE.test(id)) return null;
  return {
    provider: 'loom',
    id,
    embedUrl: `https://www.loom.com/embed/${id}`,
    originalUrl: u.toString(),
    isVideo: true,
  };
}

function resolveSpotify(u: URL): ResolvedEmbed | null {
  const host = u.hostname.toLowerCase();
  if (host !== 'open.spotify.com') return null;
  const parts = u.pathname.split('/').filter(Boolean);
  const idx = parts[0] === 'embed' ? 1 : 0;
  const kind = parts[idx];
  const id = parts[idx + 1];
  if (!kind || !id || !SPOTIFY_TYPES.has(kind) || !SPOTIFY_ID_RE.test(id)) return null;
  return {
    provider: 'spotify',
    id: `${kind}/${id}`,
    embedUrl: `https://open.spotify.com/embed/${kind}/${id}`,
    originalUrl: u.toString(),
    isVideo: false,
  };
}

export function resolveEmbedUrl(rawUrl: string): ResolvedEmbed | null {
  const u = parseSafeHttpUrl(rawUrl);
  if (!u) return null;
  return (
    resolveYoutube(u) ??
    resolveVimeo(u) ??
    resolveGoogleMaps(u) ??
    resolveFigma(u) ??
    resolveLoom(u) ??
    resolveSpotify(u)
  );
}
