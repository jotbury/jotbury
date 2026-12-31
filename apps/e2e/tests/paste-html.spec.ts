import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { expectAccepted, expectSaved, openDocPage, paste, savedDoc, type DocNode } from './editor-helpers.ts';

// HTML as Notion writes it, pasted into a page. To-dos came in as bullets that start with "[ ]", toggles and callouts as
// plain lines, and every colour was dropped.

const CLIPBOARD = `<meta charset='utf-8'><h1>Trip</h1>
<ul>
<li>[ ] buy <strong>milk</strong><ul>
<li>[x] pay</li>
</ul>
</li>
<li>[ ] pack</li>
</ul>
<ul>
<li>socks</li>
</ul>
<aside>
⚠️ Mind the step

</aside>

<p>The end</p>
<!-- notionvc: 00000000-0000-4000-8000-000000000000 -->`;

const EXPORT = `<h2>Plan</h2>
<blockquote class="block-color-blue">quoted</blockquote>
<p>plain <mark class="highlight-red">red</mark> <span style="background:rgba(251, 243, 219, 1)">yellow</span></p>
<ul class="toggle"><li><details open=""><summary>Packing</summary><p>socks</p><ul class="bulleted-list"><li>shoes</li></ul></details></li></ul>
<ul class="to-do-list"><li><div class="checkbox checkbox-on"></div><span class="to-do-children-checked">done</span></li></ul>
<ul class="to-do-list"><li><div class="checkbox checkbox-off"></div><span class="to-do-children-unchecked">open</span></li></ul>
<figure class="block-color-green_background callout" style="white-space:pre-wrap;display:flex"><div style="font-size:1.5em"><span class="icon">🔥</span></div><div style="width:100%"><p>hot</p></div></figure>`;

const HOSTILE = `<ul><li>[ ] <a href="javascript:window.hacked=1" onclick="window.hacked=1">click</a> <b onmouseover="window.hacked=1">me</b></li></ul>
<aside><img src="https://icons.invalid/a.png" onerror="window.hacked=1"> note<script>window.hacked=1</script></aside>
<details open ontoggle="window.hacked=1"><summary>more</summary><iframe src="https://frames.invalid/"></iframe><p class="highlight-red;x block-color-url(https://x.invalid)" style="background:url(https://styles.invalid/x);color:expression(1)">text</p></details>
<div class="callout"><span class="icon">&lt;img src=x onerror=window.hacked=1&gt;</span><div>last</div></div>
<svg><script>window.hacked=1</script></svg>`;

const WITH_PICTURE = '<p><img src="https://pictures.invalid/a.png"></p><ul><li>[x] <mark class="highlight-pink">sent</mark></li></ul>';

async function pasted(page: Page, request: APIRequestContext, html: string, live: boolean) {
  const opened = await openDocPage(page, request, [], { live });
  await opened.editor.click();
  await expect(opened.editor).toBeFocused();
  await paste(opened.editor, { html, plain: 'the plain text is not used' });
  return opened;
}

const mode = (live: boolean) => (live ? ', edited live' : ', saved over REST');

/** Every node of the saved document of this type, or that has a mark of this type. */
function all(doc: DocNode | null, type: string): DocNode[] {
  const inside = (doc?.content ?? []).flatMap((node) => all(node, type));
  return doc && (doc.type === type || doc.marks?.some((mark) => mark.type === type)) ? [doc, ...inside] : inside;
}

