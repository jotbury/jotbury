import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import * as Y from 'yjs';
import { messageYjsUpdate, writeSyncStep1 } from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import { authorsOf, continuesDocument, hearsOfRestore, isRestoredHere, missingEdits, noteStored, restoringHere, wasStored } from '../src/editor/collab/same-document.ts';

function write(doc: Y.Doc, text: string): Y.Doc {
  doc.getText('t').insert(0, text);
  return doc;
}
function frame(write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  write(encoder);
  return encoding.toUint8Array(encoder);
}
/** How much a browser has sent that has sent everything. */
const sentBy = (doc: Y.Doc) => Y.getState(doc.store, doc.clientID);
const offer = (doc: Y.Doc) => frame((encoder) => writeSyncStep1(encoder, doc));
/** A browser that joined `server`: its document, and what it received. */
function join(server: Y.Doc) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
  return { doc, received: authorsOf(doc) };
}

test('the same document goes on, whether or not anyone typed meanwhile', () => {
  const server = write(new Y.Doc(), 'page');
  const browser = join(server);
  assert.ok(continuesDocument(offer(server), browser.received, browser.doc.clientID, sentBy(browser.doc)));
  write(browser.doc, 'typed offline');
  write(server, 'typed by someone else');
  assert.ok(continuesDocument(offer(server), browser.received, browser.doc.clientID, sentBy(browser.doc)));
});

test('another document with the same text does not', () => {
  const browser = join(write(new Y.Doc(), 'page'));
  assert.ok(!continuesDocument(offer(write(new Y.Doc(), 'page')), browser.received, browser.doc.clientID, sentBy(browser.doc)));
  assert.ok(!continuesDocument(offer(new Y.Doc()), browser.received, browser.doc.clientID, sentBy(browser.doc)), 'emptied over REST');
});

test('a server that went back to an older copy of the document goes on: this browser gives it back what it lost', () => {
  const older = write(new Y.Doc(), 'page');
  const server = new Y.Doc();
  server.clientID = older.clientID;
  Y.applyUpdate(server, Y.encodeStateAsUpdate(older));
  write(server, 'more');
  const browser = join(server);
  assert.ok(continuesDocument(offer(older), browser.received, browser.doc.clientID, sentBy(browser.doc)));
});

test('a page that was empty: the same while it is empty or has the words typed here, else not', () => {
  const server = new Y.Doc();
  const browser = join(server);
  assert.ok(continuesDocument(offer(server), browser.received, browser.doc.clientID, sentBy(browser.doc)));
  assert.ok(!continuesDocument(offer(write(new Y.Doc(), 'theirs')), browser.received, browser.doc.clientID, sentBy(browser.doc)));
  write(browser.doc, 'typed here');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(browser.doc));
  assert.ok(continuesDocument(offer(server), browser.received, browser.doc.clientID, sentBy(browser.doc)));
});

test('a server that does not say what it has is not trusted with the old document', () => {
  const server = write(new Y.Doc(), 'page');
  const browser = join(server);
  assert.ok(!continuesDocument(undefined, browser.received, browser.doc.clientID, sentBy(browser.doc)));
  const otherMessage = frame((encoder) => {
    encoding.writeVarUint(encoder, messageYjsUpdate);
    encoding.writeVarUint8Array(encoder, Y.encodeStateVector(server));
  });
  assert.ok(!continuesDocument(otherMessage, browser.received, browser.doc.clientID, sentBy(browser.doc)), 'only a sync request says it');
});

test('the server has more under the id of this browser than it ever sent: it cannot go on under that id', () => {
  const server = write(new Y.Doc(), 'page');
  const browser = join(server);
  write(browser.doc, 'sent');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(browser.doc));
  assert.ok(continuesDocument(offer(server), browser.received, browser.doc.clientID, 4));
  assert.ok(!continuesDocument(offer(server), browser.received, browser.doc.clientID, 3));
});

const missingFrom = (server: Y.Doc, old: Y.Doc) => {
  const arrived = new Y.Doc();
  Y.applyUpdate(arrived, Y.encodeStateAsUpdate(server));
  return { arrived, missing: missingEdits(arrived, old) };
};
const text = (doc: Y.Doc) => doc.getText('t').toString();

test('missing edits: nothing when the server has them all, whatever others wrote since', () => {
  const server = write(new Y.Doc(), 'page');
  const { doc } = join(server);
  assert.equal(missingFrom(server, doc).missing, 'nothing');
  write(doc, 'typed here');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
  write(server, 'typed by someone else');
  assert.equal(missingFrom(server, doc).missing, 'nothing');
  assert.equal(missingFrom(server, new Y.Doc()).missing, 'nothing', 'nothing on screen yet');
});

test('missing edits: this person\'s own can be put back, and are on the page once', () => {
  const server = write(new Y.Doc(), 'page');
  const { doc } = join(server);
  write(doc, 'accepted');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
  write(doc, 'on its way');
  write(server, 'theirs');
  const { arrived, missing } = missingFrom(server, doc);
  assert.ok(missing instanceof Uint8Array);
  Y.applyUpdate(arrived, missing);
  for (const words of ['page', 'accepted', 'on its way', 'theirs']) assert.equal(text(arrived).split(words).length, 2, words);
  assert.equal(missingEdits(arrived, doc), 'nothing');
});

test('missing edits: what was put back once and is missing again is not put back a second time', () => {
  const server = write(new Y.Doc(), 'page');
  const { doc } = join(server);
  write(doc, 'refused');
  const second = missingFrom(server, doc);
  Y.applyUpdate(second.arrived, second.missing as Uint8Array);
  assert.equal(missingFrom(server, second.arrived).missing, 'unsure');
  write(second.arrived, 'typed after it');
  assert.equal(missingFrom(server, second.arrived).missing, 'unsure');
});

