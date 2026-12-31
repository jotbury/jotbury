import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { useEditor, EditorContent } from '@tiptap/react';
import {
  looksLikeMarkdown,
  sanitizePageTitle,
  shouldPersistPath,
  type PersistPath,
} from '@jotbury/shared';
import { PageIndexContext, type PageIndexEntry } from './extensions/page-link.tsx';
import { BlockSelection } from './extensions/block-selection.ts';
import { CommentAnchor, commentAnchorPluginKey } from './extensions/comment-anchor.ts';
import { behindClicked, insertFor, insertPasted, isBlockWithoutText } from './extensions/insert-block.ts';
import { documentExtensions, streamOverlays } from './editor/registry.ts';
import { liveDocOf, useCollab } from './editor/collab/useCollab.ts';
import { showText } from './editor/show-text.ts';
import { type Letters, TypeAhead } from './editor/type-ahead.ts';
import { LateInsert, type InsertLater } from './editor/late-insert.ts';
import { withoutLinks } from './editor/refused-links.ts';
import { isPointed, menuPlace, selectClicked, selectedText, type MenuPlace } from './editor/menu-place.ts';
import { carryInto, fitsInto, liveJson, LiveTrail, madeHere, pageNode, restTrail, samePage, since, type Since, type StoredPage, type Takeover } from './editor/collab/live-trail.ts';
import { baseToKeep, joinedLive, joinedText, mineKept } from './editor/collab/joined-page.ts';
import { showChange } from './editor/collab/show-change.ts';
import { isRestoredHere, missingEdits, RESTORED_MS, wasStored } from './editor/collab/same-document.ts';
import { readUntilLoaded, retryDelayMs } from './read-until-loaded.ts';
import { SlashMenu, getSlashState, type SlashState, type SlashItem } from './slash-menu.tsx';
import { useAiOff } from './use-ai-off.ts';
import { AskAi } from './AskAi.tsx';
import { PageLinkPicker } from './PageLinkPicker.tsx';
import { ImageIcon, PageIcon, SparkleIcon, TableIcon, TodoIcon } from './icons.tsx';
import type { Command, Editor, JSONContent } from '@tiptap/core';
import * as Y from 'yjs';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorState, Selection, Transaction } from '@tiptap/pm/state';
import { isDocJsonEmpty } from '@jotbury/shared';
import { api, ApiError, isLinksRefusal, textKept, type Block, type CommentThread, type Page, type SaveOptions, type WorkspaceRole } from './api.ts';
import {
  sanitizeDoc,
  useImageHydration,
  downscaleImage,
  convertHeicIfNeeded,
  HeicConvertError,
  isHeicFile,
} from './images.ts';
import { isShareManager } from '@jotbury/shared';
import { PageHeader } from './PageHeader.tsx';
import './step4-page.css';
import { ConflictBanner } from './ConflictBanner.tsx';
import { ContextMenu, type ContextMenuItem } from './ContextMenu.tsx';
import { addToDictionary, checkWord } from './spell/spellcheck.ts';
import { wordAt } from './spell/word-at.ts';
import { markdownToTiptapDoc } from './io/import-markdown.ts';
import { importRemoteImages, stripImagesFromHtml } from './paste-remote-images.ts';
import { useSaveBeforeLeaving, useSaveBeforeSignOut, useSendAndAskBeforeLeaving } from './leaving.ts';
import { SIGN_OUT_WAIT_MS, untilSignOut } from './sign-out.ts';
import { keepLetters } from './late-letters.ts';
import { forgetLateSave, keepSaving, lateSaveFirst, lateWords, outlivesTab, type Save, type Unanswered } from './late-saves.ts';
import { KeptWords } from './kept-words.ts';
import { randomUuid } from './shared-text.ts';
import { fieldAfter, TypedTitle, type PageHeaderPatch } from './typed-title.ts';

/** The right-click menu of the text: where it is on the screen, what in which editor it was opened on, and the text that was marked. */
type BodyMenu = { x: number; y: number; on: { editor: Editor; place: MenuPlace; marked: string } | null; spell: SpellMenuState | null };
type SpellMenuState = {
  word: string;
  /** Where the word begins now, or null when it is not there any more. */
  find: (now: EditorState) => number | null;
  suggestions: string[];
};

function matchCase(original: string, suggestion: string): string {
  if (
    original.length > 0 &&
    original[0] === original[0].toUpperCase() &&
    original[0] !== original[0].toLowerCase() &&
    suggestion.length > 0 &&
    suggestion[0] === suggestion[0].toLowerCase()
  ) {
    return suggestion[0].toUpperCase() + suggestion.slice(1);
  }
  return suggestion;
}

// P0 content model: a page's editor document is persisted as a single block of type
// "doc" whose content is the Tiptap (ProseMirror) JSON. When real-time co-editing lands
// (P2, Yjs), the CRDT doc becomes the source of truth and the blocks table becomes a
// projection of it — this stays forward-compatible.
const DOC_TYPE = 'doc';
const AUTOSAVE_MS = 600;
// How long going live waits for the answer to a REST save that is under way.
const SAVE_ANSWER_MS = 2_000;
// Between two looks whether the server has the last live words, before "Log out" ends the session.
const SIGN_OUT_READ_MS = 100;
/** "Log out" ends the session at the end of its wait. This long before that, letters go where they can still go. */
const LAST_CHANCE_MS = 1_000;
const NOT_ADDED = 'Could not upload that image.';
// How many saves without an answer are remembered. The page may hold any of them.
const UNANSWERED_SAVES = 20;
/**
 * How long words wait that REST can only save by making everybody else who is live on the page start over, in the middle of
 * their typing. Nearly always the page is live again before that, and the words with it. Where live editing never comes
 * back, the others still see them, and start over no more often than this.
 */
const OTHERS_WAIT_MS = 30_000;
/** So often it is tried meanwhile: the others may have left. */
const OTHERS_LEFT_MS = 3_000;
/** So often in a row a text is brought together anew with a page that somebody else is changing all the time. */
const MOST_JOINS = 5;
/** Somebody who types writes a letter about this often. */
const BEAT_MS = 200;
interface Persisting {
  /** At once, also when others who are live on the page have to start over for it. */
  interrupts?: boolean;
  /** "Keep mine" was clicked. */
  keepsMine?: boolean;
  /** So often this text was brought together with the page already. */
  joins?: number;
}

const EMPTY_PAGE: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };

/** The server's answer to a save that was wanted only if nobody else is live on the page. */
const othersAreLive = (error: unknown): boolean => error instanceof ApiError && error.status === 412;
/** The server's answer to a save that goes on from a page which is not the stored one any more. */
const pageHasChanged = (error: unknown): boolean => error instanceof ApiError && error.status === 409;

/** True when a doc should be sent by a non-user-forced save path (see persist-guard). */
function shouldSaveDoc(path: PersistPath, json: JSONContent, lastPersistedJson: string | null): boolean {
  const clean = sanitizeDoc(json);
  return clean !== null && shouldPersistPath(path, JSON.stringify(clean), lastPersistedJson);
}

/*
 * Who owns the page's text, state by state. Nothing is ever saved that this editor did not get from the stored page or from
 * the person: before 2026-12-22 an editor that had just been created empty was saved over the page. Every row has a test in
 * apps/e2e/tests: page-content-safety, page-start-over, page-away, page-leaving and large-page.
 *
 * State          Editable  Saved by              On the screen                          Ends when
 * -------------  --------  --------------------  -------------------------------------  ------------------------------------------
 * Opening        no        nobody                an empty body, no starter blocks;      the live document arrives (Live), or REST
 *                                                "Reconnecting…" once a read failed     has read the page: after 5 s without a
 *                                                                                       connection, at once without live editing
 * Live           yes *     the server            the live document                      the connection drops, or the server says
 *                                                                                       to start over (Starting over)
 * Dropped, any   no        nobody; words typed   the text as it was, "Reconnecting…"    the connection is back and the server still
 * length                   last wait in the                                             has this document (Live) or has another one
 *                          document                                                     (Starting over). After 5 s REST reads the
 *                                                                                       page. If the server was out of reach until
 *                                                                                       then, live editing is tried first, for 3 s
 *                                                                                       at most. Else REST takes over (REST owns,
 *                                                                                       or Conflict)
 * Starting over  no        nobody                the text as it was, "Reconnecting…"    the new live document has arrived: it is
 *                                                                                       shown when no words of this person are
 *                                                                                       missing from it, or when they can be put
 *                                                                                       back for certain (Live); else the text on
 *                                                                                       screen stays (Conflict)
 * REST owns      yes *     this editor, 0.6 s    the stored page, or the text that was  the connection is back (Handing back);
 *                          after the last word,  on screen if it has words of this      or somebody else changed the page, and
 *                          with the version it   person that are not stored. What       it is not certain how that goes together
 *                          read; a failed save   others changed meanwhile comes in with (Conflict)
 *                          is repeated, but not  the next save, or within 30 s, where
 *                          one refused for what  that is certain (joined-page.ts);
 *                          it contains (too      "Saving paused, retrying" when a save
 *                          large): the next      fails or waits, "Could not save that
 *                          change is sent. One   change." when it is refused for what it
 *                          refused because an    contains
 *                          earlier one got
 *                          through without an
 *                          answer goes on from
 *                          that one. While others
 *                          are live on the page
 *                          it waits, 30 s at most:
 *                          they have to start
 *                          over for it
 * Handing back   no        nobody; words not     the same text, "Reconnecting…"         the new live document arrives: words that are
 *                          stored yet wait. On                                          not stored yet are put into it (Live), or,
 *                          a page over 64 KB                                            when somebody else changed the page as well,
 *                          this editor, once,                                           stay on screen (Conflict). Without one after
 *                          at the start                                                 5 s, and when the live server does not take
 *                                                                                       that much, REST goes on (REST owns)
 * Refused        no        nobody                the text as it was, "Reconnecting…"    at once: REST owns for the person who was
 *                                                                                       refused, Starting over for everybody else
 * Conflict       yes       nobody                the text of this person, and the       the person picks a version (REST owns).
 *                                                question which version to keep         "Keep mine" is their version of what both
 *                                                                                       changed; other lines stay as others have them
 * No access      no        nobody                the text as it was, "Reconnecting…"    the page is left; the read is repeated
 * Page switched  -         live: the last words are sent before the connection closes; REST and handing back: what is not
 *                          stored is sent until the server takes it or refuses it (late-saves.ts). A page that is opened
 *                          again, or shown anew because a version was restored, waits for that before it reads the page or
 *                          connects, 3 s at most. Without an answer by then REST opens it with these words (REST owns),
 *                          together with what somebody else has changed, or asks (Conflict)
 * Tab closed     -         live: the same; REST and handing back: one last save that outlives the tab, if the page is not
 *                          larger than 64 KB. It is refused when somebody else changed the page, and when a save was
 *                          still under way and got through
 * "Log out"      -         the session ends once the server has the last words, also those typed after the click, and
 *                          after 3 s at the latest (sign-out.ts)
 *                          In Conflict nothing is saved, whichever way the person leaves: only they can choose
 *
 * * A viewer, a locked page and a guest without edit rights: never editable.
 *
 * Letters typed into the body while it is not editable for the moment are put into it when it is, see TypeAhead.
 */