for (const live of [true, false]) {
  test(`Notion's clipboard: to-dos, a callout and the rest of the page${mode(live)}`, async ({ page, request }) => {
    const opened = await pasted(page, request, CLIPBOARD, live);
    const { user, pageId, editor, errors } = opened;
    await expectSaved(
      request,
      user,
      pageId,
      'heading("Trip") taskList(taskItem("buy " "milk") taskItem("pay") taskItem("pack")) bulletList(listItem(paragraph("socks"))) callout("Mind the step") paragraph("The end")',
    );
    const doc = await savedDoc(request, user, pageId);
    expect(all(doc, 'taskItem').map(({ attrs }) => [attrs?.checked, attrs?.indent ?? 0])).toEqual([[false, 0], [true, 1], [false, 0]]);
    expect(all(doc, 'callout')[0].attrs).toMatchObject({ icon: '⚠️' });
    await expect(editor.getByRole('checkbox')).toHaveCount(3);
    await editor.getByRole('checkbox', { name: 'pack' }).click();
    await expect.poll(async () => all(await savedDoc(request, user, pageId), 'taskItem').map(({ attrs }) => attrs?.checked)).toEqual([false, true, true]);
    if (live) await expectAccepted(request, opened);
    expect(errors).toEqual([]);
  });

  test(`Notion's HTML export: toggles, callouts and to-dos, with their colours${mode(live)}`, async ({ page, request }) => {
    const opened = await pasted(page, request, EXPORT, live);
    const { user, pageId, editor, errors } = opened;
    await expectSaved(
      request,
      user,
      pageId,
      'heading("Plan") blockquote(paragraph("quoted")) paragraph("plain " "red" " " "yellow") toggle(toggleSummary("Packing") toggleContent(paragraph("socks") bulletList(listItem(paragraph("shoes"))))) taskList(taskItem("done") taskItem("open")) callout("hot")',
    );
    const doc = await savedDoc(request, user, pageId);
    expect(all(doc, 'blockquote')[0].attrs?.blockColor).toEqual({ text: 'blue' });
    expect(all(doc, 'textStyle').map((node) => [node.text, node.marks])).toEqual([['red', [{ type: 'textStyle', attrs: { color: 'red' } }]]]);
    expect(all(doc, 'highlight').map((node) => [node.text, node.marks])).toEqual([['yellow', [{ type: 'highlight', attrs: { color: 'yellow' } }]]]);
    expect(all(doc, 'callout')[0].attrs).toMatchObject({ icon: '🔥', blockColor: { background: 'green' } });
    await editor.getByRole('button', { name: 'Collapse toggle' }).click();
    await expect(editor.getByText('socks')).toBeHidden();
    if (live) await expectAccepted(request, opened);
    expect(errors).toEqual([]);
  });

  test(`hostile HTML brings in text and known blocks only, and fetches nothing${mode(live)}`, async ({ page, request }) => {
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    const opened = await pasted(page, request, HOSTILE, live);
    const { user, pageId, errors } = opened;
    await expectSaved(
      request,
      user,
      pageId,
      'taskList(taskItem("click " "me")) callout("note") toggle(toggleSummary("more") toggleContent(paragraph("text"))) callout("<img src=x onerror=window.hacked=1> last")',
    );
    const doc = await savedDoc(request, user, pageId);
    expect(all(doc, 'link')).toEqual([]);
    expect(JSON.stringify(doc)).not.toMatch(/\.invalid|javascript:|blockColor":\{/);
    expect(await page.evaluate(() => 'hacked' in window)).toBe(false);
    const origin = new URL(page.url()).origin;
    expect(requests.filter((url) => new URL(url).origin !== origin || url.includes('from-url'))).toEqual([]);
    if (live) await expectAccepted(request, opened);
    expect(errors).toEqual([]);
  });

  test(`HTML with a picture that cannot be fetched keeps its to-dos and colours${mode(live)}`, async ({ page, request }) => {
    await page.route('**/images/from-url', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"no"}' }));
    const opened = await pasted(page, request, WITH_PICTURE, live);
    const { user, pageId, errors } = opened;
    await expect.poll(async () => all(await savedDoc(request, user, pageId), 'taskItem')).toMatchObject([
      { attrs: { checked: true }, content: [{ text: 'sent', marks: [{ type: 'textStyle', attrs: { color: 'pink' } }] }] },
    ]);
    if (live) await expectAccepted(request, opened);
    expect(errors).toEqual([]);
  });
}
