// Why something failed in an import from Notion: said in words that anybody may read, with nothing of the content in them.
// Needs no database. Made-up data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatFailures, reasonOf, wordsIn } from '../src/migrate/reason.ts';
import { ensurePagesLocked } from '../src/page-locks.ts';

const PAGE = '2c08ee1d-a324-4c83-a6a2-63865375a2d5';

test('the reason is the kind of error, the first line of what it says, and where in the program it happened', async () => {
  const tx = { $queryRaw: async () => [{ locked: null }] } as never;
  const err = await ensurePagesLocked(tx, 'w', ['p']).catch((e: unknown) => e);
  assert.match(reasonOf(err), /^PageLockConflictError: another save is changing a linked page; reload and try again \(page-locks\.ts:\d+\)$/);
  assert.equal(reasonOf(new TypeError('one\ntwo')), 'TypeError: one');
  assert.equal(reasonOf(new Error('')), 'Error');
  const elsewhere = Object.assign(new Error('a'), { stack: `Error: a\n    at f (${process.cwd()}/../../packages/shared/src/a.ts:3:1)`.replace('/apps/api/../..', '') });
  assert.equal(reasonOf(elsewhere), 'Error: a (shared/a.ts:3)');
  assert.deepEqual([reasonOf({ code: 'content-dropped' }), reasonOf(null), reasonOf(Object.assign(new Error('a'), { stack: undefined }))], ['', '', 'Error: a']);
});

test('nothing of the content is in the reason: no title, name, value, address, number or key', () => {
  const said = (message: string, ...content: unknown[]) => reasonOf(new Error(message), ...content).replace(/^Error: /, '');
  // In quotation marks of any kind, also with others inside them, or cut off.
  assert.equal(said('Unmapped select option "Anna "the" Example" on property "Mood"'), 'Unmapped select option […]');
  assert.equal(said(`Unexpected token 'A', "Anna Exa"... is not valid JSON`), 'Unexpected token […]... is not valid JSON');
  assert.equal(said("ENOENT: no such file or directory, open '/x/Anna Example.pdf'"), 'ENOENT: no such file or directory, open […]');
  for (const open of ['"Anna', '“Anna', '`Anna', "'Anna", '«Anna']) assert.equal(said(`cannot read ${open} Example and`), 'cannot read […]');
  // Without them: what stands on the page, in its cells and over its columns.
  const row = { page: { id: PAGE, object: 'page', properties: { 'Mood of Anna': { type: 'number', number: 4711 }, Note: { rich_text: [{ plain_text: 'She said (no).' }] } } } };
  assert.equal(said('Mood of Anna: must be a number, not 4711', row), '[…]: must be a number, not […]');
  assert.equal(said('She said (no). is too long on this page', row, undefined), '[…] is too long on this page');
  assert.equal(said('Notes are not Note', row), 'Notes are not […]');
  assert.equal(said('no place for a-b/c [d] (e) {f} ^g$ *h+ i|j \\k. here', { title: 'a-b/c [d] (e) {f} ^g$ *h+ i|j \\k.' }), 'no place for […] here');
  assert.deepEqual([...wordsIn([row, null])].sort(), ['4711', 'Mood of Anna', 'Note', 'She said (no).']);
  // Addresses, numbers of telephones and keys, wherever they come from.
  assert.equal(said('no answer from https://example.com/a?key=1 for anna@example.com or +1 (416) 555-0100'), 'no answer from […] for […] or […]');
  assert.equal(said(`token ${'a1B2'.repeat(9)} refused`), 'token […] refused');
  assert.ok(reasonOf(new Error('ab '.repeat(3_000))).length < 250);
  // Ids and the types of columns say nothing about anybody.
  assert.equal(said(`cannot change property type from "text" to "person" on '${PAGE}', don't`), `cannot change property type from text to person on ${PAGE}, don't`);
});

test('a name or a title may hold any character: it is taken out whole, and what cannot be read gives no reason, but no error either', () => {
  const said = (message: string, ...content: unknown[]) => reasonOf(new Error(message), ...content).replace(/^Error: /, '');
  const odd = ['-', '/', '.', '(', '[', '{', '\\', '|', "'", '"', '\n', ')', ']', '}', '^', '$', '*', '+', '?', '\u2028', '\ud83d'];
  for (const c of [...odd, odd.join('Example')]) {
    const name = `Anna${c}Example`;
    for (const content of [{ title: name }, [name], { page: { properties: { [name]: { type: 'number' } } } }]) {
      assert.equal(said(`${name}: must be a number\nand more`, content), '[…]: must be a number', JSON.stringify(c));
      assert.equal(said(`there is no place for ${name}`, content), 'there is no place for […]', JSON.stringify(c));
    }
  }
  for (const end of ['\n', '\r', '\u2028']) assert.equal(said(`cannot read "Anna${end}Example" here`), 'cannot read […]');
  // Longer than what is printed, and with a line break where the first line would end.
  assert.equal(said(`${'Anna\n'.repeat(3_000)}Example: is too long`, [`${'Anna\n'.repeat(3_000)}Example`]), '[…]: is too long');
  const broken = (key: string) => Object.defineProperty(new Error('a'), key, { get: () => { throw new Error('no'); } });
  const round: { self?: unknown } = {};
  round.self = round;
  assert.deepEqual([reasonOf(broken('message')), reasonOf(broken('stack')), reasonOf(new Error('a'), round)], ['', '', '']);
});

test('of an error of the database it is what the database says, not the call with its values', () => {
  const known = (message: string, meta?: object) => reasonOf(Object.assign(new Error(message), { name: 'PrismaClientKnownRequestError', code: 'P2010', meta }));
  const call = '\nInvalid `prisma.page.create()` invocation in\n/srv/x.ts:1:1\n\n  data: { title: Anna Example }\n';
  assert.equal(known(`${call}The transaction was closed after 5000 ms`), 'PrismaClientKnownRequestError: The transaction was closed after 5000 ms');
  assert.equal(known(`${call}Raw query failed.`, { code: '55P03', message: 'ERROR: lock timeout of "Anna"\nDETAIL: Anna' }), 'PrismaClientKnownRequestError: 55P03 ERROR: lock timeout of […]');
  assert.equal(known(''), 'PrismaClientKnownRequestError');
  const refused = Object.assign(new Error(`${call}Argument title: Anna Example`), { name: 'PrismaClientValidationError' });
  assert.equal(reasonOf(refused), 'PrismaClientValidationError: Invalid […] invocation in');
});

test('failures are printed by reason, the most frequent first, with how many and the first ids', () => {
  const late = (id: string, ms: number) => ({ id, kind: 'row', code: 'P2028', reason: `closed after ${ms} ms on ${PAGE}` });
  assert.deepEqual(formatFailures([]), []);
  assert.deepEqual(formatFailures([{ id: 'x', code: 'HTTP_500' }, ...[1, 2, 3, 4, 5, 6, 7].map((n) => late(`r${n}`, 5000 + n)), late('r7', 1)]), [
    `failed 8 x row P2028, closed after 5001 ms on ${PAGE}: r1 r2 r3 r4 r5 and 2 more`,
    'failed 1 x HTTP_500: x',
  ]);
  const many = formatFailures(Array.from({ length: 22 }, (_, i) => ({ id: 'x', code: `c${'x'.repeat(i)}` })));
  assert.deepEqual([many.length, many[20]], [21, 'and 2 more reasons']);
});
