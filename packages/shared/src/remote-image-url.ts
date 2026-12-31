export const MAX_PASTE_REMOTE_IMAGES = 10;

const MAX_REMOTE_IMAGE_URL_LENGTH = 2048;

export function isFetchableImageUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > MAX_REMOTE_IMAGE_URL_LENGTH) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    parsed.hostname !== '' &&
    parsed.protocol === 'https:' &&
    parsed.username === '' &&
    parsed.password === ''
  );
}
