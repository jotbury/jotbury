/** The icons that the picker of a callout offers. */
export const CALLOUT_ICONS: readonly string[] = [
  '💡', '📌', '📝', '⚠️', '❗', '❓', '✅', '❌', '🔥', '⭐',
  '🚀', '💬', '📚', '🔍', '🔒', '🎯', '⚡', '🧠', '🎉', '🛠️',
];

export const DEFAULT_CALLOUT_ICON = '💡';

/** One emoji and nothing else: a flag, a keycap, or a picture with what may follow it (skin tone, joined pictures, a region). */
const ONE_EMOJI =
  /^(?:\p{RI}\p{RI}|[0-9#*]\ufe0f?\u20e3|\p{ExtPict}(?:\ufe0f|\p{EMod}|\u200d\p{ExtPict}|[\u{e0020}-\u{e007f}])*)$/u;
const MAX_LENGTH = 32;

/**
 * The icon a callout is stored and shown with. Pages that come from Notion bring callouts with any emoji (110 of 134 in the
 * trial import had one that the picker does not offer), so each one is kept; whatever is not one emoji becomes the default.
 */
export const calloutIcon = (raw: unknown): string =>
  typeof raw === 'string' && raw.length <= MAX_LENGTH && ONE_EMOJI.test(raw) ? raw : DEFAULT_CALLOUT_ICON;
