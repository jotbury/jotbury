import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveEmbedUrl } from './embeds.ts';

test('youtube URLs resolve to youtube-nocookie embed', () => {
  const a = resolveEmbedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.deepEqual(a?.provider, 'youtube');
  assert.equal(a?.id, 'dQw4w9WgXcQ');
  assert.equal(a?.embedUrl, 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
  assert.equal(a?.isVideo, true);

  const b = resolveEmbedUrl('https://youtu.be/dQw4w9WgXcQ?t=10');
  assert.equal(b?.embedUrl, 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');

  const c = resolveEmbedUrl('https://youtube.com/shorts/abcDEF12345');
  assert.equal(c?.embedUrl, 'https://www.youtube-nocookie.com/embed/abcDEF12345');
});

test('vimeo URLs resolve to player.vimeo.com', () => {
  const r = resolveEmbedUrl('https://vimeo.com/123456789');
  assert.equal(r?.provider, 'vimeo');
  assert.equal(r?.embedUrl, 'https://player.vimeo.com/video/123456789');
  assert.equal(r?.isVideo, true);
});

test('google maps accepts only embed-form URLs', () => {
  const ok = resolveEmbedUrl('https://www.google.com/maps/embed?pb=!1m18!1m12');
  assert.equal(ok?.provider, 'google_maps');
  assert.equal(ok?.embedUrl, 'https://www.google.com/maps/embed?pb=!1m18!1m12');
  assert.equal(ok?.isVideo, false);

  assert.equal(resolveEmbedUrl('https://www.google.com/maps/place/Toronto'), null);
  assert.equal(resolveEmbedUrl('https://maps.app.goo.gl/xyz'), null);
});

test('figma URLs resolve to figma embed', () => {
  const r = resolveEmbedUrl('https://www.figma.com/design/abc123XYZ/My-Design');
  assert.equal(r?.provider, 'figma');
  assert.equal(
    r?.embedUrl,
    'https://www.figma.com/embed?embed_host=jotbury&url=https%3A%2F%2Fwww.figma.com%2Fdesign%2Fabc123XYZ%2FMy-Design',
  );
  assert.equal(r?.isVideo, false);
});

test('loom and spotify URLs resolve safely', () => {
  const l = resolveEmbedUrl('https://www.loom.com/share/abcdef1234567890');
  assert.equal(l?.provider, 'loom');
  assert.equal(l?.embedUrl, 'https://www.loom.com/embed/abcdef1234567890');
  assert.equal(l?.isVideo, true);

  const s = resolveEmbedUrl('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(s?.provider, 'spotify');
  assert.equal(s?.embedUrl, 'https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(s?.isVideo, false);
});

test('disallowed providers, codepen, javascript:, data:, and traversal are rejected', () => {
  assert.equal(resolveEmbedUrl('https://codepen.io/user/pen/abcdef'), null);
  assert.equal(resolveEmbedUrl('https://evil.example.com/embed'), null);
  assert.equal(resolveEmbedUrl('javascript:alert(1)'), null);
  assert.equal(resolveEmbedUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(resolveEmbedUrl('https://www.youtube.com/watch?v=../../evil'), null);
  assert.equal(resolveEmbedUrl('https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(resolveEmbedUrl('https://www.figma.com/embed?url=https://evil.com/x'), null);
});
