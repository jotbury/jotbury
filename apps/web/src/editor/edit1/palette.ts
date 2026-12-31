import { COLOR_NAMES, colorLabel, type ColorName } from '@jotbury/shared';

// Swatches for the colour pickers. The value stored in the document is the NAME; the look comes from the
// CSS classes in colors.css. Link and colour rules live in packages/shared/src/editor-format.ts.
export interface PaletteSwatch {
  name: ColorName;
  label: string;
}

export const COLOR_SWATCHES: readonly PaletteSwatch[] = COLOR_NAMES.map((name) => ({
  name,
  label: colorLabel(name),
}));

export { isSafeLinkHref, normalizeLinkInput } from '@jotbury/shared';