test('missing edits, on a page that takes no links: the words are put back once, the link not, and its name is not sent', () => {
  const line = (...content: Array<Y.XmlText | Y.XmlElement>) => {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, content);
    return paragraph;
  };
  const server = new Y.Doc();
  server.getXmlFragment('default').insert(0, [line(new Y.XmlText('page'))]);
  const { doc } = join(server);
  const mention = new Y.XmlElement('mention');
  mention.setAttribute('label', 'Olive Owner');
  doc.getXmlFragment('default').insert(1, [line(new Y.XmlText('Ask '), mention, new Y.XmlText(' soon')), new Y.XmlElement('pageLink')]);
  assert.match(new TextDecoder().decode(missingFrom(server, doc).missing as Uint8Array), /Olive Owner/);

  const arrived = new Y.Doc();
  Y.applyUpdate(arrived, Y.encodeStateAsUpdate(server));
  const missing = missingEdits(arrived, doc, true) as Uint8Array;
  assert.doesNotMatch(new TextDecoder().decode(missing), /Olive Owner|mention|pageLink/);
  Y.applyUpdate(arrived, missing);
  const page = '<paragraph>page</paragraph><paragraph>Ask  soon</paragraph><paragraph></paragraph>';
  assert.equal(arrived.getXmlFragment('default').toString(), page);
  assert.equal(missingEdits(arrived, doc, true), 'nothing');
  // The first try got through although nobody has heard of it, and the second one as well.
  const again = new Y.Doc();
  Y.applyUpdate(again, Y.encodeStateAsUpdate(server));
  for (const update of [missing, missingEdits(again, doc, true) as Uint8Array]) {
    Y.applyUpdate(server, update);
    assert.equal(server.getXmlFragment('default').toString(), page, 'the server holds all that this goes on from, once');
  }
});

test('missing edits: unsure about another document, about words of others, and about deletions alone', () => {
  const server = write(new Y.Doc(), 'page');
  const { doc } = join(server);
  write(doc, 'typed here');
  assert.equal(missingFrom(write(new Y.Doc(), 'page'), doc).missing, 'unsure', 'saved over REST: the text would be there twice');
  assert.equal(missingFrom(new Y.Doc(), doc).missing, 'unsure', 'emptied over REST');

  const ahead = join(server);
  const others = join(server);
  write(others.doc, 'theirs');
  Y.applyUpdate(ahead.doc, Y.encodeStateAsUpdate(others.doc));
  assert.equal(missingFrom(server, ahead.doc).missing, 'unsure', 'only words of others');
  write(ahead.doc, 'typed here');
  assert.equal(missingFrom(server, ahead.doc).missing, 'unsure', 'words of others as well');

  const deleting = join(server);
  deleting.doc.getText('t').delete(0, 1);
  assert.equal(missingFrom(server, deleting.doc).missing, 'unsure');
});

test('missing edits: more than the server takes is not put back', () => {
  const server = write(new Y.Doc(), 'page');
  const { doc } = join(server);
  write(doc, 'x'.repeat(5 * 1024 * 1024));
  const { arrived, missing } = missingFrom(server, doc);
  assert.equal(missing, 'unsure');
  assert.equal(text(arrived), 'page');
});

const asSent = (doc: Y.Doc) => Buffer.from(Y.encodeStateVector(doc)).toString('base64');

test('the page is replaced: nobody is asked about a document that was stored as a whole', () => {
  const server = write(new Y.Doc(), 'page');
  const { doc } = join(server);
  assert.ok(!wasStored(doc), 'the server has not said anything');
  write(doc, 'typed here');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
  write(server, 'typed by somebody else, still on its way here');
  noteStored(doc, asSent(server));
  assert.ok(wasStored(doc));
  assert.ok(!wasStored(join(server).doc), 'it is said about one document only');
});

test('the page is replaced: a word that the server did not have is not taken for stored, whenever it was typed', () => {
  const server = write(new Y.Doc(), 'page');
  const { doc } = join(server);
  write(doc, 'first word of this person');
  noteStored(doc, asSent(server));
  assert.ok(!wasStored(doc), 'somebody who had not written here before');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
  noteStored(doc, asSent(server));
  assert.ok(wasStored(doc));
  write(doc, 'typed after the server had said so');
  assert.ok(!wasStored(doc));
});

test('the page is replaced: a deletion that had not reached the server is not asked about', () => {
  const server = write(new Y.Doc(), 'page');
  const { doc } = join(server);
  doc.getText('t').delete(0, 2);
  noteStored(doc, asSent(server));
  assert.ok(wasStored(doc));
});

test('a version is restored from this window: known from the click until two seconds after the answer, or until the server says so, for that page only', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const answer of [Promise.resolve('restored'), Promise.reject(new Error('refused'))]) {
      const done = restoringHere('p', () => answer).catch((err: Error) => err.message);
      assert.deepEqual([isRestoredHere('p'), isRestoredHere('other')], [true, false]);
      assert.match(await done, /restored|refused/);
      mock.timers.tick(1_900);
      assert.ok(isRestoredHere('p'));
      mock.timers.tick(200);
      assert.ok(!isRestoredHere('p'));
    }
    await restoringHere('p', async () => {});
    assert.deepEqual([hearsOfRestore('other'), hearsOfRestore('p'), isRestoredHere('p'), hearsOfRestore('p')], [false, true, false, false]);
  } finally {
    mock.timers.reset();
  }
});
