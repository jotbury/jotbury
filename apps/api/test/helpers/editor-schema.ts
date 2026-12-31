import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as Y from 'yjs';

// The page editor's real schema, loaded from the web app's own source (apps/web/src/editor/registry.ts). The files
// are TSX, so Vite (the web app's build tool, already installed for it) compiles them; no browser is needed to build a
// ProseMirror schema. Nothing here is a copy: whatever the editor can hold is what the tests see.

const WEB = fileURLToPath(new URL('../../../web/', import.meta.url));

const ID = '3f0e8a52-6a43-4a5e-9c1d-0b6f4f1a2b3c';

/** What the editor fills in when it makes these: their defaults alone are not a usable node, and it never inserts one. */
export const REQUIRED_ATTRS: Record<string, Record<string, unknown>> = {
  image: { imageId: ID },
  pageLink: { pageId: ID },
  video: { fileId: ID },
  audio: { fileId: ID },
  fileBlock: { fileId: ID },
  bookmark: { url: 'https://example.com/' },
  embed: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', provider: 'youtube' },
  mention: { kind: 'page', id: ID, label: 'Roadmap' },
  databaseView: { databaseId: ID },
};

export interface PmAttr {
  default?: unknown;
}
export interface PmNode {
  type: PmType;
  toJSON(): Record<string, unknown>;
  check(): void;
  descendants(f: (node: PmNode) => void): void;
}
export interface PmType {
  name: string;
  spec: { attrs?: Record<string, PmAttr>; toDOM?: unknown };
  isInline: boolean;
  isText: boolean;
  contentMatch: { findWrapping(type: PmType): PmType[] | null; matchType(type: PmType): unknown };
  createAndFill(attrs?: Record<string, unknown> | null, content?: unknown): PmNode | null;
  createChecked(attrs?: Record<string, unknown> | null, content?: unknown): PmNode;
}
export interface PmSchema {
  nodes: Record<string, PmType>;
  marks: Record<string, { name: string; spec: { attrs?: Record<string, PmAttr> } }>;
  nodeFromJSON(json: unknown): PmNode;
}
export interface EditorSchema {
  schema: PmSchema;
  /** The Yjs document the live editor sends for a ProseMirror document (y-prosemirror's own writer), as one update. */
  toUpdate(doc: PmNode): Uint8Array;
  /** What becomes of a live document (its state, as one update) in the copy of a browser that opens it: the editor takes out what it cannot hold, and gives a table row that has become too short an empty cell. */
  opened(state: Uint8Array): Uint8Array;
  /** What the editor makes of a document that someone typed or pasted, before it is sent (apps/web/src/editor/storable.ts). */
  storable(doc: PmNode): PmNode;
  /** What the web app does to a document it reads over REST, before the editor shows it (apps/web/src/images.ts). */
  sanitizeDoc(doc: unknown): unknown;
}

let loaded: Promise<EditorSchema> | undefined;

export function loadEditorSchema(): Promise<EditorSchema> {
  loaded ??= load();
  return loaded;
}

async function load(): Promise<EditorSchema> {
  const requireWeb = createRequire(`${WEB}package.json`);
  const { createServer } = (await import(pathToFileURL(requireWeb.resolve('vite')).href)) as {
    createServer(config: unknown): Promise<{ ssrLoadModule(id: string): Promise<Record<string, unknown>>; close(): Promise<void> }>;
  };
  const vite = await createServer({
    root: WEB,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  // Two web modules read localStorage when they load. This process has no browser; the schema does not depend on it.
  const hadStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
  try {
    // Editor.tsx first: the slash menu and the editor streams import each other, and this is the order the app loads them in.
    await vite.ssrLoadModule('/src/Editor.tsx');
    const { documentExtensions } = (await vite.ssrLoadModule('/src/editor/registry.ts')) as {
      documentExtensions(live: boolean): unknown[];
    };
    const { getSchema } = (await vite.ssrLoadModule('@tiptap/core')) as { getSchema(extensions: unknown[]): PmSchema };
    const { prosemirrorToYDoc, initProseMirrorDoc, updateYFragment } = (await vite.ssrLoadModule('y-prosemirror')) as {
      prosemirrorToYDoc(doc: PmNode, name: string): Y.Doc;
      initProseMirrorDoc(fragment: unknown, schema: PmSchema): { doc: PmNode; meta: unknown };
      updateYFragment(ydoc: Y.Doc, fragment: unknown, doc: PmNode, meta: unknown): void;
    };
    const { fixTables } = (await vite.ssrLoadModule('@tiptap/pm/tables')) as { fixTables(state: unknown): { doc: PmNode } | undefined };
    const { sanitizeDoc } = (await vite.ssrLoadModule('/src/images.ts')) as { sanitizeDoc(doc: unknown): unknown };
    const { EditorState } = (await vite.ssrLoadModule('@tiptap/pm/state')) as { EditorState: { create(config: { doc: PmNode }): unknown } };
    const { storableChange } = (await vite.ssrLoadModule('/src/editor/storable.ts')) as {
      storableChange(before: PmNode, state: unknown): { doc: PmNode } | null;
    };
    const schema = getSchema(documentExtensions(true));
    const empty = schema.nodes.doc.createAndFill()!;
    return {
      schema,
      storable: (doc) => storableChange(empty, EditorState.create({ doc }))?.doc ?? doc,
      toUpdate: (doc) => Y.encodeStateAsUpdate(prosemirrorToYDoc(doc, 'default')),
      opened: (state) => {
        const copy = new Y.Doc();
        Y.applyUpdate(copy, state);
        const page = copy.getXmlFragment('default');
        const { doc, meta } = initProseMirrorDoc(page, schema);
        const fixed = fixTables(EditorState.create({ doc }));
        if (fixed) copy.transact(() => updateYFragment(copy, page, fixed.doc, meta));
        return Y.encodeStateAsUpdate(copy);
      },
      sanitizeDoc,
    };
  } finally {
    if (hadStorage) Object.defineProperty(globalThis, 'localStorage', hadStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    await vite.close();
  }
}