export function PageEditor({
  workspaceId,
  pageId,
  restored,
  onStartOver,
  title,
  icon,
  allPages = [],
  onUpdatePage,
  onCreateSubPage,
  onOpenPage,
  myRole,
  onDuplicatePage,
  onTrashPage,
  onSaved,
  guestRole,
  commentThreads,
  flashingCommentId,
  onClickCommentAnchor,
  onUnmatchedCommentIds,
  onStartAnchorComment,
  barSlots,
  menuExtraItems,
  onOpenComments,
  afterTitle,
}: {
  workspaceId: string;
  pageId: string;
  /** Another one each time that this person has restored an older version of a page in this window. */
  restored?: object | null;
  /** The page is shown anew, with nothing of what is on the screen now. */
  onStartOver?: () => void;
  title: string | null;
  icon: string | null;
  allPages?: Page[];
  /** Answers whether the change is stored now. `tell` is asked, when it is not, whether to say so. */
  onUpdatePage: (id: string, patch: PageHeaderPatch, tell?: (error: unknown) => boolean) => Promise<boolean>;
  onCreateSubPage?: () => Promise<{ id: string } | null>;
  onOpenPage?: (id: string) => void;
  myRole?: WorkspaceRole;
  onDuplicatePage?: () => void;
  onTrashPage?: () => void;
  onSaved?: () => void;
  /**
   * Guests (behind JOTBURY_GUESTS): the page is opened by a guest with this grant role. The page header (Share, menu,
   * history, star), the icon picker and the title are not offered; only an 'editor' guest may edit the content.
   */
  guestRole?: 'viewer' | 'commenter' | 'editor';
  commentThreads?: CommentThread[];
  flashingCommentId?: string | null;
  onClickCommentAnchor?: (threadId: string) => void;
  onUnmatchedCommentIds?: (ids: Set<string>) => void;
  onStartAnchorComment?: (anchor: { quote: string; blockId: string }) => void;
  /** The page's top bar: the save status and the page menu button move there. Without it they render in place. */
  barSlots?: { status: HTMLElement | null; menu: HTMLElement | null };
  menuExtraItems?: ContextMenuItem[];
  onOpenComments?: () => void;
  /** Shown between the title and the body (the row panel puts its properties here). */
  afterTitle?: React.ReactNode;
}) {
  // The first read of the page has been answered or has failed.
  const [readTried, setReadTried] = useState(false);
  const [readFailing, setReadFailing] = useState(false);
  // Set while REST owns the page: what its editor starts with, and why. Null while the page is live, and until the page
  // has been read: what is not known must be neither edited nor saved.
  const [rest, setRest] = useState<{ stored: StoredPage; text: JSONContent | null; outcome: Takeover; unanswered: Unanswered; base: JSONContent | null } | null>(null);
  // While REST owns the page: this ownership. The answer to a save of an earlier one says nothing about the page any more.
  const restRef = useRef<object | null>(null);
  const [status, setStatus] = useState<'saved' | 'saving' | 'retrying' | 'refused' | 'idle'>('idle');
  const statusRef = useRef<'saved' | 'saving' | 'retrying' | 'refused' | 'idle'>('idle');
  const saveFailures = useRef(0);
  const saveNotBefore = useRef(0);
  const docBlockId = useRef<string | null>(null);
  const docVersion = useRef<number | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightPersist = useRef<Promise<void> | null>(null);
  const dirtyLocalRef = useRef(false);
  const [conflict, setConflict] = useState<{
    busy: boolean;
    error: string | null;
  } | null>(null);
  const conflictRef = useRef(false);
  // For "Keep mine": the page that the text on screen and the stored one both go on from. Null when nobody knows.
  const keepFromRef = useRef<JSONContent | null>(null);
  // Words wait here because others are live on the page. From then on they are saved all the same.
  const waitsUntilRef = useRef(Infinity);
  // For the question that this editor may have to ask next, or asks now: see kept-words.ts.
  const keptRef = useRef<KeptWords>(null!);
  keptRef.current ??= newKeptWords();
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  // The editor instance whose content has been initialised from the REST document (non-collab mode).
  // Persisting from any other editor (empty, not yet seeded, or Yjs-bound) is refused. Reset on pageId change.
  const contentInitialisedRef = useRef<unknown>(null);
  const leftRef = useRef(false);
  const [samePerson] = useState(untilSignOut);
  // Serialized (sanitised) doc last loaded into the editor or last saved; a no-op autosave is skipped (shouldPersist).
  const lastPersistedJsonRef = useRef<string | null>(null);
  const collabLiveRef = useRef(false);
  // What the live editor has shown since its document arrived; null when there is nothing left to take over.
  const trailRef = useRef<LiveTrail | null>(null);
  // Words on screen are missing from the live document that arrived: REST takes over, and the person chooses.
  const keptFromLiveRef = useRef(false);
  // The new live document is the one on screen, going on after a "start over": so does its trail.
  const trailGoesOnRef = useRef(false);
  const freezingForReconnectRef = useRef(false);
  // The page as it was stored when the connection was lost; null or an older one when it could not be read then.
  const atDropRef = useRef<StoredPage | null>(null);
  // The REST copy is saved and frozen, and the page is about to go live again from it.
  const handedOverRef = useRef(false);
  // The live document that the text on screen was too large for. REST keeps the page until there is less of it.
  const tooLargeForRef = useRef<Uint8Array | null>(null);
  // The text that REST refused for what it contains.
  const refusedRef = useRef<string | null>(null);
  const [reconnectingFromFallback, setReconnectingFromFallback] = useState(false);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const onClickCommentAnchorRef = useRef(onClickCommentAnchor);
  onClickCommentAnchorRef.current = onClickCommentAnchor;
  const onUnmatchedCommentIdsRef = useRef(onUnmatchedCommentIds);
  onUnmatchedCommentIdsRef.current = onUnmatchedCommentIds;
  const onStartAnchorCommentRef = useRef(onStartAnchorComment);
  onStartAnchorCommentRef.current = onStartAnchorComment;
  const persistRef = useRef<(how?: Persisting) => Promise<void>>(async () => {});
  // What the page may hold in the database, as far as this editor knows: what it last read or saved (that is `docVersion`),
  // and every save on top of that version that got no answer. Text on screen that goes on from one of these overwrites nobody.
  const basesRef = useRef<Array<JSONContent | null>>([]);

  // Page title state
  const [titleDraft, setTitleDraft] = useState(title ?? '');
  const [typedTitle] = useState(() => new TypedTitle());
  const titleInputRef = useRef<HTMLTextAreaElement>(null);
  const didAutoFocusTitle = useRef(false);
  const skippingBlurRef = useRef(false);
  const [, drawAgain] = useReducer((times: number) => times + 1, 0);
  const lookForLastWordsRef = useRef(async () => {});
  const liveRef = useRef<Pick<ReturnType<typeof useCollab>, 'serverHasAll'> | null>(null);
  /** The live page as it was before it got the letters that had waited, until the server says that it has them. */
  const beforeLettersRef = useRef<Letters['before'] | null>(null);
  const [typeAhead] = useState(
    () =>
      new TypeAhead(
        () => flushSync(drawAgain),
        (on, before) => {
          if (restRef.current) return;
          if (!on.isEditable) return void lookForLastWordsRef.current();
          beforeLettersRef.current ??= before;
          void liveRef.current!.serverHasAll().then((has) => {
            if (has) beforeLettersRef.current = null;
          });
        },
      ),
  );
  const [lateInsert] = useState(() => new LateInsert());
  const insertLater: InsertLater = useCallback((notAdded, panel) => {
    const putIn = lateInsert.begin(editorRef.current, panel);
    return async (what) => {
      const isIn = await putIn(what);
      // The next person to sign in is not told about it.
      if (!isIn && samePerson()) window.alert(notAdded);
      return isIn;
    };
  }, [lateInsert, samePerson]);

  // Image upload & empty-page hint state
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [isEmptyDoc, setIsEmptyDoc] = useState(true);

  // Editor body context menu
  const [ctxMenu, setCtxMenu] = useState<BodyMenu | null>(null);
  const rightDownRef = useRef<EditorState | null>(null);
  const spellReqRef = useRef(0);

  // Ask AI & Link-to-page picker state
  const [aiOpen, setAiOpen] = useState(false);
  const [aiAddedCount, setAiAddedCount] = useState<number | null>(null);
  const [linkPicker, setLinkPicker] = useState<{
    link: (targetPageId: string) => Promise<boolean>;
    coords: { top: number; bottom: number; left: number };
  } | null>(null);
  const isManager = isShareManager(myRole);

  // A guest can reach this page, so it takes no page links and mentions, see editor/refused-links.ts. The server says so when
  // the page goes live, and when it refuses a save.
  const isGuest = guestRole !== undefined;
  const aiOff = useAiOff();
  const [linksRefused, setLinksRefused] = useState(isGuest);
  const linksRefusedRef = useRef(isGuest);
  const onLinksRefused = useCallback((refused: boolean) => {
    linksRefusedRef.current = refused || isGuest;
    setLinksRefused(linksRefusedRef.current);
  }, [isGuest]);

  const pageIndexValue = useMemo(() => {
    const map = new Map<string, PageIndexEntry>();
    for (const p of allPages) {
      map.set(p.id, { id: p.id, title: p.title, icon: p.icon });
    }
    return {
      readOnly: false,
      get: (id: string) => {
        const entry = map.get(id);
        return entry ? { title: entry.title, icon: entry.icon } : undefined;
      },
      open: (id: string) => onOpenPage?.(id),
      listPages: () => Array.from(map.values()),
    };
  }, [allPages, onOpenPage]);

  useEffect(() => {
    if (!typedTitle.waiting) setTitleDraft((field) => fieldAfter(field, title ?? ''));
  }, [title, typedTitle]);

  function sendTypedTitle(closing: boolean): string | null {
    const typed = typedTitle.toSend(title ?? '', { closing });
    if (typed !== null) {
      void onUpdatePage(pageId, { title: typed, expectedTitles: typedTitle.expected }, (error) => typedTitle.failed(typed, error)).then((stored) => {
        if (stored) typedTitle.stored(typed);
      });
    }
    return typed;
  }

  function commitTitle() {
    const typed = sendTypedTitle(false);
    if (typed !== null || !typedTitle.waiting) setTitleDraft(typed ?? sanitizePageTitle(title ?? ''));
  }

  useSaveBeforeLeaving(() => void sendTypedTitle(true));

  // The page's doc block as it is stored now, sanitised (drops non id-only image nodes before they reach the editor).
  const readStored = useCallback(async (): Promise<StoredPage> => {
    const block = (await api.blocks(pageId)).find((b: Block) => b.type === DOC_TYPE);
    return {
      id: block?.id ?? null,
      version: block?.version ?? null,
      doc: block?.content ? sanitizeDoc(JSON.parse(block.content) as JSONContent) : null,
      writtenBy: block?.updatedBy ?? null,
    };
  }, [pageId]);

  // Every live document that arrives comes through here before it is shown. When REST owned the page, words that it has not
  // stored go into the new document, see carryInto. After "start over" from the server it is a new one as well, and it
  // takes the place of the one on screen only when no words of this person are missing from it.
  // - Someone's edit was refused: the page's document lives on, so what is missing is known exactly, and this person's own
  //   edits are put back without a question.
  // - The page was saved over REST, restored or imported: it is another document. When the server had stored everything on
  //   screen before, it is in the page history and there is nothing to ask. Otherwise only the texts can be compared. What
  //   is missing is not put back unasked, because that would undo what somebody else just did.
  const mayShow = useCallback((arrived: Y.Doc, readOnly: boolean): boolean => {
    keptFromLiveRef.current = false;
    trailGoesOnRef.current = false;
    if (restRef.current) {
      if (!conflictRef.current && !hasUnsaved()) return true;
      const carried = readOnly || conflictRef.current ? null : carryInto(arrived, editorRef.current!.state.doc, basesRef.current);
      if (carried === 'too large') {
        tooLargeForRef.current = Y.encodeStateAsUpdate(arrived);
        return false;
      }
      if (carried) {
        trailRef.current = carried;
        trailGoesOnRef.current = true;
        return true;
      }
      restGoesOn();
      if (!readOnly) raiseConflict();
      return false;
    }
    const trail = trailRef.current;
    const onScreen = editorRef.current && liveDocOf(editorRef.current);
    if (!trail || !onScreen || onScreen === arrived || wasStored(onScreen)) return true;
    const missing = missingEdits(arrived, onScreen, linksRefusedRef.current);
    if (missing === 'nothing' || (missing !== 'unsure' && !readOnly)) {
      if (missing !== 'nothing') Y.applyUpdate(arrived, missing);
      trailGoesOnRef.current = true;
      return true;
    }
    keptFromLiveRef.current = trail.takeover(liveJson(arrived)) !== 'stored';
    return !keptFromLiveRef.current;
  }, []);

  // The live connection is lost. The server stores the live edits it has taken before it answers this read, so whatever
  // changes the stored page from now on was done after it.
  const onAway = useCallback(() => {
    const trail = trailRef.current;
    trail?.away();
    readStored().then((stored) => {
      atDropRef.current = stored;
      if (trail) trail.atDrop = stored.doc;
    }, () => {});
  }, [readStored]);

  // REST takes over from live editing with `stored`, the page as it was read just now. The text on screen is kept only
  // when this person typed words that `stored` does not have (see LiveTrail). `away`: the connection was lost before. An
  // earlier state of the screen is then no proof that those words never arrived: somebody else may have removed them.
  // Nobody else has when the page is as it was stored when the connection was lost (`atDrop`), when this person (`self`) is
  // the last who wrote it, or when nothing is stored at all. Otherwise both texts are brought together where that is certain
  // (joined-page.ts), and where it is not, the person chooses. What others change from now on is safe as well: the server
  // stores live edits before a save, so the save is refused, and the same is done then.
  // Two things can come back without a question, as before 2026-12-22: a line that somebody else deleted when that had not
  // reached this browser before the connection was lost, and a line that the same person deleted in another tab meanwhile.
  const takeOver = useCallback((stored: StoredPage, away: boolean, self: string | null) => {
    // Words from before this page was opened again, that the server has not answered for: this editor goes on with them.
    const late = lateWords(pageId);
    const trail = late?.trail ?? trailRef.current;
    const live = editorRef.current && liveDocOf(editorRef.current);
    // That the live document was stored says nothing about late words: another editor of this page may have left them.
    let outcome = trail && (late || !(live && wasStored(live))) ? trail.takeover(stored.doc) : 'stored';
    forgetLateSave(pageId);
    const atDrop = atDropRef.current;
    const unchanged = stored.id === null || stored.writtenBy === self || (stored.id === atDrop?.id && stored.version === atDrop.version);
    const unanswered = late ? late.goOnFrom(stored) : [];
    const removed = late ? !unanswered : away && !(self && unchanged);
    if (outcome === 'mine' && (removed || keptFromLiveRef.current)) outcome = 'conflict';
    // Another page was put in its place, by a restored version or an import: that is not what others wrote on this one.
    const isRestored = late?.isRestored || isRestoredHere(pageId);
    const isAnother = keptFromLiveRef.current || isRestored;
    keptFromLiveRef.current = false;
    let text = trail && outcome !== 'stored' ? trail.latest : null;
    let base: PmNode | null = null;
    if (text && outcome === 'conflict') {
      const page = pageNode(text.type.schema, stored.doc);
      const bases = trail!.steps.slice(0, -1).map(({ doc }) => doc);
      const joined = isAnother ? null : late ? joinedText(bases, text, page) : joinedLive(trail!, stored.doc);
      if (joined) [text, outcome] = [joined, samePage(joined, page) ? 'stored' : 'mine'];
      else if (!isRestored) base = late ? bases[0] : baseToKeep(trail!, stored.doc);
    }
    trailRef.current = null;
    // Comments need the id at once. The version waits for its text, see showStored.
    docBlockId.current = stored.id;
    handedOverRef.current = false;
    freezingForReconnectRef.current = false;
    setReconnectingFromFallback(false);
    restRef.current = {};
    inFlightPersist.current = null;
    const json = (page: PmNode | null) => page && sanitizeDoc(page.toJSON() as JSONContent);
    setRest({ stored, text: outcome === 'stored' ? stored.doc : json(text), outcome, unanswered: unanswered ?? [], base: json(base) });
  }, []);

  const onBeforeCollabConnected = useCallback(async (replaced: boolean): Promise<'ok' | 'reload' | 'abort'> => {
    // Words from before this page was opened again, that the server has not taken in time: the live document must not be
    // shown without them, REST opens the page with them.
    if (!restRef.current && lateWords(pageId)) return 'abort';
    // Replaced: the page got a new live document while this browser was away. It must not be merged into the old one.
    if (!restRef.current) return replaced ? 'reload' : 'ok';
    if (handedOverRef.current) return unansweredKnown();
    // The person still has to choose between two versions, or the text has not reached the editor yet.
    if (conflictRef.current || contentInitialisedRef.current !== editorRef.current) return 'abort';
    // Before anything is frozen: the person can go on typing, and take out what is too much.
    if (tooLargeForRef.current && !fitsInto(tooLargeForRef.current, editorRef.current!.state.doc)) return 'abort';
    tooLargeForRef.current = null;

    // The text on screen is frozen, and a new live document is fetched. Words that are not stored yet go into that one,
    // see mayShow. A save under way is waited for, but one that hangs must not keep the page from going live.
    freezingForReconnectRef.current = true;
    setReconnectingFromFallback(true);
    typeAhead.freeze(editorRef.current!);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    // A tab that is closed meanwhile sends its last words itself, unless the page is too large for that: then they are saved
    // now. The server does that only when nobody else is live on the page: they would have to start over, in the middle of
    // typing. Then the words wait for the live document, as those of a smaller page do.
    const json = editorRef.current!.getJSON();
    if (!outlivesTab(JSON.stringify(sanitizeDoc(json)))) void persistRef.current();
    await Promise.race([inFlightPersist.current, new Promise((resolve) => setTimeout(resolve, SAVE_ANSWER_MS))]);
    // Stays frozen, with its text on screen, until the live document has arrived or REST goes on.
    handedOverRef.current = true;
    return 'reload';
  }, []);

  const collab = useCollab(pageId, true, onBeforeCollabConnected, mayShow, onAway, onLinksRefused);
  liveRef.current = collab;
  const restOwns = !collab.active || collab.fallbackActive;
  // Yjs owns the document once it has arrived, and until REST has read the page to take over from it.
  const collabLive = collab.liveDoc !== null && rest === null;
  collabLiveRef.current = collabLive;
  const pageKnown = collabLive || rest !== null;
  const loading = !readTried && !pageKnown;

  useLayoutEffect(() => {
    const el = titleInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [titleDraft, loading]);

  useEffect(() => {
    if (loading || didAutoFocusTitle.current) return;
    didAutoFocusTitle.current = true;
    if ((title ?? '') === '' && titleInputRef.current) {
      titleInputRef.current.focus();
    }
  }, [loading, title]);

  // Restored in this window. A live page hears of that from the server, as everybody else's does, and asks when words of this
  // person are not on the server (mayShow): those typed while the version was being restored, or that never got there. When
  // that word does not come, the connection hangs, and the page starts over by itself. A page that REST saves is shown anew
  // at once, and so is one that has just lost its connection when everything on it was stored by then.
  const restoredBefore = useRef(restored);
  useEffect(() => {
    if (restored === restoredBefore.current) return;
    restoredBefore.current = restored;
    // The question is there already; or the server's word was here before its answer; or it was another page.
    if (conflictRef.current || !isRestoredHere(pageId)) return;
    const liveOnScreen = () => editorRef.current && liveDocOf(editorRef.current);
    const live = liveOnScreen();
    const atDrop = collab.away.current && atDropRef.current;
    if (!live || (atDrop && trailRef.current?.takeover(atDrop.doc) === 'stored')) onStartOver?.();
    else setTimeout(() => liveOnScreen() === live && collab.startOver(), RESTORED_MS);
  }, [restored, onStartOver, pageId, collab.away, collab.startOver]);

  // Read the page: once when it is opened (comments need its block id), and again whenever REST takes over, because what
  // was read before may be out of date. A read that fails is repeated until it succeeds.
  useEffect(() => {
    if (!restOwns && docBlockId.current) return;
    // REST can read the page again after a lost connection: then the server is within reach, and live editing goes first.
    // It brings together what everybody did meanwhile, and REST can only have one text or the other.
    const read = async (): Promise<StoredPage> => {
      await lateSaveFirst(pageId);
      const stored = await readStored();
      const live = restOwns && trailRef.current && !keptFromLiveRef.current && collab.away.current ? collab.reconnect() : null;
      if (live && (await live)) throw new Error('live again');
      // The live document may be on its way. REST does not wait for it by the clock, but until that try has ended: there is
      // less than a second before the next one.
      const arriving = restOwns ? collab.goingLive.current : null;
      if (!live && !arriving) return stored;
      await arriving;
      return readStored();
    };
    return readUntilLoaded(
      read,
      (stored) => {
        // The next try was quicker than the read.
        if (restOwns && collab.goingLive.current) throw new Error('going live');
        if (restOwns && restRef.current && (!handedOverRef.current || hasUnsaved())) restGoesOn();
        // Whoever has just restored it is the last who wrote it, and not what is on the screen.
        else if (restOwns) takeOver(stored, collab.away.current, isRestoredHere(pageId) ? null : collab.self.current);
        else if (!restRef.current) docBlockId.current = stored.id;
        setReadTried(true);
        setReadFailing(false);
      },
      () => {
        setReadTried(true);
        setReadFailing(true);
      },
    );
  }, [restOwns, collab.goingLive, collab.away, collab.self, collab.reconnect, readStored, takeOver]);

  // The live document is here: REST lets go of the page.
  useEffect(() => {
    if (collab.status !== 'connected') return;
    trailRef.current?.back();
    waitsUntilRef.current = Infinity;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    dirtyLocalRef.current = false;
    handedOverRef.current = false;
    freezingForReconnectRef.current = false;
    restRef.current = null;
    inFlightPersist.current = null;
    setRest(null);
    setReconnectingFromFallback(false);
    if (statusRef.current !== 'saved') {
      statusRef.current = 'idle';
      setStatus('idle');
    }
  }, [collab.status, collab.liveDoc]);

  const editor = useEditor(
    {
      extensions: [
        ...documentExtensions(collabLive),
        BlockSelection,
        CommentAnchor.configure({
          onClickAnchor: (threadId) => onClickCommentAnchorRef.current?.(threadId),
        }),
        ...(collabLive ? collab.extensions : []),
      ],
      content: null,
    editorProps: {
      // Paste/drop of an image file: upload it, then insert an id-only node.
      // Returning true stops ProseMirror's default (which would try to inline
      // a base64 src — exactly what this design forbids). The handlers are
      // synchronous (ProseMirror's contract): they claim the event when an
      // image file is present and let the upload run in the background.
      // They stay the ones of the render that made this editor. In that render `editor` was still the one before it, so
      // they ask `editorRef`.
      handlePaste: (_view, event) => {
        // Guests cannot upload images (the server refuses): let the paste fall through to the default.
        if (guestRole !== undefined) return false;
        const files = event.clipboardData?.files;
        if (files && [...files].some((f) => f.type.startsWith('image/') || isHeicFile(f))) {
          void handleImageFiles(files);
          return true;
        }
        const html = event.clipboardData?.getData('text/html') ?? '';
        if (html) {
          if (/<img\b/i.test(html)) {
            const putIn = insertLater(NOT_ADDED);
            void importRemoteImages(html, pageId)
              .then((result) => putIn(insertPasted(result ?? stripImagesFromHtml(html))))
              .catch(() => putIn(insertPasted(stripImagesFromHtml(html))));
            return true;
          }
          return false;
        }
        if (_view.state.selection.$from.parent.type.name === 'codeBlock') return false;
        const plain = event.clipboardData?.getData('text/plain') ?? '';
        if (!looksLikeMarkdown(plain)) return false;
        const clean = sanitizeDoc(markdownToTiptapDoc(plain).doc);
        if (!clean || !clean.content?.length || !editorRef.current) return false;
        editorRef.current.chain().focus().command(insertPasted(clean.content)).run();
        return true;
      },
      handleDrop: (_view, event) => {
        if (guestRole !== undefined) return false;
        const files = event.dataTransfer?.files;
        if (!files || ![...files].some((f) => f.type.startsWith('image/') || isHeicFile(f))) {
          return false;
        }
        void handleImageFiles(files);
        return true;
      },
    },
    onUpdate: ({ editor: e, transaction }) => {
      // setEditable reports an update too, without any change.
      if (!transaction.docChanged) return;
      // Yjs owns persistence (server materialisation) while live: never REST-save.
      if (collabLiveRef.current || freezingForReconnectRef.current) return;
      // Never persist an editor whose content has not been initialised from the REST doc.
      if (contentInitialisedRef.current !== e) return;
      if (conflictRef.current) return keptRef.current.changed();
      dirtyLocalRef.current = true;
      if (statusRef.current !== 'retrying') {
        statusRef.current = 'saving';
        setStatus('saving');
      }
      scheduleSave(Math.max(AUTOSAVE_MS, saveNotBefore.current - Date.now()));
    },
  },
  [pageId, collabLive ? collab.liveDoc : null],
  );
  editorRef.current = editor;

  // Resolve imageId -> object URL for every image node in the editor DOM.
  useImageHydration(editor, null);

  // Slash menu + empty-doc tracking: detect a "/query" line on update/selection change,
  // and keep isEmptyDoc in sync on every transaction (including initial setContent).
  const [slash, setSlash] = useState<SlashState | null>(null);
  useEffect(() => {
    if (!editor) return;
    const check = () => setSlash(getSlashState(editor, isGuest, linksRefused, aiOff));
    const checkEmpty = () => setIsEmptyDoc(editor.isEmpty);
    check();
    // Initial state is decided from the doc JSON, independent of when the first (collab) transaction fired.
    setIsEmptyDoc(editor.isEmpty || isDocJsonEmpty(editor.getJSON()));
    editor.on('update', check);
    editor.on('selectionUpdate', check);
    editor.on('transaction', checkEmpty);
    return () => {
      editor.off('update', check);
      editor.off('selectionUpdate', check);
      editor.off('transaction', checkEmpty);
    };
  }, [editor, isGuest, linksRefused, aiOff]);

  // Before anything can be typed or pasted into a new editor. A list that is open for "@" or "Link to page" closes.
  useLayoutEffect(() => {
    if (!editor || editor.storage.storable.linksRefused === linksRefused) return;
    editor.storage.storable.linksRefused = linksRefused;
    editor.view.dispatch(editor.state.tr);
    setLinkPicker(null);
  }, [editor, linksRefused]);

  // Sync anchored comment threads and flash state into the ProseMirror decoration plugin (never alters doc).
  useEffect(() => {
    if (!editor || loading) return;
    const tr = editor.state.tr.setMeta(commentAnchorPluginKey, {
      threads: commentThreads ?? [],
      docBlockId: docBlockId.current,
      flashingThreadId: flashingCommentId ?? null,
    });
    editor.view.dispatch(tr);
  }, [editor, loading, commentThreads, flashingCommentId]);

  // Report unmatched anchor thread IDs whenever the plugin state updates.
  useEffect(() => {
    if (!editor) return;
    let lastKey = '';
    const report = () => {
      const state = commentAnchorPluginKey.getState(editor.state);
      if (!state) return;
      const key = [...state.unmatchedIds].sort().join(',');
      if (key !== lastKey) {
        lastKey = key;
        onUnmatchedCommentIdsRef.current?.(new Set(state.unmatchedIds));
      }
    };
    report();
    editor.on('transaction', report);
    return () => {
      editor.off('transaction', report);
    };
  }, [editor]);

  // Scroll to and flash an anchored comment highlight when requested from the comments panel.
  useEffect(() => {
    if (!editor || !flashingCommentId) return;
    const el = editor.view.dom.querySelector<HTMLElement>(
      `[data-comment-id="${CSS.escape(flashingCommentId)}"]`,
    );
    if (!el) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
  }, [editor, flashingCommentId]);

  // Handle "Comment" button from BubbleToolbar: resolve doc block ID and open comment composer with anchor.
  useEffect(() => {
    const onStart = (ev: Event) => {
      const detail = (ev as CustomEvent<{ quote?: string }>).detail;
      const quote = detail?.quote;
      if (!quote) return;
      void (async () => {
        let blockId = docBlockId.current;
        if (!blockId) {
          const blocks = await api.blocks(pageId).catch(() => [] as Block[]);
          const doc = blocks.find((b) => b.type === DOC_TYPE);
          if (doc) {
            blockId = doc.id;
            if (collabLiveRef.current) docBlockId.current = doc.id;
          }
        }
        const e = editorRef.current;
        if (!blockId && e && (collabLiveRef.current || contentInitialisedRef.current === e)) {
          await persistRef.current({ interrupts: true });
          blockId = docBlockId.current;
        }
        if (blockId) {
          onStartAnchorCommentRef.current?.({ quote, blockId });
        }
      })();
    };
    window.addEventListener('jotbury:start-anchor-comment', onStart);
    return () => window.removeEventListener('jotbury:start-anchor-comment', onStart);
  }, [pageId]);

  function openImagePicker() {
    fileInputRef.current?.click();
  }

  /** For the page that is chosen or made next. `typed`: the "/" and the query, which the link takes the place of. */
  function linkLater(typed: string): (targetPageId: string) => Promise<boolean> {
    const putIn = lateInsert.begin(editorRef.current, '.page-picker');
    return (targetPageId) => putIn(insertFor(typed, { type: 'pageLink', attrs: { pageId: targetPageId } }));
  }

  // The selection toolbar asks for Ask AI and the image picker through events on this editor's own element.
  useEffect(() => {
    if (!editor || guestRole !== undefined) return;
    const dom = editor.view.dom;
    const onAskAi = () => setAiOpen(true);
    const onPickImage = () => openImagePicker();
    dom.addEventListener('jotbury:ask-ai', onAskAi);
    dom.addEventListener('jotbury:pick-image', onPickImage);
    return () => {
      dom.removeEventListener('jotbury:ask-ai', onAskAi);
      dom.removeEventListener('jotbury:pick-image', onPickImage);
    };
  }, [editor, guestRole]);

  async function createAndLinkSubPage(typed = '') {
    if (!editor || !onCreateSubPage) return;
    const link = linkLater(typed);
    const created = await onCreateSubPage();
    if (!created) return;
    await link(created.id);
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (
      !collabLiveRef.current &&
      contentInitialisedRef.current === editor &&
      shouldSaveDoc('flush', editor.getJSON(), lastPersistedJsonRef.current)
    ) {
      await persist();
    }
    onOpenPage?.(created.id);
  }

  function selectSlashItem(item: SlashItem) {
    if (!editor || !slash) return;
    const range = { from: slash.from, to: slash.to };
    const typed = editor.state.doc.textBetween(slash.from, slash.to);
    const coords = slash.coords;
    setSlash(null);

    if (item.id === 'askAi') {
      editor.chain().focus().deleteRange(range).run();
      setAiOpen(true);
      return;
    }
    if (item.id === 'image') {
      editor.chain().focus().deleteRange(range).run();
      openImagePicker();
      return;
    }
    if (item.id === 'page') {
      void createAndLinkSubPage(typed);
      return;
    }
    if (item.id === 'pageLink') {
      setLinkPicker({ link: linkLater(typed), coords });
      return;
    }

    // Delete the "/query" text and transform/insert in a single transaction.
    editor.chain().focus().deleteRange(range).run();
    item.run(editor);
  }

  async function handleImageFiles(files: FileList | null, before: Command = () => true): Promise<boolean> {
    if (!editorRef.current || !files) return false;
    const image = Array.from(files).find((f) => f.type.startsWith('image/') || isHeicFile(f));
    if (!image) return false;
    const putIn = insertLater(NOT_ADDED);
    setUploadingImage(true);
    try {
      // Convert HEIC/HEIF photos to JPEG in the browser before downscaling/upload.
      const converted = await convertHeicIfNeeded(image);
      // Shrink large photos in the browser before upload — a multi-MB iPhone image would
      // otherwise land on disk at full resolution. downscaleImage is a no-op for small
      // images and falls back to the original if it can't decode, so this never blocks.
      const toUpload = await downscaleImage(converted);
      const res = await api.uploadImage(pageId, toUpload);
      const alt = image.name.replace(/\.[^.]+$/, '');
      return await putIn(({ chain }) => chain().command(before).setImage({ imageId: res.id, alt: alt || null }).run());
    } catch (e) {
      if (e instanceof HeicConvertError) {
        window.alert('Could not convert that HEIC photo. Try exporting it as a JPEG.');
        return false;
      }
      let msg = NOT_ADDED;
      if (e instanceof ApiError) {
        if (e.status === 413) msg = 'That image is too large (over 25 MB, or still over 10 MB after shrinking).';
        else if (e.status === 415) msg = 'Only JPEG, PNG, GIF or WebP images can be added.';
        else if (e.status === 503) msg = 'The server is busy processing images. Please try again in a moment.';
        else if (e.status === 507) msg = 'Image storage is full. Try again later or use a smaller image.';
      }
      window.alert(msg);
      return false;
    } finally {
      setUploadingImage(false);
    }
  }
  // Remember what the live editor shows, so that REST can take over without losing words or saving old ones. Only an
  // editor that is bound to the arrived document counts: never one that is being replaced or was just created empty.
  useEffect(() => {
    if (!editor || !collabLive || liveDocOf(editor) !== collab.liveDoc) return;
    const trail = (trailGoesOnRef.current && trailRef.current) || new LiveTrail(editor.state.doc);
    if (trailGoesOnRef.current) {
      // What it brings along is sent only now.
      trail.away();
      trail.back();
    }
    trailGoesOnRef.current = false;
    if (trail.latest !== editor.state.doc) trail.record(editor.state.doc, false);
    trailRef.current = trail;
    const record = ({ transaction }: { transaction: Transaction }) => {
      // Not transaction.doc: that is without what other plugins added to it, such as the link on a typed address.
      if (editor.state.doc !== trail.latest) trail.record(editor.state.doc, madeHere(transaction));
    };
    editor.on('transaction', record);
    return () => {
      editor.off('transaction', record);
    };
  }, [editor, collabLive, collab.liveDoc]);

  /**
   * Shows a stored page, or the `text` that goes on from it, in an editor that REST saves. The only place that takes over
   * the version of a page somebody else may have written: a version without its text would let the next save overwrite
   * that text unasked.
   */
  function showStored(target: NonNullable<typeof editor>, stored: StoredPage, text = stored.doc) {
    goOnFrom(stored);
    showText(target, text ?? EMPTY_PAGE);
    contentInitialisedRef.current = target;
    const loaded = sanitizeDoc(target.getJSON());
    lastPersistedJsonRef.current = loaded ? JSON.stringify(loaded) : null;
  }

  /** Saves go on from this stored page, whatever is on screen. */
  function goOnFrom(stored: StoredPage) {
    docBlockId.current = stored.id;
    docVersion.current = stored.version;
    basesRef.current = [stored.doc];
    // The page has changed: what was too large for the old one is measured again.
    tooLargeForRef.current = null;
  }

  // REST took over: its editor starts with the stored page, or with the text that was on screen when that has words the
  // stored page does not have. Those are saved now, or the person chooses when someone else changed the page as well.
  // Every takeover makes a new `rest`, also one that comes after a failed handing back, in the same editor.
  useEffect(() => {
    if (!editor || !rest || liveDocOf(editor)) return;
    showStored(editor, rest.stored, rest.text);
    if (rest.outcome === 'stored') return;
    // The late save of these words may still get through.
    basesRef.current = [rest.stored.doc, ...rest.unanswered];
    lastPersistedJsonRef.current = null;
    dirtyLocalRef.current = true;
    if (rest.outcome === 'mine') {
      statusRef.current = 'saving';
      setStatus('saving');
      void persistRef.current();
    } else {
      raiseConflict(rest.base);
    }
  }, [editor, rest]);

  // A live page that is about to get its new document is frozen, and still takes in what arrives.
  const takesMoreRef = useRef(false);
  takesMoreRef.current = !!editor && collabLive && collab.renewing && collab.status === 'connected' && liveDocOf(editor) === collab.liveDoc;

  /**
   * This person may only read the page now, and the last words may have reached the server too late. The server stores what
   * it has taken before it answers this read. Nearly always that is everything, and nobody notices anything. If not, the
   * person is asked, as for all words that are missing from a new document, see mayShow. Not while the page is only
   * locked: then they stand on the screen, and the server takes them once it is unlocked.
   */
  lookForLastWordsRef.current = async () => {
    const trail = trailRef.current;
    if (!trail?.isEdited) return;
    const [has, locked] = await Promise.all([
      readStored().then((stored) => trail.takeover(stored.doc) === 'stored', () => false),
      api.getPage(pageId).then((page) => page.locked === true, () => false),
    ]);
    if (!has && !locked && !leftRef.current && trailRef.current === trail) collab.startOver();
  };

  // One effect computes editability from every input: collab read-only (the server drops our updates),
  // disconnected live editor (frozen immediately with "Reconnecting…"), fallback-to-live reconnect freeze,
  // and a page whose text has not arrived yet. What is typed while the body is only frozen waits in `typeAhead`.
  useEffect(() => {
    if (!editor) return;
    const mayWrite = (!collab.readOnly || collab.renewing) && (guestRole === undefined || guestRole === 'editor');
    let current: boolean; // the text on screen is the page as it is now
    if (reconnectingFromFallback) current = false;
    else if (collabLive) current = !collab.renewing && collab.status === 'connected' && liveDocOf(editor) === collab.liveDoc;
    else current = contentInitialisedRef.current === editor;
    lateInsert.shown(mayWrite && current ? editor : null, mayWrite);
    if (mayWrite && !current) typeAhead.freeze(editor);
    else if (editor.isEditable !== mayWrite) {
      editor.setEditable(mayWrite);
      if (collabLive && !mayWrite) void lookForLastWordsRef.current();
    }
    if (current) typeAhead.release(editor);
    else if (takesMoreRef.current) typeAhead.arrived();
  }, [editor, collab.readOnly, collab.renewing, collab.status, collab.liveDoc, collabLive, rest, reconnectingFromFallback, guestRole]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => typeAhead.key(e);
    const onMouseDown = (e: MouseEvent) => typeAhead.press(e);
    const onMenu = () => typeAhead.forgetPress();
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('contextmenu', onMenu, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('contextmenu', onMenu, true);
    };
  }, [typeAhead]);
  // Before the live connection and the last save over REST end: those are ordinary effects.
  // When the tab is closed, live editing sends what is in the text and lets go of its connection. A window calls its
  // listeners in the order in which they were added, so these have to be there first.
  useLayoutEffect(() => {
    const events = ['beforeunload', 'pagehide'];
    const leave = () => {
      typeAhead.leave();
      if (takesMoreRef.current) typeAhead.putIn();
    };
    for (const event of events) window.addEventListener(event, leave);
    return () => {
      for (const event of events) window.removeEventListener(event, leave);
      typeAhead.leave();
      // What REST saves goes with its last save.
      if (restRef.current || !samePerson()) return;
      const words = typeAhead.takeAlong(beforeLettersRef.current);
      if (words) keepLetters(pageId, words, readStored);
    };
  }, [typeAhead]);

  /** Whether the REST editor holds words that are not known to be stored. */
  function hasUnsaved(): boolean {
    const e = editorRef.current;
    return !!e && contentInitialisedRef.current === e && shouldSaveDoc('reconnect-snapshot', e.getJSON(), lastPersistedJsonRef.current);
  }

  /**
   * The live document is about to arrive, and it has no version. While a save has no answer, its text alone does not tell
   * whether that save never arrived, or somebody else has taken the words out again. So the stored page is read first.
   */
  async function unansweredKnown(): Promise<'ok' | 'abort'> {
    const answered = () => basesRef.current.length < 2;
    if (answered() || !hasUnsaved()) return 'ok';
    const noAnswer = new Promise<null>((resolve) => setTimeout(() => resolve(null), SAVE_ANSWER_MS));
    const stored = await Promise.race([readStored().catch(() => null), noAnswer]);
    if (answered()) return 'ok';
    if (!stored) {
      restGoesOn();
      return 'abort';
    }
    const what = sinceThen(stored);
    if (what === 'changed') {
      restGoesOn();
      raiseConflict();
      return 'abort';
    }
    if (what === 'saved') goOnAfter(stored);
    return 'ok';
  }

  /** The page did not go live: its REST editor goes on where it was, and saves what waits. */
  function restGoesOn() {
    if (!handedOverRef.current) return;
    handedOverRef.current = false;
    freezingForReconnectRef.current = false;
    setReconnectingFromFallback(false);
    scheduleSave(0);
  }

  /** Saves what the REST editor holds after `delayMs`; a later call replaces an earlier one. */
  function scheduleSave(delayMs: number) {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      const e = editorRef.current;
      if (!e || contentInitialisedRef.current !== e || freezingForReconnectRef.current || conflictRef.current) return;
      if (!shouldSaveDoc('autosave', e.getJSON(), lastPersistedJsonRef.current)) {
        // Nothing changed since load/last save (normalisation noise): never overwrite newer server content.
        dirtyLocalRef.current = false;
        statusRef.current = 'saved';
        setStatus('saved');
        return;
      }
      void persistRef.current();
    }, delayMs);
  }

  /** What was typed into the frozen REST text goes in now, to be saved with it. Only when that text is the stored page. */
  function putHeldLettersIn(): void {
    if (contentInitialisedRef.current === editorRef.current) typeAhead.putIn();
  }

  /**
   * Letters that the server has not said it has, and that cannot wait for the page's new document any more: it puts the text
   * with them into the history of the page, under this person's name, and never on the page.
   */
  async function keepHeldLetters(closing: boolean): Promise<void> {
    if (restRef.current || !(typeAhead.holdsLetters() || beforeLettersRef.current) || !samePerson() || !docBlockId.current) return;
    typeAhead.putIn();
    if (typeAhead.holdsLetters()) return; // there is no text yet that they could go into
    const words = JSON.stringify(sanitizeDoc(editorRef.current!.getJSON()));
    if (!closing || outlivesTab(words)) await api.keepText(docBlockId.current, words, randomUuid(), closing).catch(() => {});
  }

  /** Sends what the REST editor holds and the server has not taken. Null when there is nothing to send. */
  function lastSave(): Save | null {
    const owner = restRef.current;
    // While the person has to choose between two versions, a save would only be refused.
    if (!owner || conflictRef.current) return null;
    putHeldLettersIn();
    if (!hasUnsaved()) return null;
    const { state } = editorRef.current!;
    let clean = sanitizeDoc(state.doc.toJSON());
    let content = JSON.stringify(clean);
    const before = inFlightPersist.current;
    return async (closing, wanted) => {
      // One save at a time, see persist. The tab that goes cannot wait: when the save under way got through, this one is
      // refused, and what was typed after that one is lost.
      if (!closing) await before;
      if (!samePerson() || !wanted() || lastPersistedJsonRef.current === content) return;
      // Browsers let a request of up to 64 KB outlive the page. A first save of a page that has text by now is refused.
      const opts = { keepalive: closing };
      const sendIt = () => send(clean, opts, () => samePerson() && wanted());
      const saved = await sendIt().catch((error) => {
        if (!isLinksRefusal(error)) throw error;
        clean = sanitizeDoc(withoutLinks(state.tr).doc.toJSON());
        content = JSON.stringify(clean);
        return sendIt();
      });
      if (restRef.current === owner && !freezingForReconnectRef.current) storedNow(saved, clean, content);
    };
  }

  // Leaving the page: the words that REST has not stored yet are sent until it has, also those that wait for the live
  // document while the page is handed back. When somebody else has changed the page, or this person has restored an earlier
  // version of it, they are refused, and wait for the person to open the page again.
  useEffect(() => {
    const closing = (e: PageTransitionEvent) => {
      const sent = lastSave()?.(true, () => true).then(() => {}, () => {});
      // The browser may keep the page and show it again: its next save then waits for this one, whose late answer would
      // otherwise bring the page back to an older version.
      if (sent) inFlightPersist.current = sent;
      keptRef.current.closing();
      // A page that the browser may show again goes on with its letters itself.
      if (!e.persisted) void keepHeldLetters(true);
    };
    window.addEventListener('pagehide', closing);
    return () => {
      window.removeEventListener('pagehide', closing);
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = null;
      leftRef.current = true;
      lateInsert.shown(null, false);
      keptRef.current.left();
      const save = lastSave();
      if (!save || !samePerson()) return;
      const words = editorRef.current!.state.doc;
      const goOnFrom = (stored: StoredPage) => {
        const what = sinceThen(stored);
        // Of the saves that were sent on top of one version only one can get through.
        return what === 'changed' ? null : what === 'saved' ? [] : basesRef.current.slice(1);
      };
      // With the texts that were sent after the page was left as well: somebody else may have taken these out again.
      keepSaving(pageId, save, { get trail() { return restTrail(words, basesRef.current); }, goOnFrom, isRestored: isRestoredHere(pageId) });
    };
  }, []);

  // Words that wait because somebody else is live (see `persist`) are not on the page, and what is sent when the tab goes is
  // refused as soon as the others have typed. So they are sent now, whoever has to start over for it, and the browser asks.
  // Whoever stays has them on the page a moment later. When the page is about to go live they go with it.
  useSendAndAskBeforeLeaving(() => {
    if (!restRef.current || conflictRef.current || waitsUntilRef.current === Infinity || !hasUnsaved()) return false;
    void persistRef.current({ interrupts: !freezingForReconnectRef.current });
    return true;
  });

  // "Log out": live edits are on their way to the server already, and a read of the page shows whether they are there.
  useSaveBeforeSignOut(async () => {
    if (restRef.current) {
      putHeldLettersIn();
      if (conflictRef.current) await keptRef.current.now();
      else if (hasUnsaved()) await persistRef.current({ interrupts: true });
      return;
    }
    // A live page that is frozen for a moment: the letters come into its document once it goes on. The old one takes them only
    // when the new one is long in coming: it can be closed at any moment, and then nobody reads any more what is sent to it.
    const lastChance = Date.now() + SIGN_OUT_WAIT_MS - LAST_CHANCE_MS;
    while (!leftRef.current && typeAhead.holdsLetters()) {
      if (Date.now() >= lastChance) {
        if (takesMoreRef.current) typeAhead.putIn();
        else await keepHeldLetters(false);
      }
      await new Promise((resolve) => setTimeout(resolve, SIGN_OUT_READ_MS));
    }
    const trail = trailRef.current;
    if (!trail || trail.takeover(null) === 'stored') return; // this person did not type here
    while (!leftRef.current && trail.takeover((await readStored()).doc) !== 'stored') {
      await new Promise((resolve) => setTimeout(resolve, SIGN_OUT_READ_MS));
    }
  });

  function newKeptWords(): KeptWords {
    const send = async (content: string, as: string, closing: boolean) =>
      samePerson() && docBlockId.current ? api.keepText(docBlockId.current, content, as, closing) : 'never';
    return new KeptWords(randomUuid(), send, outlivesTab);
  }

  /** One save. The server refuses it when the page is not the one any more that this text goes on from. */
  async function send(clean: JSONContent | null, opts: SaveOptions, stillWanted: () => boolean): Promise<Block> {
    const content = JSON.stringify(clean);
    const { as: keepAs, used: keptBefore } = keptRef.current;
    // Without an answer the page may hold this text. The next try of the same words does not count again.
    const before = basesRef.current;
    const [known, ...unanswered] = before;
    if (JSON.stringify(unanswered.at(-1)) === content) unanswered.pop();
    const withThis = (basesRef.current = [known, ...unanswered.slice(1 - UNANSWERED_SAVES), clean]);
    try {
      return await (docBlockId.current && docVersion.current !== null
        ? api.updateBlock(docBlockId.current, content, docVersion.current, { ...opts, keepAs, keptBefore })
        : api.createBlock(pageId, DOC_TYPE, content, { ...opts, keepAs, keptBefore }));
    } catch (error) {
      // Certainly not stored. An earlier try of the same words that had no answer still may be, and so may a later one.
      if ((othersAreLive(error) || pageHasChanged(error)) && basesRef.current === withThis) basesRef.current = before;
      if (textKept(error)) keptRef.current.has(content);
      if (opts.keepalive || !pageHasChanged(error)) throw error;
      const stored = await readStored();
      if (!stillWanted() || sinceThen(stored) !== 'saved') throw error;
      goOnAfter(stored);
      return send(clean, opts, stillWanted);
    }
  }

  /** What became of the page since this editor last read or saved it. */
  function sinceThen(stored: StoredPage): Since {
    return since({ id: docBlockId.current, version: docVersion.current }, basesRef.current.slice(1), stored, editorRef.current!.schema);
  }

  /** An unanswered save of this editor got through, and the next one goes on from there. The others never will any more. */
  function goOnAfter(stored: StoredPage): void {
    docBlockId.current = stored.id;
    docVersion.current = stored.version;
    basesRef.current = [stored.doc];
  }

  /** REST has stored `clean`, and the next save goes on from there. */
  function storedNow(saved: Block, clean: JSONContent | null, content: string): void {
    docBlockId.current = saved.id;
    docVersion.current = saved.version;
    basesRef.current = [clean];
    keptRef.current = newKeptWords();
    lastPersistedJsonRef.current = content;
    waitsUntilRef.current = Infinity;
    dirtyLocalRef.current = hasUnsaved();
    saveFailures.current = 0;
    saveNotBefore.current = 0;
    statusRef.current = 'saved';
    setStatus('saved');
    onSaved?.();
  }

  /** The server has refused the page because of the links in it: they go, and the words stay. False when there is none. */
  function takeLinksOut(): boolean {
    onLinksRefused(true);
    const { state, view } = editorRef.current!;
    const without = withoutLinks(state.tr.setMeta('addToHistory', false)); // nor does undo bring them back
    if (without.docChanged) view.dispatch(without);
    return without.docChanged;
  }

  function saveRefused(): void {
    statusRef.current = 'refused';
    setStatus('refused');
  }

  /**
   * A save was refused with `error`, because others have changed the page. True when that is on the screen now together with
   * the words of this person, which are to be sent once more. Otherwise the person is asked, or it is tried again later.
   */
  async function goesOnTogether(owner: object, error: unknown, { keepsMine = false, joins = 0 }: Persisting): Promise<boolean> {
    if (joins === MOST_JOINS) {
      if (keepsMine) raiseConflict();
      else saveLater(error);
      return false;
    }
    // People type in a beat. Without a pause of another length each time, every try could meet their next letter.
    await new Promise((resolve) => setTimeout(resolve, joins && Math.random() * BEAT_MS));
    const stored = await readStored().catch(() => null);
    // The page is gone, or live editing has these words by now.
    if (restRef.current !== owner || leftRef.current || handedOverRef.current) return false;
    // In the middle of a letter nothing is put into the text.
    if (!stored || editorRef.current!.view.composing) saveLater(error);
    else if (takeIn(editorRef.current!, stored, keepsMine)) return true;
    else raiseConflict();
    return false;
  }

  /**
   * Brings the text on screen and the page as others have changed it together: it is shown, and saves go on from `stored`.
   * False when that is not certain: nothing is touched, and the person has to choose. `keepsMine`: they have.
   */
  function takeIn(target: Editor, stored: StoredPage, keepsMine: boolean): boolean {
    if (sinceThen(stored) === 'saved') {
      goOnAfter(stored);
      return true;
    }
    // Restored in this window: another page, which has nothing to do with what was typed.
    if (isRestoredHere(pageId) && !keepsMine) return false;
    const [page, ...bases] = [stored.doc, ...basesRef.current].map((text) => pageNode(target.schema, text));
    const mine = target.state.doc;
    const joined = keepsMine ? mineKept(bases[0], mine, page) : joinedText(bases, mine, page);
    if (!joined) return false;
    goOnFrom(stored);
    showChange(target, joined);
    const isStored = samePage(joined, page);
    lastPersistedJsonRef.current = isStored ? JSON.stringify(sanitizeDoc(target.getJSON())) : null;
    dirtyLocalRef.current = !isStored;
    if (isStored) {
      statusRef.current = 'saved';
      setStatus('saved');
    }
    return true;
  }

  /** The words stay on screen, the person is told, and the save is tried again. */
  function saveLater(error: unknown): void {
    saveFailures.current += 1;
    const delayMs = retryDelayMs(saveFailures.current, error);
    saveNotBefore.current = Date.now() + delayMs;
    triesAgain(delayMs);
  }

  function triesAgain(delayMs: number): void {
    statusRef.current = 'retrying';
    setStatus('retrying');
    scheduleSave(delayMs);
  }

  async function persist(how: Persisting = {}): Promise<void> {
    const before = inFlightPersist.current;
    // Null while the page is live: then only a comment calls this, on a page that is not stored yet and needs an id.
    const owner = restRef.current;
    let onceMore = false;
    const run = (async (): Promise<void> => {
      // One save at a time: a second one would be sent with a version the first is about to replace.
      await before;
      if (conflictRef.current || restRef.current !== owner || !samePerson()) return;
      let clean: JSONContent | null = null;
      try {
        // Only now: the save before this one may have brought in what others wrote. A text from before that would remove it.
        // Sanitise before save: only id-only image nodes may persist.
        clean = sanitizeDoc(editorRef.current!.getJSON());
        if (!clean) return;
        const content = JSON.stringify(clean);
        // Nothing to save, or the save that was under way had it.
        if (content === lastPersistedJsonRef.current) return;
        // The same again gets the same answer. This is asked for whenever the page did not go live after all.
        if (owner && content === refusedRef.current) return saveRefused();

        // The server overwrites whatever is there when a save has no version, so there is never one without.
        if (docVersion.current === null) {
          const stored = await readStored();
          if (restRef.current !== owner || !samePerson()) return;
          if (owner && sinceThen(stored) === 'saved') goOnAfter(stored);
          else if (stored.id) {
            // The page had no text when it was read, and now it has: someone else wrote it. Live editing has it already.
            docBlockId.current = stored.id;
            onceMore = owner !== null && (await goesOnTogether(owner, null, how));
            return;
          }
        }

        // Others who are live on the page would have to start over, in the middle of typing. So the words wait for the page to go
        // live again, with them, but not for ever. Not when it is about to: then they go with it in any case. And all of them
        // start over anyway when a version is being restored here.
        const startsOver = !owner || how.interrupts || isRestoredHere(pageId) || (!freezingForReconnectRef.current && Date.now() >= waitsUntilRef.current);
        const saved = await send(clean, { keepalive: false, onlyIfAlone: !startsOver }, () => owner !== null && restRef.current === owner && samePerson());
        // Live editing has the page by now, or REST has read it anew.
        if (restRef.current !== owner) return;
        storedNow(saved, clean, content);
      } catch (e) {
        if (!owner || restRef.current !== owner || leftRef.current) return;
        if (pageHasChanged(e)) return void (onceMore = await goesOnTogether(owner, e, how));
        if (othersAreLive(e)) {
          waitsUntilRef.current = Math.min(waitsUntilRef.current, Date.now() + OTHERS_WAIT_MS);
          return triesAgain(Math.min(OTHERS_LEFT_MS, waitsUntilRef.current - Date.now()));
        }
        if (e instanceof ApiError && (e.status === 400 || e.status === 413)) {
          // Refused for what it contains (too large, above all): the same again gets the same answer. The next change
          // is sent. The page cannot hold this text, so it is no base.
          basesRef.current = basesRef.current.filter((base) => base !== clean);
          if (isLinksRefusal(e) && takeLinksOut()) return void (onceMore = true);
          refusedRef.current = JSON.stringify(clean);
          return saveRefused();
        }
        saveLater(e);
      }
    })();
    inFlightPersist.current = run;
    try {
      await run;
    } finally {
      if (inFlightPersist.current === run) {
        inFlightPersist.current = null;
      }
    }
    if (onceMore) await persist({ ...how, joins: (how.joins ?? 0) + 1 });
  }
  persistRef.current = persist;

  /**
   * The stored page has changes that this editor never showed, and that cannot be brought together with its text for certain:
   * nothing more is saved until the person has chosen. `base`: the page that both go on from, null when nobody knows, or when
   * the stored page is another one, restored here: then "Keep mine" is the whole page on screen.
   */
  function raiseConflict(base: JSONContent | null = isRestoredHere(pageId) ? null : basesRef.current[0] ?? EMPTY_PAGE) {
    keepFromRef.current = base;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    conflictRef.current = true;
    setConflict({ busy: false, error: null });
    statusRef.current = 'idle';
    setStatus('idle');
    keptRef.current.open(() => JSON.stringify(sanitizeDoc(editorRef.current!.getJSON())));
  }

  async function handleLoadTheirVersion() {
    setConflict((c) => (c ? { ...c, busy: true, error: null } : c));
    try {
      const stored = await readStored();
      keptRef.current.left();
      keptRef.current = newKeptWords();
      if (editor) showStored(editor, stored);
      dirtyLocalRef.current = false;
      conflictRef.current = false;
      setConflict(null);
      statusRef.current = 'saved';
      setStatus('saved');
      collab.startAfresh();
    } catch {
      setConflict((c) => (c ? { ...c, busy: false, error: 'Could not load the latest version.' } : c));
    }
  }

  // The person has seen the question: of every block that both changed theirs stays, and all others are left as they are stored
  // now. What goes is in the page history. From there on it is a save like any other: if it fails it is tried again. When
  // somebody changes the page once more meanwhile, it is worked out again, and only if that goes on the person is asked again.
  async function handleKeepMine() {
    if (!editor) return;
    setConflict((c) => (c ? { ...c, busy: true, error: null } : c));
    try {
      const stored = await readStored();
      const [base, page] = [keepFromRef.current, stored.doc].map((text) => pageNode(editor.schema, text));
      const kept = keepFromRef.current && mineKept(base, editor.state.doc, page);
      goOnFrom(stored);
      if (kept) showChange(editor, kept);
      keptRef.current.answered();
      lastPersistedJsonRef.current = null;
      dirtyLocalRef.current = true;
      conflictRef.current = false;
      setConflict(null);
      statusRef.current = 'saving';
      setStatus('saving');
      // First the page, then live editing: a page that goes live in between would have to ask once more.
      void persist({ interrupts: true, keepsMine: true }).then(collab.startAfresh);
    } catch {
      setConflict((c) => (c ? { ...c, busy: false, error: 'Could not save your version.' } : c));
    }
  }

  // Remote change detection: poll every 30 s while the tab is visible (and on tab return,
  // floored at 15 s) to silently reload clean editors or raise the conflict banner.
  useEffect(() => {
    const POLL_INTERVAL_MS = 30_000;
    const MIN_POLL_GAP_MS = 15_000;
    let active = true;
    let stopped = false;
    let inFlight = false;
    let lastPollAt = 0;

    function stopPolling() {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    }

    async function checkVersion() {
      if (!active || stopped || inFlight || document.hidden || conflictRef.current) return;
      // Only while REST owns the page; never push REST content into a collab-bound editor, or one that was not filled yet.
      if (!editor || contentInitialisedRef.current !== editor) return;
      const blockId = docBlockId.current;
      const localVersion = docVersion.current;
      if (!blockId || localVersion === null) return;
      const now = Date.now();
      if (now - lastPollAt < MIN_POLL_GAP_MS) return;
      lastPollAt = now;
      inFlight = true;
      try {
        // A save that is under way says itself whether the page has changed, unless it never gets an answer.
        const save = inFlightPersist.current;
        await Promise.race([save, new Promise((resolve) => setTimeout(resolve, SAVE_ANSWER_MS))]);
        const latest = await api.getBlockVersion(blockId);
        const isNews = (version: number | null) =>
          active && !stopped && !conflictRef.current && [null, save].includes(inFlightPersist.current) && docBlockId.current === blockId && (version ?? 0) > (docVersion.current ?? localVersion);
        if (!isNews(latest.version)) return;

        const stored = await readStored();
        // In the middle of a letter nothing is put into the text. The next save, or the next look, does it.
        if (!isNews(stored.version) || editor.view.composing) return;
        if (!dirtyLocalRef.current) showStored(editor, stored);
        else if (!takeIn(editor, stored, false)) raiseConflict();
      } catch (e) {
        if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 404)) {
          stopPolling();
        }
      } finally {
        inFlight = false;
      }
    }

    function onVisibility() {
      if (!document.hidden) {
        void checkVersion();
      }
    }

    const timer = setInterval(() => void checkVersion(), POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pageId, editor]);

  /** What the menu was opened on, or null when that may not be changed: the page may only be read, or it has gone over to live
   *  editing, or away from it, and has another editor by now. The one before is not editable any more. */
  const menuOn = () => (ctxMenu?.on?.editor.isEditable ? ctxMenu.on : null);
  /** The editor with what the menu was opened on selected in it, or null when somebody else has deleted that meanwhile. */
  function onMenuPlace(find: (place: MenuPlace) => ((now: EditorState) => Selection | null) | undefined): Editor | null {
    const on = menuOn();
    const selection = on && find(on.place)?.(on.editor.state);
    if (!selection) return null;
    on.editor.view.dispatch(on.editor.state.tr.setSelection(selection));
    return on.editor;
  }
  const onSelected = () => onMenuPlace((place) => place.selection);
  /** For what makes something else of a line. On a picture or another block without text the editor would only take that out of
   *  its list or quote. */
  const onLine = () => {
    const on = onSelected();
    return on && isBlockWithoutText(on.state.selection) ? null : on;
  };

  async function copyMarked(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        document.execCommand('copy');
      } catch {
        /* ignore */
      }
    }
  }

  async function pastePlainText() {
    try {
      const text = await navigator.clipboard.readText();
      const on = text ? onSelected() : null;
      if (on) {
        // Insert as literal text: insertContent(text) would parse it as HTML.
        on.chain().focus().command(behindClicked).command(({ tr }) => Boolean(tr.insertText(text))).run();
      }
    } catch {
      /* clipboard API denied — show nothing and do not throw */
    }
  }

  const spellItems: ContextMenuItem[] = [];
  if (ctxMenu?.spell) {
    const { word, find, suggestions } = ctxMenu.spell;
    if (suggestions.length > 0) {
      suggestions.forEach((s, i) => {
        const replacement = matchCase(word, s);
        spellItems.push({
          id: `spell-${i}`,
          label: replacement,
          strong: true,
          onSelect: () => {
            const on = menuOn()?.editor;
            const from = on ? find(on.state) : null;
            if (!on || from === null) return;
            on.view.dispatch(on.state.tr.insertText(replacement, from, from + word.length));
            on.commands.focus();
          },
        });
      });
    } else {
      spellItems.push({
        id: 'spell-none',
        label: 'No suggestions',
        disabled: true,
        onSelect: () => {},
      });
    }
    spellItems.push({
      id: 'spell-add',
      label: 'Add to dictionary',
      separatorBefore: true,
      onSelect: () => {
        void addToDictionary(word);
        editor?.commands.focus();
      },
    });
  }

  const editorMenuItems: ContextMenuItem[] = [
    ...spellItems,
    {
      id: 'bold',
      label: 'Bold',
      separatorBefore: spellItems.length > 0,
      active: Boolean(editor?.isActive('bold')),
      onSelect: () => onSelected()?.chain().focus().toggleBold().run(),
    },
    {
      id: 'italic',
      label: 'Italic',
      active: Boolean(editor?.isActive('italic')),
      onSelect: () => onSelected()?.chain().focus().toggleItalic().run(),
    },
    {
      id: 'heading',
      label: 'Heading',
      active: Boolean(editor?.isActive('heading', { level: 2 })),
      onSelect: () => onLine()?.chain().focus().toggleHeading({ level: 2 }).run(),
    },
    {
      id: 'list',
      label: 'List',
      active: Boolean(editor?.isActive('bulletList')),
      onSelect: () => onLine()?.chain().focus().toggleBulletList().run(),
    },
    {
      id: 'image',
      label: 'Image…',
      disabled: uploadingImage,
      onSelect: () => {
        if (onSelected()) openImagePicker();
      },
    },
    {
      id: 'copy',
      label: 'Copy',
      separatorBefore: true,
      disabled: !ctxMenu?.on?.marked,
      onSelect: () => void copyMarked(ctxMenu!.on!.marked),
    },
    {
      id: 'paste',
      label: 'Paste',
      onSelect: () => void pastePlainText(),
    },
    ...(ctxMenu?.on?.place.table
      ? [
          {
            id: 'table-add-row',
            label: 'Add row below',
            separatorBefore: true,
            onSelect: () => onMenuPlace((place) => place.table?.row)?.chain().focus().addRowAfter().run(),
          },
          {
            id: 'table-add-col',
            label: 'Add column right',
            onSelect: () => onMenuPlace((place) => place.table?.column)?.chain().focus().addColumnAfter().run(),
          },
          {
            id: 'table-del-row',
            label: 'Delete row',
            onSelect: () => onMenuPlace((place) => place.table?.row)?.chain().focus().deleteRow().run(),
          },
          {
            id: 'table-del-col',
            label: 'Delete column',
            onSelect: () => onMenuPlace((place) => place.table?.column)?.chain().focus().deleteColumn().run(),
          },
          {
            id: 'table-del',
            label: 'Delete table',
            danger: true,
            onSelect: () => onMenuPlace((place) => place.table?.whole)?.chain().focus().deleteTable().run(),
          },
        ]
      : []),
  ];

  if (loading) return <p className="muted">Loading page…</p>;

  const saveStatus = (
    <span className={`save-status ${status}`}>
      {reconnectingFromFallback ||
      (collabLive && collab.status !== 'connected') ||
      (!pageKnown && (readFailing || restOwns))
        ? 'Reconnecting…'
        : (collabLive && collab.degraded) || status === 'retrying'
          ? 'Saving paused, retrying'
          : status === 'refused'
            ? 'Could not save that change.'
            : status === 'saving'
              ? 'Saving…'
              : status === 'saved'
                ? 'Saved'
                : ''}
    </span>
  );

  return (
    <div className="page-doc">
      <div className="page-head">
      {guestRole === undefined && (
        <PageHeader
          workspaceId={workspaceId}
          pageId={pageId}
          myRole={myRole}
          onDuplicate={onDuplicatePage}
          onTrash={onTrashPage}
          menuSlot={barSlots ? barSlots.menu : undefined}
          extraItems={menuExtraItems}
          iconLabel={icon ? 'Change icon' : 'Add icon'}
          onToggleIcon={() => setIconPickerOpen((v) => !v)}
          onOpenComments={onOpenComments}
        />
      )}
      <div className="page-header-area">
        <div className="page-icon-header">
          <button
            type="button"
            className="page-icon-big"
            disabled={guestRole !== undefined}
            onClick={() => setIconPickerOpen((v) => !v)}
            title={icon ? 'Change icon' : 'Add an icon'}
            aria-label={icon ? 'Change page icon' : 'Add page icon'}
          >
            <span className={icon ? '' : 'placeholder'}>{icon || '＋'}</span>
          </button>
          {iconPickerOpen && (
            <IconPicker
              current={icon}
              onPick={(e) => {
                void onUpdatePage(pageId, { icon: e === null ? '' : e });
                setIconPickerOpen(false);
              }}
            />
          )}
          <textarea
            ref={titleInputRef}
            rows={1}
            className="page-title-input"
            readOnly={guestRole !== undefined}
            value={titleDraft}
            placeholder="New page"
            maxLength={500}
            aria-label="Page title"
            onChange={(e) => {
              skippingBlurRef.current = false;
              const typed = sanitizePageTitle(e.target.value);
              typedTitle.type(typed, title ?? '');
              setTitleDraft(typed);
            }}
            onBlur={(e) => {
              if (skippingBlurRef.current) {
                skippingBlurRef.current = false;
                return;
              }
              // When another tab or window comes to the front, the field keeps its place in this one.
              if (document.activeElement === e.currentTarget) sendTypedTitle(true);
              else commitTitle();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                skippingBlurRef.current = true;
                typedTitle.retry();
                commitTitle();
                // Move focus synchronously: Tiptap's focus('start') is deferred to the next frame, so characters typed
                // right after Enter landed in the title instead of the body. If the editor isn't editable yet (e.g. collab
                // still connecting), typeAhead takes them until it is.
                if (editor && editor.isEditable) {
                  editor.view.focus();
                  editor.commands.setTextSelection(1);
                } else {
                  typeAhead.take(0);
                }
              } else if (e.key === 'Escape') {
                e.preventDefault();
                skippingBlurRef.current = true;
                typedTitle.drop();
                setTitleDraft(sanitizePageTitle(title ?? ''));
                e.currentTarget.blur();
              }
            }}
          />
        </div>
      </div>
      </div>
      {afterTitle}
      {barSlots ? (
        barSlots.status && createPortal(saveStatus, barSlots.status)
      ) : (
        <div className="page-status-row">{saveStatus}</div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif,.heic,.heif"
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = e.target.files;
          if (files && files.length > 0) {
            void handleImageFiles(files, behindClicked);
          }
          e.target.value = '';
        }}
      />

      {conflict && (
        <ConflictBanner
          busy={conflict.busy}
          error={conflict.error}
          onLoadTheirs={() => void handleLoadTheirVersion()}
          onKeepMine={() => void handleKeepMine()}
        />
      )}

      {aiAddedCount !== null && (
        <div className="ai-added-bar" role="status">
          <span>
            AI added {aiAddedCount} {aiAddedCount === 1 ? 'block' : 'blocks'}
          </span>
          <div className="ai-added-actions">
            <button type="button" className="ai-added-keep" onClick={() => setAiAddedCount(null)}>
              Keep
            </button>
            <button
              type="button"
              className="ai-added-undo"
              onClick={() => {
                editor?.chain().focus().undo().run();
                setAiAddedCount(null);
              }}
            >
              Undo
            </button>
          </div>
        </div>
      )}

      {aiOpen && !aiOff && guestRole === undefined && (
        <AskAi
          workspaceId={workspaceId}
          editor={editor}
          insertLater={insertLater}
          onClose={() => setAiOpen(false)}
          onAiInserted={(count) => setAiAddedCount(count)}
        />
      )}

      <div
        className={isEmptyDoc && pageKnown ? 'editor-body is-empty' : 'editor-body'}
        onMouseDownCapture={(e) => {
          rightDownRef.current = e.button === 2 ? (editor?.state ?? null) : null;
        }}
        onMouseUp={(e) => typeAhead.click(e.nativeEvent)}
        onContextMenu={(e) => {
          if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
          e.preventDefault();
          const reqId = ++spellReqRef.current;
          const x = e.clientX;
          const y = e.clientY;
          if (editor && isPointed(e.nativeEvent)) {
            // On Windows the menu comes when the button is let go, and the browser may have moved the cursor by then.
            const down = rightDownRef.current;
            const { selection } = down?.doc === editor.state.doc ? down : editor.state;
            selectClicked(editor.view, { clientX: x, clientY: y, target: e.target as Element }, selection);
          }
          const on = editor && { editor, place: menuPlace(editor.state, editor.isActive('table')), marked: selectedText(editor.state) };
          setCtxMenu({ x, y, on, spell: null });
          if (!on) return;
          const clicked = on.editor.view.posAtCoords({ left: x, top: y });
          const hit = clicked && wordAt(on.editor.state.doc, clicked.pos);
          if (!hit) return;
          const find = on.place.word(hit);
          void checkWord(hit.word)
            .then((res) => {
              if (spellReqRef.current !== reqId || !res.misspelled) return;
              setCtxMenu((cur) =>
                cur ? { ...cur, spell: { word: hit.word, find, suggestions: res.suggestions } } : cur,
              );
            })
            .catch(() => {
              /* dictionary load failed — keep standard menu */
            });
        }}
      >
        <PageIndexContext.Provider value={pageIndexValue}>
          {/* Keyed wrapper: when the editor instance is replaced (live collaboration -> REST fallback), React must drop
              the whole subtree by removing this one node. Overlays such as the block drag handle move their own DOM
              into the editor, so removing them one by one throws removeChild errors and blanks the page. */}
          <div key={collabLive ? `live:${collab.liveDoc!.guid}` : 'rest'} style={{ display: 'contents' }}>
            {editor && streamOverlays.map((Overlay, i) => (
              <Overlay key={i} editor={editor} pageId={pageId} canEdit={isManager} guest={guestRole !== undefined} insertLater={insertLater} />
            ))}
            <EditorContent editor={editor} />
          </div>
        </PageIndexContext.Provider>
      </div>

      {/* Guests: only an editor guest gets starter chips, and only those the server accepts from a guest (no AI,
          uploads or new pages). */}
      {isEmptyDoc && pageKnown && (guestRole === undefined || guestRole === 'editor') && (
        <div className="empty-chips" aria-label="Starter blocks">
          <div className="empty-chips-label">Get started with</div>
          <div className="empty-chips-row">
            {guestRole === undefined && !aiOff && (
              <button
                type="button"
                className="empty-chip"
                onClick={() => {
                  editor?.commands.focus('start');
                  setAiOpen(true);
                }}
              >
                <SparkleIcon size={16} />
                <span>Ask AI</span>
              </button>
            )}
            <button
              type="button"
              className="empty-chip"
              onClick={() => {
                editor?.chain().focus('start').setTaskList().run();
              }}
            >
              <TodoIcon size={16} />
              <span>To-do list</span>
            </button>
            <button
              type="button"
              className="empty-chip"
              onClick={() => {
                editor?.chain().focus('start').insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
              }}
            >
              <TableIcon size={16} />
              <span>Table</span>
            </button>
            {guestRole === undefined && (
              <button
                type="button"
                className="empty-chip"
                onClick={() => {
                  editor?.commands.focus('start');
                  openImagePicker();
                }}
              >
                <ImageIcon size={16} />
                <span>Image</span>
              </button>
            )}
            {!linksRefused && (
              <button
                type="button"
                className="empty-chip"
                onClick={() => {
                  editor?.commands.focus('start');
                  void createAndLinkSubPage();
                }}
              >
                <PageIcon size={16} />
                <span>Page</span>
              </button>
            )}
          </div>
        </div>
      )}

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={editorMenuItems}
          onClose={() => {
            spellReqRef.current += 1;
            setCtxMenu(null);
          }}
        />
      )}

      {slash && (
        <SlashMenu
          query={slash.query}
          items={slash.items}
          coords={slash.coords}
          onSelect={selectSlashItem}
          onClose={() => setSlash(null)}
        />
      )}

      {linkPicker && (
        <PageLinkPicker
          pages={pageIndexValue.listPages()}
          currentPageId={pageId}
          coords={linkPicker.coords}
          onSelect={(targetId) => {
            void linkPicker.link(targetId);
            setLinkPicker(null);
          }}
          onClose={() => setLinkPicker(null)}
        />
      )}
    </div>
  );
}

