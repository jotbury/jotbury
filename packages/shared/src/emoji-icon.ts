export const EMOJI_FALLBACK = '📝';

interface EmojiRule {
  keywords: Set<string>;
  emoji: string;
}

function rule(words: string, emoji: string): EmojiRule {
  return { keywords: new Set(words.split(' ')), emoji };
}

// Order matters: first matching rule wins (e.g., 'travel' before 'plan', 'code'/'bug' before 'fix').
const RULES: readonly EmojiRule[] = [
  rule('travel trip flight flights airport vacation holiday', '✈️'),
  rule('hotel stay booking', '🏨'),
  rule('beach sea ocean surf', '🏖️'),
  rule('hike hiking trail camp camping outdoor mountain', '🥾'),
  rule('food recipe meal dinner lunch breakfast cook cooking menu', '🍳'),
  rule('coffee cafe', '☕'),
  rule('garden plant plants', '🌱'),
  rule('health fitness workout gym yoga wellness', '💪'),
  rule('doctor medical', '🩺'),
  rule('budget money finance invoice expense expenses tax taxes salary revenue sales', '💰'),
  rule('plan roadmap strategy goal goals okr', '🎯'),
  rule('meeting agenda standup sync retro', '🗓️'),
  rule('team hiring interview people', '👥'),
  rule('project sprint task tasks todo checklist backlog', '✅'),
  rule('code dev developer api software bug bugs engineering deploy', '💻'),
  rule('data analytics metrics report reports dashboard', '📊'),
  rule('design ui ux brand logo', '🎨'),
  rule('study learn course courses exam school class lecture', '📚'),
  rule('research notes note idea ideas brainstorm', '💡'),
  rule('book books reading', '📖'),
  rule('write writing blog draft article', '✍️'),
  rule('music song songs playlist podcast audio', '🎵'),
  rule('video film movie movies', '🎬'),
  rule('photo photos', '📷'),
  rule('game games gaming', '🎮'),
  rule('home house apartment rent', '🏠'),
  rule('shopping shop wishlist grocery groceries', '🛒'),
  rule('birthday party wedding event events', '🎉'),
  rule('legal contract contracts policy', '📄'),
  rule('email mail inbox', '📧'),
  rule('call phone', '📞'),
  rule('security password passwords', '🔒'),
  rule('bug fix fixes', '🛠️'),
  rule('launch release', '🚀'),
  rule('weekly daily journal diary', '📓'),
];

/**
 * Pick a deterministic emoji icon for a page title using ordered keyword rules.
 */
export function emojiForTitle(title: string): string {
  const words = title.toLowerCase().match(/[a-z0-9]+/g);
  if (!words) return EMOJI_FALLBACK;
  for (const { keywords, emoji } of RULES) {
    for (const word of words) {
      if (keywords.has(word) || (word.endsWith('s') && word.length > 1 && keywords.has(word.slice(0, -1)))) {
        return emoji;
      }
    }
  }
  return EMOJI_FALLBACK;
}
