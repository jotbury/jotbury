import { canonicalHighlightColor, canonicalTextColor, sanitizeLinkHref } from '@jotbury/shared';
import type { DocStreamSanitizers } from './types.ts';

// Colours are a fixed list of NAMES (packages/shared editor-format.ts): gray, brown, orange, yellow,
// green, blue, purple, pink, red. The web editor renders them through CSS classes; nothing here ever
// lets a CSS value, a style attribute or a class name through. The first edit1 build stored hex
// values; those exact palette hexes are still read and rewritten to the name, any other value drops
// the mark. A highlight and a text colour use separate legacy tables, so one never reads as the other.
//
// Links keep the href exactly as typed when it passes sanitizeLinkHref (http, https, mailto) so the
// editor, this sanitiser and the live-collab validator always agree on the same string.

// Owned by the "edit1" build stream: register its node and mark sanitizers here only.
const sanitizers: DocStreamSanitizers = {
  nodes: {},
  marks: {
    underline: () => ({}),
    highlight: (attrs) => {
      const color = canonicalHighlightColor(attrs.color);
      return color ? { color } : null;
    },
    textStyle: (attrs) => {
      const color = canonicalTextColor(attrs.color);
      return color ? { color } : null;
    },
    link: (attrs) => {
      const href = sanitizeLinkHref(attrs.href);
      if (!href) return null;
      return {
        href,
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
      };
    },
  },
};

export default sanitizers;