// A shortlist of common page icons (Notion-style). The picker also accepts any
// single emoji typed in the box, and "Remove" clears the icon.
const ICON_EMOJIS = [
  '📄', '📝', '📌', '📎', '📚', '📖', '📓', '📔', '🗂️', '📁',
  '📊', '📈', '📉', '🗓️', '🗒️', '💡', '🔥', '⭐', '🌟', '✨',
  '⚡', '🎯', '✅', '❌', '❓', '❗', '❤️', '💜', '🧠', '🚀',
  '🏠', '🏢', '💰', '🛒', '🍕', '☕', '🎉', '🎨', '🔒', '🔑',
  '⚙️', '📞', '📧', '🌍', '🎬', '🎵', '⚽', '🐶',
];

function IconPicker({
  current,
  onPick,
}: {
  current: string | null;
  onPick: (icon: string | null) => void;
}) {
  const [custom, setCustom] = useState('');
  return (
    <div className="icon-picker" onClick={(e) => e.stopPropagation()}>
      <div className="icon-picker-grid">
        {ICON_EMOJIS.map((e) => (
          <button key={e} type="button" className={current === e ? 'active' : ''} onClick={() => onPick(e)}>
            {e}
          </button>
        ))}
      </div>
      <div className="icon-picker-custom">
        <input
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          placeholder="Or type any emoji"
          maxLength={8}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && custom.trim()) onPick(custom.trim());
          }}
        />
        <button type="button" disabled={!custom.trim()} onClick={() => custom.trim() && onPick(custom.trim())}>
          Set
        </button>
        {current && (
          <button type="button" onClick={() => onPick(null)}>
            Remove
          </button>
        )}
      </div>
    </div>
  );
}
