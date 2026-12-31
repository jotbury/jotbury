# Getting started with Jotbury

This guide is for people who have been invited to a Jotbury that is already set up. To install Jotbury, see the [README](../README.md).

![A page with a note box, a to-do list and a table, with the list of pages on the left](images/page.png)

## Your first page

The bar on the left lists your pages. It has these parts:

- **Private**: pages that only you see in Jotbury.
- **Shared**: private pages that you share with chosen people. It shows when there is one.
- **Workspace**: pages that everyone in your workspace can see.
- **Teamspaces**: pages for one team.

To make a page just for yourself, click **+** next to **Private**.
**New page** at the top puts the page under **Workspace**, where everyone can see it.

Type a title, press Enter, and start writing. Your work is saved as you type.
Click **Add icon** or **Change icon** above the title to give the page a picture.

## Blocks and the "/" menu

A page is made of blocks: a paragraph, a heading, a list and so on.
On an empty line, type `/` to see what you can add. Keep typing to narrow the list, then press Enter.

- **Text:** headings, bulleted lists, numbered lists, to-do lists, toggle lists, quotes, callouts and code.
- **Layout:** tables, dividers, columns and a table of contents.
- **Files and web:** images, video, audio, files, bookmarks and embeds.
- **More:** equations, links to other pages, pages inside pages, and databases.

Some shortcuts work while you type at the start of a line. Type `#`, `##`, `-`, `1.` or `>` and then a space. Type `---` for a divider.

Point at a block to see two buttons beside it. **+** adds a block below. The six dots move the block when you drag them.
Click the dots to **Turn into** another kind of block, change its **Color**, **Duplicate** it or **Delete** it.

Select some words to make them bold or italic, add a link or a colour, or comment on them.
Type `@` to mention a person, a page or a date.

## Tables and their views

A simple table (`/` then **Table**) is for a small grid of text.
A **database** is for lists you want to sort and track, such as jobs, orders or plans.
Add one with `/` then **Database**. Each row is also a page: click **Open** to write inside it.

Each column has a kind: text, number, choice, status, date, person, checkbox, link and more.

![A database shown as a table with status, owner, date, area, cost and checkbox columns](images/table.png)

You can look at the same rows in different ways. Click **+** next to the view names and pick **Table**, **Board**, **Timeline** or **Calendar**.

On a board, drag a card to another column to change it.

![The same rows as cards in columns for Not started, In progress and Done](images/board.png)

A calendar places each row on its date. You can drag it to another day.

![The same rows on a monthly calendar](images/calendar.png)

The buttons above a view let you **Filter**, **Sort** and **Group** the rows, and choose which **Properties** (columns) to show.

## Sharing and what private means

A private page is one that only you can open in Jotbury, until you share it.
The person who runs your Jotbury server looks after the stored data, so ask them if that matters to you.

**With people.** Open a page and click **Share**. Add a member by name or email, then choose **Can view**, **Can comment** or **Can edit**.
To stop sharing, click **Remove access**.

![The share window, listing two people and what each can do](images/sharing.png)

**With a team.** A teamspace's pages are for its members. Click **+** next to **Teamspaces** to make one.
Then point at its name, click **⋯** and choose **Members** to add people.

**With anyone.** Click **Share**, open **Publish** and turn on **Share to web**.
Anyone who has the link can open the page without an account.
You can choose **Can view** or **Can edit**, set when the link ends, and decide whether search engines may show the page.
Be careful with **Can edit**: anyone with the link can then change the page. **Revoke link** switches the link off.

**Inviting someone new.** Open the menu at the top left (your workspace name) and choose **Members**. Owners and admins can invite people there.

## Comments and working together

Click the speech bubble at the top of a page to open the comments. You can comment on the whole page, or select words and click **Comment**.
Reply under a comment to keep the talk together, and resolve it when you are done.
Type `@` and a name to mention someone. They get a notice in their **Inbox**.

![A page with a comment and two replies beside it](images/comments.png)

Several people can write on the same page at the same time.
Click the star at the top of a page to keep it in your favourites.

## Finding things and undoing mistakes

- **Search:** click **Search**, or press Cmd+K. Press Cmd+Enter to see all results, with filters.
- **Undo:** press Cmd+Z. Redo with Cmd+Shift+Z.
- **Earlier versions:** open the **⋯** menu at the top of a page and choose **Page history**. Pick a version, then **Restore this version** or **Restore as copy**.
- **Deleted pages:** open **Trash** at the bottom of the left bar. **Restore** brings a page back. **Delete forever** removes it for good.

## Keyboard shortcuts

On Windows and Linux, use Ctrl where this says Cmd.

| Keys | What they do |
| --- | --- |
| Cmd+K | Search. With words selected in a page: add a link |
| Cmd+B, Cmd+I, Cmd+U | Bold, italic, underline |
| Cmd+Shift+S | Strike through |
| Cmd+E | Code |
| Cmd+Shift+H | Highlight |
| Cmd+Z, Cmd+Shift+Z | Undo, redo |
| Esc | Select the whole block. Then use the arrow keys to move between blocks |
| Cmd+D | Copy the selected block below itself |
| Backspace | Delete the selected block |
| Cmd+Enter | Send a comment |

## Taking your data out

- **One page:** open its **⋯** menu and choose **Export as Markdown (.md)**, **Export as HTML (.html)** or **Export as PDF**. PDF opens your browser's print window.
- **A database:** open its **⋯** menu and choose **Export as CSV (.csv)**. A spreadsheet program can open this file.
- **Everything you can see** (for owners and admins of a workspace): open the menu at the top left and choose **Export workspace (pages you can access)**. You get a zip file of your pages, their images, and one CSV file per database.

Uploaded files other than images are not in the zip.
It also leaves out the trash, and pages you cannot open.

To bring pages in, choose **Import** in the left bar. It takes Markdown and text files, or a zip of them. Owners and admins of a
workspace can also choose **From Notion** there: paste a Notion key, tick the pages and tables you want, look at the preview,
and import. What you import is private to you until you share it.
