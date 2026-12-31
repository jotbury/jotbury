import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALLOUT_ICONS, DEFAULT_CALLOUT_ICON, calloutIcon } from './callout-icon.ts';

test('a callout keeps any one emoji, not only the ones its picker offers', () => {
  // Plain, with a variation selector, with a skin tone, joined ones, a flag, the flag of a region, a keycap.
  for (const icon of [...CALLOUT_ICONS, '🧾', '✉️', '✋', '👋🏽', '👩‍💻', '👨‍👩‍👧‍👦', '🇨🇦', '🏴󠁧󠁢󠁥󠁮󠁧󠁿', '1️⃣']) assert.equal(calloutIcon(icon), icon);
});

test('anything that is not one emoji becomes the usual icon', () => {
  const bad = ['', ' ', 'a', '1', '🧾🧾', '🧾 ', ' 🧾', '🧾a', '<b>', '🇨', '\u200d', '\ufe0f', `👩${'‍👩'.repeat(20)}`, null, undefined, 5, ['🧾'], { icon: '🧾' }];
  for (const icon of bad) assert.equal(calloutIcon(icon), DEFAULT_CALLOUT_ICON);
});
