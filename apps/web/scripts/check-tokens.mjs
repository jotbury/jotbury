import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

const CSS_NAMED_COLORS = new Set([
  'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure', 'beige', 'bisque', 'black',
  'blanchedalmond', 'blue', 'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse',
  'chocolate', 'coral', 'cornflowerblue', 'cornsilk', 'crimson', 'cyan', 'darkblue',
  'darkcyan', 'darkgoldenrod', 'darkgray', 'darkgreen', 'darkgrey', 'darkkhaki',
  'darkmagenta', 'darkolivegreen', 'darkorange', 'darkorchid', 'darkred', 'darksalmon',
  'darkseagreen', 'darkslateblue', 'darkslategray', 'darkslategrey', 'darkturquoise',
  'darkviolet', 'deeppink', 'deepskyblue', 'dimgray', 'dimgrey', 'dodgerblue',
  'firebrick', 'floralwhite', 'forestgreen', 'fuchsia', 'gainsboro', 'ghostwhite',
  'gold', 'goldenrod', 'gray', 'green', 'greenyellow', 'grey', 'honeydew', 'hotpink',
  'indianred', 'indigo', 'ivory', 'khaki', 'lavender', 'lavenderblush', 'lawngreen',
  'lemonchiffon', 'lightblue', 'lightcoral', 'lightcyan', 'lightgoldenrodyellow',
  'lightgray', 'lightgreen', 'lightgrey', 'lightpink', 'lightsalmon', 'lightseagreen',
  'lightskyblue', 'lightslategray', 'lightslategrey', 'lightsteelblue', 'lightyellow',
  'lime', 'limegreen', 'linen', 'magenta', 'maroon', 'mediumaquamarine', 'mediumblue',
  'mediumorchid', 'mediumpurple', 'mediumseagreen', 'mediumslateblue', 'mediumspringgreen',
  'mediumturquoise', 'mediumvioletred', 'midnightblue', 'mintcream', 'mistyrose',
  'moccasin', 'navajowhite', 'navy', 'oldlace', 'olive', 'olivedrab', 'orange',
  'orangered', 'orchid', 'palegoldenrod', 'palegreen', 'paleturquoise', 'palevioletred',
  'papayawhip', 'peachpuff', 'peru', 'pink', 'plum', 'powderblue', 'purple',
  'rebeccapurple', 'red', 'rosybrown', 'royalblue', 'saddlebrown', 'salmon',
  'sandybrown', 'seagreen', 'seashell', 'sienna', 'silver', 'skyblue', 'slateblue',
  'slategray', 'slategrey', 'snow', 'springgreen', 'steelblue', 'tan', 'teal',
  'thistle', 'tomato', 'turquoise', 'violet', 'wheat', 'white', 'whitesmoke',
  'yellow', 'yellowgreen',
]);

const SKIP_NAMED_COLOR_PROPS = new Set([
  'font-family',
  'content',
  'animation',
  'animation-name',
  'grid-area',
  'grid-template-areas',
  'list-style-type',
  'counter-reset',
  'counter-increment',
]);

function collectCssFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectCssFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.css')) {
      results.push(full);
    }
  }
  return results.sort();
}

function stripCommentsPreserveLines(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function isTokenDefinitionSelector(selector) {
  const parts = selector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every(
    (part) =>
      part === ':root' ||
      /^\[data-theme(?:=(?:"[^"]*"|'[^']*'|[^\]]*))?\]$/.test(part),
  );
}

function sanitizeValueForColorScan(value) {
  // Strip quoted strings, url(...), and var(--...) references so variable names
  // like var(--pill-red-bg) or font names do not trigger false positives.
  return value
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/url\([^)]*\)/gi, 'url()')
    .replace(/--[a-zA-Z0-9_-]+/g, '--var');
}

function checkCssFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const css = stripCommentsPreserveLines(raw);
  const violations = [];

  const stack = [];
  let tokenStart = 0;
  let line = 1;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    const prev = i > 0 ? css[i - 1] : '';

    if (ch === '\n') {
      line++;
      continue;
    }

    if (ch === "'" && !inDouble && prev !== '\\') {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && prev !== '\\') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === '{') {
      const header = css.slice(tokenStart, i).trim();
      const isAtRule = header.startsWith('@');
      const isTokenBlock = !isAtRule && isTokenDefinitionSelector(header);
      stack.push({ isTokenBlock });
      tokenStart = i + 1;
    } else if (ch === '}') {
      const decl = css.slice(tokenStart, i).trim();
      if (decl && !stack[stack.length - 1]?.isTokenBlock) {
        checkDeclaration(decl, line, filePath, violations);
      }
      stack.pop();
      tokenStart = i + 1;
    } else if (ch === ';') {
      const decl = css.slice(tokenStart, i).trim();
      if (decl && !stack[stack.length - 1]?.isTokenBlock) {
        checkDeclaration(decl, line, filePath, violations);
      }
      tokenStart = i + 1;
    }
  }

  return violations;
}

function checkDeclaration(decl, line, filePath, violations) {
  if (decl.startsWith('@')) return;
  const colonIdx = decl.indexOf(':');
  if (colonIdx === -1) return;

  const prop = decl.slice(0, colonIdx).trim().toLowerCase();
  if (prop.startsWith('--')) return;

  const rawValue = decl.slice(colonIdx + 1).trim();
  const value = sanitizeValueForColorScan(rawValue);

  const hexMatch = value.match(/#[0-9a-fA-F]{3,8}\b/);
  if (hexMatch) {
    violations.push({
      filePath,
      line,
      reason: `Hard-coded hex color ${hexMatch[0]}`,
      snippet: decl,
    });
    return;
  }

  const funcMatch = value.match(/\b(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb)\s*\(/i);
  if (funcMatch) {
    violations.push({
      filePath,
      line,
      reason: `Hard-coded color function ${funcMatch[0].trim()}`,
      snippet: decl,
    });
    return;
  }

  if (!SKIP_NAMED_COLOR_PROPS.has(prop)) {
    const words = value.match(/\b[a-zA-Z]+\b/g) ?? [];
    for (const word of words) {
      const lower = word.toLowerCase();
      if (lower === 'transparent' || lower === 'currentcolor' || lower === 'inherit') {
        continue;
      }
      if (CSS_NAMED_COLORS.has(lower)) {
        violations.push({
          filePath,
          line,
          reason: `Hard-coded named color "${word}"`,
          snippet: decl,
        });
        return;
      }
    }
  }
}

const cssFiles = collectCssFiles(SRC_DIR);
const allViolations = [];
for (const file of cssFiles) {
  allViolations.push(...checkCssFile(file));
}

if (allViolations.length > 0) {
  console.error(`check-tokens: found ${allViolations.length} hard-coded color(s) outside :root/[data-theme] blocks:`);
  for (const v of allViolations) {
    const rel = path.relative(path.resolve(__dirname, '..'), v.filePath);
    console.error(`  ${rel}:${v.line}: ${v.reason} -> ${v.snippet}`);
  }
  process.exit(1);
}

console.log(`check-tokens: ${cssFiles.length} CSS file(s) clean.`);
