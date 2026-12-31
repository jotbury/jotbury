import { expect, test } from './fixtures.ts';
import { cursorBehind, expectAccepted, expectSaved, openDocPage, outline, paragraph, paste, savedDoc, type DocNode } from './editor-helpers.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Markdown pasted into a page goes in whole. Only a Markdown file imported as a page of its own gives its first
// "# Heading" to the title.

test('Markdown pasted into an empty page keeps its first heading', async ({ page, request }) => {
  const opened = await openDocPage(page, request);
  const { user, pageId, editor, errors } = opened;
  await editor.click();
  await paste(editor, { plain: '# First heading\n\nSome **bold** text.\n\n## Second heading\n\n- one\n- two\n' });
  await expect(editor.locator('h1')).toHaveText('First heading');
  await expectSaved(
    request,
    user,
    pageId,
    'heading("First heading") paragraph("Some " "bold" " text.") heading("Second heading") bulletList(listItem(paragraph("one")) listItem(paragraph("two")))',
  );
  await expectAccepted(request, opened);
  expect(errors).toEqual([]);
});

test('Markdown pasted into the middle of a page keeps its first heading', async ({ page, request }) => {
  const opened = await openDocPage(page, request, [paragraph('Before'), paragraph('After')]);
  const { user, pageId, editor, errors } = opened;
  await cursorBehind(editor, 'Before');
  await page.keyboard.press('Enter');
  await paste(editor, { plain: '# Only a heading\n\nand a line' });
  await expectSaved(request, user, pageId, 'paragraph("Before") heading("Only a heading") paragraph("and a line") paragraph("After")');
  await expectAccepted(request, opened);
  expect(errors).toEqual([]);
});

// Each of these used to lose text: what stood inside a to-do, or everything that was pasted.
const DEEP = `- [ ] pack
  - [x] socks

    thick ones

    - wool
- shoes
- # Big

![the map](https://pictures.invalid/map.png)

The end
`;
const deepBlocks = (picture: string) =>
  `taskList(taskItem("pack") taskItem("socks" hardBreak "thick ones")) bulletList(listItem(paragraph("wool"))) bulletList(listItem(paragraph("shoes")) listItem(paragraph heading("Big")))${picture} paragraph("The end")`;
const todos = (doc: DocNode | null) => doc?.content?.[0].content?.map(({ attrs }) => [attrs?.checked, attrs?.indent ?? 0]);

for (const live of [true, false]) {
  test(`Markdown with blocks inside to-dos and bullets, and a picture, goes in whole, ${live ? 'edited live' : 'saved over REST'}`, async ({ page, request }) => {
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    const opened = await openDocPage(page, request, [], { live });
    const { user, pageId, editor, errors } = opened;
    await editor.click();
    await expect(editor).toBeFocused();
    await paste(editor, { plain: DEEP });
    await expectSaved(request, user, pageId, deepBlocks(' paragraph("[Image: the map]")'));
    expect(todos(await savedDoc(request, user, pageId))).toEqual([[false, 0], [true, 1]]);
    // The picture is a link to it: nothing is fetched from the other site.
    await expect(editor.getByRole('link', { name: '[Image: the map]' })).toHaveAttribute('href', 'https://pictures.invalid/map.png');
    expect(requests.filter((url) => url.includes('.invalid') || url.includes('from-url'))).toEqual([]);
    if (live) await expectAccepted(request, opened);
    expect(errors).toEqual([]);
  });
}

const files = [
  { name: 'notes.md', text: '# The title\n\nThe text.\n\n# Another heading\n', title: 'The title', saved: 'paragraph("The text.") heading("Another heading")' },
  { name: 'from-the-name.md', text: 'The text.\n\n# A heading further down\n', title: 'from-the-name', saved: 'paragraph("The text.") heading("A heading further down")' },
  { name: 'small-heading.md', text: '## Not a title\n\nThe text.\n', title: 'small-heading', saved: 'heading("Not a title") paragraph("The text.")' },
  { name: 'empty.md', text: '', title: 'empty', saved: null },
  { name: 'deep.md', text: DEEP.replace(/!.*\n/, ''), title: 'deep', saved: deepBlocks('') },
];

test('an imported Markdown file takes its title from the heading it starts with, else from its name', async ({ page, request }) => {
  const user = await newUser(request);
  await loginViaUi(page, user);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Import pages' });
  await dialog.getByLabel('Choose files to import').setInputFiles(files.map((f) => ({ name: f.name, mimeType: 'text/markdown', buffer: Buffer.from(f.text) })));
  await dialog.getByRole('button', { name: 'Start import' }).click();
  await expect(dialog.getByText('created 5 pages')).toBeVisible();
  await expect(dialog.locator('.io-warnings, .io-errors')).toHaveCount(0);

  const headers = { Authorization: `Bearer ${user.accessToken}` };
  const [{ id: workspaceId }] = (await (await request.get('/api/workspaces', { headers })).json()) as { id: string }[];
  const pages = (await (await request.get(`/api/pages?workspaceId=${workspaceId}`, { headers })).json()) as { id: string; title: string }[];
  for (const file of files) {
    const imported = pages.find((p) => p.title === file.title);
    expect(imported, file.name).toBeDefined();
    const doc: DocNode | null = await savedDoc(request, user, imported!.id);
    expect(doc && outline(doc), file.name).toBe(file.saved);
    if (file.name === 'deep.md') expect(todos(doc)).toEqual([[false, 0], [true, 1]]);
  }
});
