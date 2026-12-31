import { useEffect, useRef, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { documentExtensions } from './editor/registry.ts';
import { showText } from './editor/show-text.ts';
import { PageIndexContext, type PageIndexContextValue } from './extensions/page-link.tsx';
import { getSchema, type JSONContent } from '@tiptap/core';
import { api, ApiError, type SharedPage } from './api.ts';
import { ConflictBanner } from './ConflictBanner.tsx';
import { sanitizeDoc, useImageHydration } from './images.ts';
import { useAskBeforeLeaving } from './leaving.ts';
import { clearOf, useQuestionBelowBar } from './question-in-view.ts';
import { saveLatest } from './save-latest.ts';
import { sharedText, wouldLoseWords, type Conflict, type SaveStatus } from './shared-text.ts';

const PUBLIC_PAGE_INDEX: PageIndexContextValue = {
  readOnly: true,
  get: () => undefined,
  open: () => {},
  listPages: () => [],
};

// The public page: what a visitor sees at /p/<token>. No login, no sidebar. It
// opens exactly the one shared page. A "view" share renders read-only; an "edit"
// share renders editable and persists through the rate-limited public endpoint.
// The AI panel and the app toolbar are deliberately absent here.
const EMPTY_PAGE: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };

export function PublicPage({ token }: { token: string }) {
  const [data, setData] = useState<SharedPage | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loading, setLoading] = useState(true);
  const [docJson, setDocJson] = useState<JSONContent | null>(null);
  const [status, setStatus] = useState<SaveStatus>('idle');
  /** Somebody else has stored what this page does not show: nothing is sent until the visitor has chosen. */
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const undecided = useRef(false);
  useAskBeforeLeaving(wouldLoseWords(status, conflict));
  const [stored] = useState(() => {
    const schema = getSchema(documentExtensions(false));
    return sharedText(
      { read: () => api.sharedPage(token), write: (save) => api.sharedUpsertBlock(token, save) },
      (a, b) => schema.nodeFromJSON(a).eq(schema.nodeFromJSON(b)),
    );
  });
  const editable = data?.permission === 'edit';

  useEffect(() => {
    let live = true;
    stored
      .load()
      .then(({ page, text }) => {
        if (!live) return;
        setData(page);
        setDocJson(text && sanitizeDoc(text));
      })
      .catch(() => live && setNotFound(true))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [stored]);

  const persist = useRef(async () => {}); // set below, once there is an editor
  const [{ changed, online }] = useState(() =>
    saveLatest(() => persist.current(), {
      saving: () => setStatus('saving'),
      saved: () => setStatus('saved'),
      refused: () => setStatus('refused'),
    }),
  );

  useEffect(() => {
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [online]);

  const bar = useRef<HTMLDivElement>(null);
  const question = useRef<HTMLDivElement>(null);
  const [editorProps] = useState(() => clearOf(() => question.current?.getBoundingClientRect().bottom ?? 0));
  const editor = useEditor({
    extensions: documentExtensions(false),
    editorProps,
    content: null,
    editable: false, // set from the loaded share's permission below
    onUpdate: () => {
      if (editable && !undecided.current) changed();
    },
  });

  useQuestionBelowBar(editor, bar, question, conflict !== null);

  // Resolve imageId -> object URL via the share-token endpoint (the token is
  // already in this page's public URL).
  useImageHydration(editor, token);

  // Apply the fetched document once it arrives.
  useEffect(() => {
    if (editor && docJson) showText(editor, docJson);
  }, [editor, docJson]);

  // Reflect the share's permission (read-only vs editable) once the data loads. That is no change to the text (false):
  // whoever only opens the page saves nothing, or this copy could replace what others write meanwhile.
  // While their version is on its way, what is typed would vanish when it comes.
  const typing = editable && conflict?.choice !== 'theirs';
  useEffect(() => {
    editor?.setEditable(typing, false);
  }, [editor, typing]);

  persist.current = async () => {
    // Sanitise before save: only id-only image nodes may persist.
    const clean = editor && sanitizeDoc(editor.getJSON());
    // The question is open: never "Saved" for that, and not repeated.
    if (undecided.current || !clean) throw new ApiError('nothing was sent', 409);
    try {
      await stored.store(clean);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        undecided.current = true;
        setConflict({ choice: null, error: null });
        setStatus('idle');
      }
      throw error;
    }
  };

  function decided() {
    undecided.current = false;
    setConflict(null);
    setStatus('saved');
  }

  async function loadTheirs() {
    setConflict({ choice: 'theirs', error: null });
    try {
      const { page, text } = await stored.load();
      setData(page);
      showText(editor!, (text && sanitizeDoc(text)) ?? EMPTY_PAGE);
      decided();
    } catch {
      setConflict({ choice: null, error: 'Could not load the latest version.' });
    }
  }

  async function keepMine() {
    setConflict({ choice: 'mine', error: null });
    const mine = editor!.state.doc;
    try {
      await stored.replaceStored(sanitizeDoc(editor!.getJSON())!);
      decided();
      if (!editor!.state.doc.eq(mine)) changed(); // typed meanwhile
    } catch (error) {
      const writing = error instanceof ApiError && error.status === 409;
      setConflict({
        choice: null,
        error: writing
          ? 'Someone is writing on this page right now. Your words are still here: try again in a moment.'
          : 'Could not save your version.',
      });
    }
  }

  if (loading) return <div className="public-wrap"><p className="muted">Loading…</p></div>;
  if (notFound)
    return (
      <div className="public-wrap">
        <div className="public-empty">
          <h1>Link not found</h1>
          <p className="muted">This shared page doesn&apos;t exist, or sharing was turned off.</p>
        </div>
      </div>
    );

  return (
    <div className="public-wrap">
      <div className="public-bar" ref={bar}>
        <span className="brand">Jotbury</span>
        <span className="muted">{editable ? 'You can edit this page' : 'Shared view'}</span>
        {editable && (
          <span className={`save-status ${status}`}>
            {status === 'saving' ? 'Saving…' : status === 'saved' ? 'Saved' : status === 'refused' ? 'Could not save that change.' : ''}
          </span>
        )}
      </div>
      <div className="public-doc">
        {data?.page.title && <h1 className="public-title">{data.page.title}</h1>}
        {editable && (
          <div className="editor-toolbar">
            <button type="button" onClick={() => editor?.chain().focus().toggleBold().run()}>
              Bold
            </button>
            <button type="button" onClick={() => editor?.chain().focus().toggleBulletList().run()}>
              • List
            </button>
            <button type="button" onClick={() => editor?.chain().focus().toggleOrderedList().run()}>
              1. List
            </button>
            <button type="button" onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}>
              H2
            </button>
          </div>
        )}
        {conflict && (
          <div className="public-question" ref={question}>
            <ConflictBanner
              busy={conflict.choice !== null}
              error={conflict.error}
              onLoadTheirs={() => void loadTheirs()}
              onKeepMine={() => void keepMine()}
            />
          </div>
        )}
        <PageIndexContext.Provider value={PUBLIC_PAGE_INDEX}>
          <EditorContent editor={editor} />
        </PageIndexContext.Provider>
      </div>
    </div>
  );
}
