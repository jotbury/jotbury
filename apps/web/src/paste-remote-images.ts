import { isFetchableImageUrl, MAX_PASTE_REMOTE_IMAGES } from '@jotbury/shared';
import { api } from './api.ts';
import { blocksInPastedHtml } from './pasted-html.ts';

export function stripImagesFromHtml(html: string): string {
  const doc = new DOMParser().parseFromString(blocksInPastedHtml(html), 'text/html');
  for (const img of Array.from(doc.querySelectorAll('img'))) {
    img.remove();
  }
  return doc.body.innerHTML;
}

export async function importRemoteImages(html: string, pageId: string): Promise<string | null> {
  const doc = new DOMParser().parseFromString(blocksInPastedHtml(html), 'text/html');
  const fetchable: HTMLImageElement[] = [];

  for (const img of Array.from(doc.querySelectorAll('img'))) {
    const src = img.getAttribute('src');
    if (!isFetchableImageUrl(src) || fetchable.length >= MAX_PASTE_REMOTE_IMAGES) {
      img.remove();
    } else {
      fetchable.push(img);
    }
  }

  if (fetchable.length === 0) {
    return null;
  }

  await Promise.all(
    fetchable.map(async (img) => {
      const src = img.getAttribute('src')!;
      try {
        const { id } = await api.uploadImageFromUrl(pageId, src);
        const replacement = doc.createElement('img');
        replacement.setAttribute('data-image-id', id);
        const alt = img.getAttribute('alt');
        if (alt) {
          replacement.setAttribute('alt', alt);
        }
        img.replaceWith(replacement);
      } catch {
        img.remove();
      }
    }),
  );

  return doc.body.innerHTML;
}
