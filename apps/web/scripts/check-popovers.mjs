// Guard for the popover layer (Wave 0): every floating panel in the database screens must render through
// <Popover> (src/databases/popover.tsx), which places it with placePopover() so it can never leave the window.
// A raw element with the db-popover class would be positioned by CSS inside a scrolling container and get clipped.
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'databases');
const ALLOWED = new Set(['popover.tsx', 'CalendarView.tsx']); // CalendarView's overflow modal is centred, not anchored
const RAW = /<(?:div|form|section|ul)\b[^>]*className=(?:"|\{`)db-popover[\s"`}]/;
const failures = [];

for (const name of readdirSync(root)) {
  if (!name.endsWith('.tsx') || ALLOWED.has(name)) continue;
  const text = readFileSync(join(root, name), 'utf8');
  // Match across lines: collapse whitespace inside tags first.
  for (const tag of text.match(/<(?:div|form|section|ul)\b[^>]*>/gs) ?? []) {
    if (RAW.test(tag.replace(/\s+/g, ' '))) failures.push(`${name}: raw db-popover element, use <Popover>: ${tag.replace(/\s+/g, ' ').slice(0, 90)}`);
  }
}

const css = readFileSync(join(root, 'databases.css'), 'utf8');
const block = /\n\.db-popover \{([^}]*)\}/.exec(css)?.[1] ?? '';
if (!/position:\s*fixed/.test(block)) failures.push('databases.css: .db-popover must be position: fixed (placed by the popover layer)');
if (/position:\s*absolute/.test(block) || /\btop:\s*calc/.test(block)) failures.push('databases.css: .db-popover must not position itself with absolute/top');

if (failures.length) {
  console.error('check-popovers FAILED:\n' + failures.map((f) => '  ' + f).join('\n'));
  process.exit(1);
}
console.log('check-popovers: all database popovers use the popover layer.');
