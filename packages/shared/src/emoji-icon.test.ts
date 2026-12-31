import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMOJI_FALLBACK, emojiForTitle } from './emoji-icon.ts';

test('rule groups match realistic titles in rule order', () => {
  assert.equal(emojiForTitle('Lisbon travel plan'), '✈️');
  assert.equal(emojiForTitle('Boutique hotel stay'), '🏨');
  assert.equal(emojiForTitle('Summer beach surf'), '🏖️');
  assert.equal(emojiForTitle('Weekend mountain hike'), '🥾');
  assert.equal(emojiForTitle('Sunday dinner menu'), '🍳');
  assert.equal(emojiForTitle('Morning coffee spot'), '☕');
  assert.equal(emojiForTitle('Balcony garden herbs'), '🌱');
  assert.equal(emojiForTitle('Morning gym workout'), '💪');
  assert.equal(emojiForTitle('Annual doctor visit'), '🩺');
  assert.equal(emojiForTitle('Q4 household budget'), '💰');
  assert.equal(emojiForTitle('2027 product roadmap'), '🎯');
  assert.equal(emojiForTitle('Team meeting notes'), '🗓️');
  assert.equal(emojiForTitle('Frontend hiring pipeline'), '👥');
  assert.equal(emojiForTitle('Sprint backlog items'), '✅');
  assert.equal(emojiForTitle('API bug triage'), '💻');
  assert.equal(emojiForTitle('Monthly metrics dashboard'), '📊');
  assert.equal(emojiForTitle('Brand design system'), '🎨');
  assert.equal(emojiForTitle('Biology exam prep'), '📚');
  assert.equal(emojiForTitle('Brainstorm new ideas'), '💡');
  assert.equal(emojiForTitle('Summer reading list'), '📖');
  assert.equal(emojiForTitle('First blog draft'), '✍️');
  assert.equal(emojiForTitle('Roadtrip music playlist'), '🎵');
  assert.equal(emojiForTitle('Indie movie watchlist'), '🎬');
  assert.equal(emojiForTitle('Family photo album'), '📷');
  assert.equal(emojiForTitle('Co-op game night'), '🎮');
  assert.equal(emojiForTitle('Apartment lease renewal'), '🏠');
  assert.equal(emojiForTitle('Saturday grocery list'), '🛒');
  assert.equal(emojiForTitle('Surprise birthday party'), '🎉');
  assert.equal(emojiForTitle('Vendor contract review'), '📄');
  assert.equal(emojiForTitle('Inbox zero routine'), '📧');
  assert.equal(emojiForTitle('Client phone screen'), '📞');
  assert.equal(emojiForTitle('Account security audit'), '🔒');
  assert.equal(emojiForTitle('Hotfix for login fixes'), '🛠️');
  assert.equal(emojiForTitle('Product launch announcement'), '🚀');
  assert.equal(emojiForTitle('Daily gratitude journal'), '📓');
});

test('unknown and empty titles fall back to default emoji', () => {
  assert.equal(emojiForTitle('Zzz qqq'), EMOJI_FALLBACK);
  assert.equal(emojiForTitle(''), EMOJI_FALLBACK);
  assert.equal(emojiForTitle('   '), EMOJI_FALLBACK);
});

test('matching is case-insensitive and strips trailing s for plurals', () => {
  assert.equal(emojiForTitle('LISBON TRAVEL PLAN'), '✈️');
  assert.equal(emojiForTitle('Grandma recipes'), '🍳');
});
