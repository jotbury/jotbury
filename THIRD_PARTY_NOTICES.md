# Third-party notices

Jotbury uses the third-party software listed here. Each part stays under its own licence; the Jotbury licence does not
change or limit those licences. The lists come from `pnpm licenses list` on the locked versions (`pnpm-lock.yaml`).

## Parts that need special mention

### Fonts (SIL Open Font License 1.1)

Inter (The Inter Project Authors), Noto Sans and Noto Sans Mono (The Noto Project Authors), packaged by Fontsource
as `@fontsource-variable/inter`, `@fontsource-variable/noto-sans` and `@fontsource-variable/noto-sans-mono`. The
licence text is in the appendix. The fonts may not be sold on their own.

The maths fonts come with KaTeX, whose package is under the MIT licence. The licence of the font files themselves
was not confirmed separately from that package.

### heic-to (GNU LGPL 3.0)

The web app uses `heic-to` 1.6.7 to read HEIC photos. It contains a compiled build of
[libheif](https://github.com/strukturag/libheif) (LGPL 3.0; the package's own notes name version 1.23.6). libheif is
normally built with the [libde265](https://github.com/strukturag/libde265) decoder (LGPL 3.0); this was not confirmed
from the package. Source code: <https://github.com/hoppergee/heic-to> and the links above. It is loaded as a separate
file, only when a HEIC photo is chosen. You may replace it with your own build: change the dependency and rebuild.
Nothing in the Jotbury licence forbids you to modify this library for your own use or to reverse engineer the combined
program to debug such changes.

### libvips and the libraries inside it (LGPL 3.0 or later, and others)

The server processes images with `sharp` (Apache-2.0), which uses prebuilt libvips packages
(`@img/sharp-libvips-linux-*`). They are separate shared libraries that you can replace. libvips itself and several
libraries inside those packages (fribidi, glib, libexif, libheif, librsvg, pango, proxy-libintl) are under LGPL 3.0;
cairo is under MPL 1.1; the others (aom, cgif, expat, fontconfig, freetype, harfbuzz, highway, lcms, libarchive,
libffi, libimagequant, libnsgif, libpng, libtiff, libultrahdr, libwebp, libxml2, mozjpeg, pixman, zlib-ng) are under
permissive licences. The full table is in each package's `README.md`, and the source and build scripts are at
<https://github.com/lovell/sharp-libvips>.

The licence texts: <https://www.gnu.org/licenses/lgpl-3.0.txt>, <https://www.gnu.org/licenses/gpl-3.0.txt>,
<https://www.mozilla.org/en-US/MPL/1.1/>.

### Spelling dictionary

`apps/web/src/spell/en.aff` and `en.dic` are the en_US Hunspell dictionary (version 2020.12.07), derived from SCOWL,
copyright 2000-2018 Kevin Atkinson and others, under permissive terms. The full notice is in
`apps/web/src/spell/LICENSE-dictionary-en.txt` (in the Docker image: `/app/LICENSE-dictionary-en.txt`).

### The Docker images

The build starts from the official Node.js image (Node.js, MIT) on Debian, and adds OpenSSL and CA certificates. The
licences of the Debian packages are in `/usr/share/doc/*/copyright` inside the image. PostgreSQL (PostgreSQL Licence)
runs from its official image. pnpm (MIT) is used while building.

## Packages in the web app (sent to the browser)

| Package | Version | Licence | Link |
|---|---|---|---|
| @fontsource-variable/inter | 5.3.0 | OFL-1.1 | <https://fontsource.org/fonts/inter> |
| @fontsource-variable/noto-sans | 5.3.0 | OFL-1.1 | <https://fontsource.org/fonts/noto-sans> |
| @fontsource-variable/noto-sans-mono | 5.3.0 | OFL-1.1 | <https://fontsource.org/fonts/noto-sans-mono> |
| @popperjs/core | 2.11.8 | MIT | <https://github.com/popperjs/popper-core#readme> |
| @remirror/core-constants | 3.0.0 | MIT | <https://github.com/remirror/remirror/tree/HEAD/packages/remirror__core-constants> |
| @tiptap/core | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-blockquote | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-bold | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-bubble-menu | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-bullet-list | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-code | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-code-block | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-code-block-lowlight | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-collaboration | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-collaboration-cursor | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-color | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-document | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-drag-handle | 2.27.3 | MIT | <https://tiptap.dev/docs/editor/extensions/functionality/drag-handle> |
| @tiptap/extension-drag-handle-react | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-dropcursor | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-floating-menu | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-gapcursor | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-hard-break | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-heading | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-highlight | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-history | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-horizontal-rule | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-italic | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-link | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-list-item | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-mention | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-node-range | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-ordered-list | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-paragraph | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-placeholder | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-strike | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-table | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-table-cell | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-table-header | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-table-row | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-text | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-text-style | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-typography | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/extension-underline | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/pm | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/react | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/starter-kit | 2.27.3 | MIT | <https://tiptap.dev> |
| @tiptap/suggestion | 2.27.3 | MIT | <https://tiptap.dev> |
| @types/hast | 2.3.10 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/hast> |
| @types/linkify-it | 5.0.0 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/linkify-it> |
| @types/markdown-it | 14.2.0 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/markdown-it> |
| @types/mdurl | 2.0.0 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/mdurl> |
| @types/unist | 2.0.11 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/unist> |
| @types/use-sync-external-store | 0.0.6 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/use-sync-external-store> |
| argparse | 2.0.1 | Python-2.0 | <https://github.com/nodeca/argparse#readme> |
| commander | 15.1.0 | MIT | <https://github.com/tj/commander.js#readme> |
| crelt | 1.0.7 | MIT | <https://code.haverbeke.berlin/marijn/crelt> |
| entities | 4.5.0 | BSD-2-Clause | <https://github.com/fb55/entities#readme> |
| escape-string-regexp | 4.0.0 | MIT | <https://github.com/sindresorhus/escape-string-regexp#readme> |
| fast-deep-equal | 3.1.3 | MIT | <https://github.com/epoberezkin/fast-deep-equal#readme> |
| fault | 2.0.1 | MIT | <https://github.com/wooorm/fault#readme> |
| fflate | 0.8.3 | MIT | <https://101arrowz.github.io/fflate> |
| format | 0.2.2 | MIT | <http://samhuri.net/proj/format> |
| heic-to | 1.6.7 | LGPL-3.0 | <https://github.com/hoppergee/heic-to> |
| highlight.js | 11.8.0 | BSD-3-Clause | <https://highlightjs.org/> |
| is-buffer | 2.0.5 | MIT | <https://github.com/feross/is-buffer#readme> |
| isomorphic.js | 0.2.5 | MIT | <https://github.com/dmonad/isomorphic.js#readme> |
| js-tokens | 4.0.0 | MIT | <https://github.com/lydell/js-tokens#readme> |
| katex | 0.19.1 | MIT | <https://katex.org> |
| lib0 | 0.2.120 | MIT | <https://github.com/dmonad/lib0#readme> |
| linkify-it | 5.0.2 | MIT | <https://github.com/markdown-it/linkify-it#readme> |
| linkifyjs | 4.4.0 | MIT | <https://linkify.js.org> |
| loose-envify | 1.4.0 | MIT | <https://github.com/zertosh/loose-envify> |
| lowlight | 2.9.0 | MIT | <https://github.com/wooorm/lowlight#readme> |
| markdown-it | 14.3.3 | MIT | <https://github.com/markdown-it/markdown-it#readme> |
| marked | 12.0.2 | MIT | <https://marked.js.org> |
| mdurl | 2.1.0 | MIT | <https://github.com/markdown-it/mdurl#readme> |
| nspell | 2.1.5 | MIT | <https://github.com/wooorm/nspell#readme> |
| orderedmap | 2.1.1 | MIT | <https://github.com/marijnh/orderedmap#readme> |
| prosemirror-changeset | 2.4.6 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-changeset> |
| prosemirror-collab | 1.3.1 | MIT | <https://github.com/prosemirror/prosemirror-collab#readme> |
| prosemirror-commands | 1.7.2 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-commands> |
| prosemirror-dropcursor | 1.8.4 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-dropcursor> |
| prosemirror-gapcursor | 1.4.1 | MIT | <https://github.com/prosemirror/prosemirror-gapcursor#readme> |
| prosemirror-history | 1.5.1 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-history> |
| prosemirror-inputrules | 1.6.0 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-inputrules> |
| prosemirror-keymap | 1.2.3 | MIT | <https://github.com/prosemirror/prosemirror-keymap#readme> |
| prosemirror-markdown | 1.13.9 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-markdown> |
| prosemirror-menu | 1.3.2 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-menu> |
| prosemirror-model | 1.25.13 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-model> |
| prosemirror-schema-basic | 1.2.5 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-schema-basic> |
| prosemirror-schema-list | 1.6.0 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-schema-list> |
| prosemirror-state | 1.4.4 | MIT | <https://github.com/prosemirror/prosemirror-state#readme> |
| prosemirror-tables | 1.8.5 | MIT | <https://github.com/ProseMirror/prosemirror-tables#readme> |
| prosemirror-trailing-node | 3.0.0 | MIT | <https://github.com/remirror/remirror/tree/HEAD/packages/prosemirror-trailing-node> |
| prosemirror-transform | 1.12.5 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-transform> |
| prosemirror-view | 1.42.9 | MIT | <https://code.haverbeke.berlin/prosemirror/prosemirror-view> |
| punycode.js | 2.3.1 | MIT | <https://mths.be/punycode> |
| react | 18.3.1 | MIT | <https://reactjs.org/> |
| react-dom | 18.3.1 | MIT | <https://reactjs.org/> |
| rope-sequence | 1.3.4 | MIT | <https://github.com/marijnh/rope-sequence#readme> |
| scheduler | 0.23.2 | MIT | <https://reactjs.org/> |
| tippy.js | 6.3.7 | MIT | <https://atomiks.github.io/tippyjs/> |
| uc.micro | 2.1.0 | MIT | <https://github.com/markdown-it/uc.micro#readme> |
| use-sync-external-store | 1.7.0 | MIT | <https://github.com/react/react#readme> |
| w3c-keyname | 2.2.8 | MIT | <https://github.com/marijnh/w3c-keyname#readme> |
| y-prosemirror | 1.3.7 | MIT | <https://github.com/yjs/y-prosemirror#readme> |
| y-protocols | 1.0.7 | MIT | <https://github.com/yjs/y-protocols#readme> |
| yjs | 13.6.33 | MIT | <https://docs.yjs.dev> |
| zod | 4.6.7 | MIT | <https://zod.dev> |

## Packages used by the server

The licence files of these packages are inside the Docker image, under `/app/node_modules`. Platform packages are
listed for Linux on 64-bit ARM and x86; only the ones for your machine are installed.

| Package | Version | Licence | Link |
|---|---|---|---|
| @fastify/accept-negotiator | 2.1.2 | MIT | <https://github.com/fastify/accept-negotiator#readme> |
| @fastify/ajv-compiler | 4.0.7 | MIT | <https://github.com/fastify/ajv-compiler#readme> |
| @fastify/cors | 11.4.3 | MIT | <https://github.com/fastify/fastify-cors#readme> |
| @fastify/deepmerge | 3.2.4 | MIT | <https://github.com/fastify/deepmerge#readme> |
| @fastify/error | 4.2.1 | MIT | <https://github.com/fastify/fastify-error#readme> |
| @fastify/fast-json-stringify-compiler | 5.2.0 | MIT | <https://github.com/fastify/fast-json-stringify-compiler#readme> |
| @fastify/forwarded | 3.1.2 | MIT | <https://github.com/fastify/forwarded#readme> |
| @fastify/helmet | 13.2.0 | MIT | <https://github.com/fastify/fastify-helmet#readme> |
| @fastify/merge-json-schemas | 0.2.2 | MIT | <https://github.com/fastify/merge-json-schemas#readme> |
| @fastify/proxy-addr | 5.1.2 | MIT | <https://github.com/fastify/proxy-addr#readme> |
| @fastify/rate-limit | 11.2.2 | MIT | <https://github.com/fastify/fastify-rate-limit#readme> |
| @fastify/send | 4.2.1 | MIT | <https://github.com/fastify/send#readme> |
| @fastify/static | 10.1.12 | MIT | <https://github.com/fastify/fastify-static> |
| @fastify/websocket | 11.3.7 | MIT | <https://github.com/fastify/fastify-websocket#readme> |
| @hono/node-server | 2.1.11 | MIT | <https://github.com/honojs/node-server> |
| @img/colour | 1.1.0 | MIT | <https://github.com/lovell/colour#readme> |
| @img/sharp-libvips-linux-arm64 | 1.3.4 | LGPL-3.0-or-later | <https://sharp.pixelplumbing.com> |
| @img/sharp-libvips-linux-x64 | 1.3.4 | LGPL-3.0-or-later | <https://github.com/lovell/sharp> |
| @img/sharp-libvips-linuxmusl-arm64 | 1.3.4 | LGPL-3.0-or-later | <https://sharp.pixelplumbing.com> |
| @img/sharp-libvips-linuxmusl-x64 | 1.3.4 | LGPL-3.0-or-later | <https://github.com/lovell/sharp> |
| @img/sharp-linux-arm64 | 0.35.5 | Apache-2.0 | <https://sharp.pixelplumbing.com> |
| @img/sharp-linux-x64 | 0.35.5 | Apache-2.0 | <https://github.com/lovell/sharp> |
| @img/sharp-linuxmusl-arm64 | 0.35.5 | Apache-2.0 | <https://sharp.pixelplumbing.com> |
| @img/sharp-linuxmusl-x64 | 0.35.5 | Apache-2.0 | <https://github.com/lovell/sharp> |
| @isaacs/nonrecursive-glob-match | 1.1.9 | BlueOak-1.0.0 | <https://github.com/isaacs/nonrecursive-glob-match#readme> |
| @lukeed/ms | 2.0.2 | MIT | <https://github.com/lukeed/ms#readme> |
| @modelcontextprotocol/sdk | 1.32.2 | MIT | <https://modelcontextprotocol.io> |
| @phc/format | 1.0.0 | MIT | <https://github.com/simonepri/phc-format#readme> |
| @pinojs/redact | 0.4.0 | MIT | <https://github.com/pinojs/redact#readme> |
| @prisma/client | 5.22.0 | Apache-2.0 | <https://www.prisma.io> |
| @prisma/debug | 5.22.0 | Apache-2.0 | <https://www.prisma.io> |
| @prisma/engines | 5.22.0 | Apache-2.0 | <https://github.com/prisma/prisma#readme> |
| @prisma/engines-version | 5.22.0-44.605197351a3c8bdd595af2d2a9bc3025bca48ea2 | Apache-2.0 | <https://github.com/prisma/engines-wrapper#readme> |
| @prisma/fetch-engine | 5.22.0 | Apache-2.0 | <https://www.prisma.io> |
| @prisma/get-platform | 5.22.0 | Apache-2.0 | <https://www.prisma.io> |
| @types/node | 22.20.5 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/node> |
| abstract-logging | 2.0.1 | MIT | <https://github.com/jsumners/abstract-logging#readme> |
| accepts | 2.0.0 | MIT | <https://github.com/jshttp/accepts#readme> |
| ajv | 8.20.0 | MIT | <https://ajv.js.org> |
| ajv-formats | 3.0.1 | MIT | <https://github.com/ajv-validator/ajv-formats#readme> |
| argon2 | 0.41.1 | MIT | <https://github.com/ranisalt/node-argon2#readme> |
| atomic-sleep | 1.0.0 | MIT | <https://github.com/davidmarkclements/atomic-sleep#readme> |
| avvio | 9.3.1 | MIT | <https://github.com/fastify/avvio#readme> |
| balanced-match | 4.0.4 | MIT | <https://github.com/juliangruber/balanced-match#readme> |
| body-parser | 2.4.0 | MIT | <https://github.com/expressjs/body-parser#readme> |
| brace-expansion | 5.0.13 | MIT | <https://github.com/juliangruber/brace-expansion#readme> |
| buffer-equal-constant-time | 1.0.1 | BSD-3-Clause | <https://github.com/goinstant/buffer-equal-constant-time#readme> |
| bytes | 3.1.2 | MIT | <https://github.com/visionmedia/bytes.js#readme> |
| call-bind-apply-helpers | 1.0.2 | MIT | <https://github.com/ljharb/call-bind-apply-helpers#readme> |
| call-bound | 1.0.4 | MIT | <https://github.com/ljharb/call-bound#readme> |
| content-disposition | 2.0.1 | MIT | <https://github.com/jshttp/content-disposition#readme> |
| content-disposition | 3.1.0 | MIT | <https://github.com/jshttp/content-disposition#readme> |
| content-type | 1.0.5 | MIT | <https://github.com/jshttp/content-type#readme> |
| content-type | 2.1.0 | MIT | <https://github.com/jshttp/content-type#readme> |
| cookie | 0.7.2 | MIT | <https://github.com/jshttp/cookie#readme> |
| cookie | 2.0.2 | MIT | <https://github.com/jshttp/cookie#readme> |
| cookie-signature | 1.2.2 | MIT | <https://github.com/visionmedia/node-cookie-signature#readme> |
| cors | 2.8.6 | MIT | <https://github.com/expressjs/cors#readme> |
| cross-spawn | 7.1.2 | MIT | <https://github.com/moxystudio/node-cross-spawn> |
| csv-parse | 7.0.3 | MIT | <https://csv.js.org/parse> |
| debug | 4.4.3 | MIT | <https://github.com/debug-js/debug#readme> |
| depd | 2.0.0 | MIT | <https://github.com/dougwilson/nodejs-depd#readme> |
| dequal | 2.0.3 | MIT | <https://github.com/lukeed/dequal#readme> |
| detect-libc | 2.1.2 | Apache-2.0 | <https://github.com/lovell/detect-libc#readme> |
| dunder-proto | 1.0.1 | MIT | <https://github.com/es-shims/dunder-proto#readme> |
| duplexify | 4.1.3 | MIT | <https://github.com/mafintosh/duplexify> |
| ecdsa-sig-formatter | 1.0.11 | Apache-2.0 | <https://github.com/Brightspace/node-ecdsa-sig-formatter#readme> |
| ee-first | 1.1.1 | MIT | <https://github.com/jonathanong/ee-first#readme> |
| encodeurl | 2.0.3 | MIT | <https://github.com/pillarjs/encodeurl#readme> |
| end-of-stream | 1.4.5 | MIT | <https://github.com/mafintosh/end-of-stream> |
| es-define-property | 1.0.1 | MIT | <https://github.com/ljharb/es-define-property#readme> |
| es-errors | 1.3.0 | MIT | <https://github.com/ljharb/es-errors#readme> |
| es-object-atoms | 1.1.2 | MIT | <https://github.com/ljharb/es-object-atoms#readme> |
| escape-html | 1.0.3 | MIT | <https://github.com/component/escape-html#readme> |
| etag | 1.8.1 | MIT | <https://github.com/jshttp/etag#readme> |
| eventsource | 3.0.7 | MIT | <https://github.com/EventSource/eventsource#readme> |
| eventsource-parser | 3.1.1 | MIT | <https://github.com/rexxars/eventsource-parser#readme> |
| express | 5.3.0 | MIT | <https://expressjs.com/> |
| express-rate-limit | 8.7.5 | MIT | <https://github.com/express-rate-limit/express-rate-limit> |
| fast-decode-uri-component | 1.0.1 | MIT | <https://github.com/delvedor/fast-decode-uri-component#readme> |
| fast-deep-equal | 3.1.3 | MIT | <https://github.com/epoberezkin/fast-deep-equal#readme> |
| fast-json-stringify | 7.3.6 | MIT | <https://github.com/fastify/fast-json-stringify#readme> |
| fast-querystring | 1.1.2 | MIT | <https://github.com/anonrig/fast-querystring#readme> |
| fast-uri | 3.1.9 | BSD-3-Clause | <https://github.com/fastify/fast-uri> |
| fast-uri | 4.2.3 | BSD-3-Clause | <https://github.com/fastify/fast-uri> |
| fastify | 5.12.8 | MIT | <https://fastify.dev/> |
| fastify-plugin | 6.0.1 | MIT | <https://github.com/fastify/fastify-plugin#readme> |
| fastq | 1.20.3 | ISC | <https://github.com/mcollina/fastq#readme> |
| fflate | 0.8.3 | MIT | <https://101arrowz.github.io/fflate> |
| finalhandler | 2.1.1 | MIT | <https://github.com/pillarjs/finalhandler#readme> |
| find-my-way | 9.10.0 | MIT | <https://github.com/delvedor/find-my-way#readme> |
| forwarded | 0.2.0 | MIT | <https://github.com/jshttp/forwarded#readme> |
| fresh | 2.0.0 | MIT | <https://github.com/jshttp/fresh#readme> |
| function-bind | 1.1.2 | MIT | <https://github.com/Raynos/function-bind> |
| get-intrinsic | 1.3.0 | MIT | <https://github.com/ljharb/get-intrinsic#readme> |
| get-proto | 1.0.1 | MIT | <https://github.com/ljharb/get-proto#readme> |
| glob | 14.0.6 | BlueOak-1.0.0 | <https://github.com/isaacs/node-glob#readme> |
| gopd | 1.2.0 | MIT | <https://github.com/ljharb/gopd#readme> |
| has-symbols | 1.1.0 | MIT | <https://github.com/ljharb/has-symbols#readme> |
| hasown | 2.0.4 | MIT | <https://github.com/inspect-js/hasOwn#readme> |
| helmet | 8.3.0 | MIT | <https://helmet.js.org/> |
| hono | 4.13.19 | MIT | <https://hono.dev> |
| http-errors | 2.0.1 | MIT | <https://github.com/jshttp/http-errors#readme> |
| iconv-lite | 0.7.3 | MIT | <https://github.com/pillarjs/iconv-lite> |
| inherits | 2.0.4 | ISC | <https://github.com/isaacs/inherits#readme> |
| ip-address | 10.7.6 | MIT | <https://github.com/beaugunderson/ip-address#readme> |
| ipaddr.js | 1.9.1 | MIT | <https://github.com/whitequark/ipaddr.js#readme> |
| ipaddr.js | 2.5.0 | MIT | <https://github.com/whitequark/ipaddr.js#readme> |
| is-promise | 4.0.0 | MIT | <https://github.com/then/is-promise#readme> |
| isexe | 2.0.0 | ISC | <https://github.com/isaacs/isexe#readme> |
| isomorphic.js | 0.2.5 | MIT | <https://github.com/dmonad/isomorphic.js#readme> |
| jose | 6.2.18 | MIT | <https://github.com/panva/jose> |
| json-schema-ref-resolver | 3.0.1 | MIT | <https://github.com/fastify/json-schema-ref-resolver#readme> |
| json-schema-traverse | 1.0.0 | MIT | <https://github.com/epoberezkin/json-schema-traverse#readme> |
| json-schema-typed | 8.0.2 | BSD-2-Clause | <https://github.com/RemyRylan/json-schema-typed/tree/main/dist/node> |
| jsonwebtoken | 9.0.3 | MIT | <https://github.com/auth0/node-jsonwebtoken#readme> |
| jwa | 2.0.1 | MIT | <https://github.com/brianloveswords/node-jwa#readme> |
| jws | 4.0.1 | MIT | <https://github.com/brianloveswords/node-jws#readme> |
| lib0 | 0.2.120 | MIT | <https://github.com/dmonad/lib0#readme> |
| light-my-request | 6.8.0 | BSD-3-Clause | <https://github.com/fastify/light-my-request#readme> |
| lodash.includes | 4.3.0 | MIT | <https://lodash.com/> |
| lodash.isboolean | 3.0.3 | MIT | <https://lodash.com/> |
| lodash.isinteger | 4.0.4 | MIT | <https://lodash.com/> |
| lodash.isnumber | 3.0.3 | MIT | <https://lodash.com/> |
| lodash.isplainobject | 4.0.6 | MIT | <https://lodash.com/> |
| lodash.isstring | 4.0.1 | MIT | <https://lodash.com/> |
| lodash.once | 4.1.1 | MIT | <https://lodash.com/> |
| lru-cache | 11.5.3 | BlueOak-1.0.0 | <https://github.com/isaacs/node-lru-cache#readme> |
| math-intrinsics | 1.1.0 | MIT | <https://github.com/es-shims/math-intrinsics#readme> |
| media-typer | 1.1.1 | MIT | <https://github.com/jshttp/media-typer#readme> |
| merge-descriptors | 2.0.0 | MIT | <https://github.com/sindresorhus/merge-descriptors#readme> |
| mime | 3.0.0 | MIT | <https://github.com/broofa/mime#readme> |
| mime-db | 1.54.0 | MIT | <https://github.com/jshttp/mime-db#readme> |
| mime-types | 3.0.2 | MIT | <https://github.com/jshttp/mime-types#readme> |
| minimatch | 11.0.18 | BlueOak-1.0.0 | <https://github.com/isaacs/minimatch#readme> |
| minipass | 7.1.3 | BlueOak-1.0.0 | <https://github.com/isaacs/minipass#readme> |
| ms | 2.1.3 | MIT | <https://github.com/vercel/ms#readme> |
| negotiator | 1.1.0 | MIT | <https://github.com/jshttp/negotiator#readme> |
| node-addon-api | 8.9.2 | MIT | <https://github.com/nodejs/node-addon-api> |
| node-gyp-build | 4.8.4 | MIT | <https://github.com/prebuild/node-gyp-build> |
| nodemailer | 10.6.1 | MIT-0 | <https://nodemailer.com/> |
| object-assign | 4.1.1 | MIT | <https://github.com/sindresorhus/object-assign#readme> |
| object-inspect | 1.14.0 | MIT | <https://github.com/inspect-js/object-inspect> |
| on-exit-leak-free | 2.1.2 | MIT | <https://github.com/mcollina/on-exit-or-gc#readme> |
| on-finished | 2.4.2 | MIT | <https://github.com/jshttp/on-finished#readme> |
| once | 1.4.0 | ISC | <https://github.com/isaacs/once#readme> |
| parseurl | 1.3.3 | MIT | <https://github.com/pillarjs/parseurl#readme> |
| path-key | 3.1.1 | MIT | <https://github.com/sindresorhus/path-key#readme> |
| path-scurry | 3.0.0 | BlueOak-1.0.0 | <https://github.com/isaacs/path-scurry#readme> |
| path-to-regexp | 8.4.2 | MIT | <https://github.com/pillarjs/path-to-regexp#readme> |
| pg | 8.23.1 | MIT | <https://github.com/brianc/node-postgres> |
| pg-cloudflare | 1.4.1 | MIT | <https://github.com/brianc/node-postgres#readme> |
| pg-connection-string | 2.14.1 | MIT | <https://github.com/brianc/node-postgres/tree/master/packages/pg-connection-string> |
| pg-int8 | 1.0.1 | ISC | <https://github.com/charmander/pg-int8#readme> |
| pg-pool | 3.14.0 | MIT | <https://github.com/brianc/node-postgres/tree/master/packages/pg-pool#readme> |
| pg-protocol | 1.16.1 | MIT | <https://github.com/brianc/node-postgres#readme> |
| pg-types | 2.2.0 | MIT | <https://github.com/brianc/node-pg-types> |
| pgpass | 1.0.5 | MIT | <https://github.com/hoegaarden/pgpass#readme> |
| pino | 10.4.0 | MIT | <https://getpino.io> |
| pino-abstract-transport | 3.0.0 | MIT | <https://github.com/pinojs/pino-abstract-transport#readme> |
| pino-std-serializers | 7.1.0 | MIT | <https://github.com/pinojs/pino-std-serializers#readme> |
| pkce-challenge | 5.0.1 | MIT | <https://github.com/crouchcd/pkce-challenge#readme> |
| postgres-array | 2.0.0 | MIT | <https://github.com/bendrucker/postgres-array#readme> |
| postgres-bytea | 1.0.1 | MIT | <https://github.com/bendrucker/postgres-bytea#readme> |
| postgres-date | 1.0.7 | MIT | <https://github.com/bendrucker/postgres-date#readme> |
| postgres-interval | 1.2.0 | MIT | <https://github.com/bendrucker/postgres-interval#readme> |
| prisma | 5.22.0 | Apache-2.0 | <https://www.prisma.io> |
| process-warning | 5.1.1 | MIT | <https://github.com/fastify/fastify-warning#readme> |
| proxy-addr | 2.0.8 | MIT | <https://github.com/jshttp/proxy-addr#readme> |
| qs | 6.17.1 | BSD-3-Clause | <https://github.com/ljharb/qs> |
| quick-format-unescaped | 4.0.4 | MIT | <https://github.com/davidmarkclements/quick-format#readme> |
| range-parser | 1.3.0 | MIT | <https://github.com/jshttp/range-parser#readme> |
| raw-body | 3.0.2 | MIT | <https://github.com/stream-utils/raw-body#readme> |
| readable-stream | 3.6.2 | MIT | <https://github.com/nodejs/readable-stream#readme> |
| real-require | 1.0.0 | MIT | <https://github.com/pinojs/real-require> |
| require-from-string | 2.0.2 | MIT | <https://github.com/floatdrop/require-from-string#readme> |
| ret | 0.5.1 | MIT | <https://github.com/fent/ret.js#readme> |
| reusify | 1.1.0 | MIT | <https://github.com/mcollina/reusify#readme> |
| rfdc | 1.4.1 | MIT | <https://github.com/davidmarkclements/rfdc#readme> |
| router | 2.3.0 | MIT | <https://github.com/pillarjs/router#readme> |
| safe-buffer | 5.2.1 | MIT | <https://github.com/feross/safe-buffer> |
| safe-regex2 | 5.1.2 | MIT | <https://github.com/fastify/safe-regex2> |
| safe-stable-stringify | 2.5.0 | MIT | <https://github.com/BridgeAR/safe-stable-stringify#readme> |
| safer-buffer | 2.1.2 | MIT | <https://github.com/ChALkeR/safer-buffer#readme> |
| secure-json-parse | 4.1.1 | BSD-3-Clause | <https://github.com/fastify/secure-json-parse#readme> |
| semver | 7.8.6 | ISC | <https://github.com/npm/node-semver#readme> |
| send | 1.2.1 | MIT | <https://github.com/pillarjs/send#readme> |
| serve-static | 2.2.1 | MIT | <https://github.com/expressjs/serve-static#readme> |
| set-cookie-parser | 3.2.2 | MIT | <https://github.com/nfriedly/set-cookie-parser> |
| setprototypeof | 1.2.0 | ISC | <https://github.com/wesleytodd/setprototypeof> |
| sharp | 0.35.5 | Apache-2.0 | <https://sharp.pixelplumbing.com> |
| shebang-command | 2.0.0 | MIT | <https://github.com/kevva/shebang-command#readme> |
| shebang-regex | 3.0.0 | MIT | <https://github.com/sindresorhus/shebang-regex#readme> |
| side-channel | 1.1.1 | MIT | <https://github.com/ljharb/side-channel#readme> |
| side-channel-list | 1.0.1 | MIT | <https://github.com/ljharb/side-channel-list#readme> |
| side-channel-map | 1.0.1 | MIT | <https://github.com/ljharb/side-channel-map#readme> |
| side-channel-weakmap | 1.0.2 | MIT | <https://github.com/ljharb/side-channel-weakmap#readme> |
| sonic-boom | 4.2.1 | MIT | <https://github.com/pinojs/sonic-boom#readme> |
| split2 | 4.2.0 | ISC | <https://github.com/mcollina/split2#readme> |
| statuses | 2.0.2 | MIT | <https://github.com/jshttp/statuses#readme> |
| stream-shift | 1.0.3 | MIT | <https://github.com/mafintosh/stream-shift> |
| string_decoder | 1.3.0 | MIT | <https://github.com/nodejs/string_decoder> |
| thread-stream | 4.2.1 | MIT | <https://github.com/mcollina/thread-stream#readme> |
| toad-cache | 3.7.4 | MIT | <https://github.com/kibertoad/toad-cache> |
| toidentifier | 1.0.1 | MIT | <https://github.com/component/toidentifier#readme> |
| type-is | 2.1.0 | MIT | <https://github.com/jshttp/type-is#readme> |
| undici-types | 6.21.0 | MIT | <https://undici.nodejs.org> |
| unpipe | 1.0.0 | MIT | <https://github.com/stream-utils/unpipe#readme> |
| util-deprecate | 1.0.2 | MIT | <https://github.com/TooTallNate/util-deprecate> |
| vary | 1.1.2 | MIT | <https://github.com/jshttp/vary#readme> |
| which | 2.0.2 | ISC | <https://github.com/isaacs/node-which#readme> |
| wrappy | 1.0.2 | ISC | <https://github.com/npm/wrappy> |
| ws | 8.23.0 | MIT | <https://github.com/websockets/ws> |
| xtend | 4.0.2 | MIT | <https://github.com/Raynos/xtend> |
| y-protocols | 1.0.7 | MIT | <https://github.com/yjs/y-protocols#readme> |
| yjs | 13.6.33 | MIT | <https://docs.yjs.dev> |
| zod | 4.6.7 | MIT | <https://zod.dev> |
| zod-to-json-schema | 3.25.2 | ISC | <https://github.com/StefanTerdell/zod-to-json-schema#readme> |

## Build tools that are also in the server image

| Package | Version | Licence | Link |
|---|---|---|---|
| @types/jsonwebtoken | 9.0.10 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/jsonwebtoken> |
| @types/ms | 2.1.0 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/ms> |
| @types/nodemailer | 8.0.2 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/nodemailer> |
| @types/pg | 8.23.1 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/pg> |
| typescript | 5.9.3 | Apache-2.0 | <https://www.typescriptlang.org/> |

## Appendix: licence texts for the web app

The web app is served as combined files, so the licence texts of its packages are repeated here. Identical texts are
given once, under the names of all packages that carry them. E-mail addresses are left out.

### @fontsource-variable/inter 5.3.0

~~~~text
Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter) Inter-Italic[opsz,wght].ttf: Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
~~~~

### @fontsource-variable/noto-sans 5.3.0

~~~~text
Copyright 2022 The Noto Project Authors (https://github.com/notofonts/latin-greek-cyrillic) NotoSans-Italic[wdth,wght].ttf: Copyright 2022 The Noto Project Authors (https://github.com/notofonts/latin-greek-cyrillic)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
~~~~

### @fontsource-variable/noto-sans-mono 5.3.0

~~~~text
Copyright 2022 The Noto Project Authors (https://github.com/notofonts/latin-greek-cyrillic)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
~~~~

### @popperjs/core 2.11.8

~~~~text
The MIT License (MIT)

Copyright (c) 2019 Federico Zivolo

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

### @remirror/core-constants 3.0.0, prosemirror-trailing-node 3.0.0

~~~~text
MIT License

Copyright (c) 2019-2022, Remirror Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### @types/hast 2.3.10, @types/linkify-it 5.0.0, @types/markdown-it 14.2.0, @types/mdurl 2.0.0, @types/unist 2.0.11, @types/use-sync-external-store 0.0.6

~~~~text
MIT License

    Copyright (c) Microsoft Corporation.

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE
~~~~

### argparse 2.0.1

~~~~text
A. HISTORY OF THE SOFTWARE
==========================

Python was created in the early 1990s by Guido van Rossum at Stichting
Mathematisch Centrum (CWI, see http://www.cwi.nl) in the Netherlands
as a successor of a language called ABC.  Guido remains Python's
principal author, although it includes many contributions from others.

In 1995, Guido continued his work on Python at the Corporation for
National Research Initiatives (CNRI, see http://www.cnri.reston.va.us)
in Reston, Virginia where he released several versions of the
software.

In May 2000, Guido and the Python core development team moved to
BeOpen.com to form the BeOpen PythonLabs team.  In October of the same
year, the PythonLabs team moved to Digital Creations, which became
Zope Corporation.  In 2001, the Python Software Foundation (PSF, see
https://www.python.org/psf/) was formed, a non-profit organization
created specifically to own Python-related Intellectual Property.
Zope Corporation was a sponsoring member of the PSF.

All Python releases are Open Source (see http://www.opensource.org for
the Open Source Definition).  Historically, most, but not all, Python
releases have also been GPL-compatible; the table below summarizes
the various releases.

    Release         Derived     Year        Owner       GPL-
                    from                                compatible? (1)

    0.9.0 thru 1.2              1991-1995   CWI         yes
    1.3 thru 1.5.2  1.2         1995-1999   CNRI        yes
    1.6             1.5.2       2000        CNRI        no
    2.0             1.6         2000        BeOpen.com  no
    1.6.1           1.6         2001        CNRI        yes (2)
    2.1             2.0+1.6.1   2001        PSF         no
    2.0.1           2.0+1.6.1   2001        PSF         yes
    2.1.1           2.1+2.0.1   2001        PSF         yes
    2.1.2           2.1.1       2002        PSF         yes
    2.1.3           2.1.2       2002        PSF         yes
    2.2 and above   2.1.1       2001-now    PSF         yes

Footnotes:

(1) GPL-compatible doesn't mean that we're distributing Python under
    the GPL.  All Python licenses, unlike the GPL, let you distribute
    a modified version without making your changes open source.  The
    GPL-compatible licenses make it possible to combine Python with
    other software that is released under the GPL; the others don't.

(2) According to Richard Stallman, 1.6.1 is not GPL-compatible,
    because its license has a choice of law clause.  According to
    CNRI, however, Stallman's lawyer has told CNRI's lawyer that 1.6.1
    is "not incompatible" with the GPL.

Thanks to the many outside volunteers who have worked under Guido's
direction to make these releases possible.


B. TERMS AND CONDITIONS FOR ACCESSING OR OTHERWISE USING PYTHON
===============================================================

PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2
--------------------------------------------

1. This LICENSE AGREEMENT is between the Python Software Foundation
("PSF"), and the Individual or Organization ("Licensee") accessing and
otherwise using this software ("Python") in source or binary form and
its associated documentation.

2. Subject to the terms and conditions of this License Agreement, PSF hereby
grants Licensee a nonexclusive, royalty-free, world-wide license to reproduce,
analyze, test, perform and/or display publicly, prepare derivative works,
distribute, and otherwise use Python alone or in any derivative version,
provided, however, that PSF's License Agreement and PSF's notice of copyright,
i.e., "Copyright (c) 2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009, 2010,
2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020 Python Software Foundation;
All Rights Reserved" are retained in Python alone or in any derivative version
prepared by Licensee.

3. In the event Licensee prepares a derivative work that is based on
or incorporates Python or any part thereof, and wants to make
the derivative work available to others as provided herein, then
Licensee hereby agrees to include in any such work a brief summary of
the changes made to Python.

4. PSF is making Python available to Licensee on an "AS IS"
basis.  PSF MAKES NO REPRESENTATIONS OR WARRANTIES, EXPRESS OR
IMPLIED.  BY WAY OF EXAMPLE, BUT NOT LIMITATION, PSF MAKES NO AND
DISCLAIMS ANY REPRESENTATION OR WARRANTY OF MERCHANTABILITY OR FITNESS
FOR ANY PARTICULAR PURPOSE OR THAT THE USE OF PYTHON WILL NOT
INFRINGE ANY THIRD PARTY RIGHTS.

5. PSF SHALL NOT BE LIABLE TO LICENSEE OR ANY OTHER USERS OF PYTHON
FOR ANY INCIDENTAL, SPECIAL, OR CONSEQUENTIAL DAMAGES OR LOSS AS
A RESULT OF MODIFYING, DISTRIBUTING, OR OTHERWISE USING PYTHON,
OR ANY DERIVATIVE THEREOF, EVEN IF ADVISED OF THE POSSIBILITY THEREOF.

6. This License Agreement will automatically terminate upon a material
breach of its terms and conditions.

7. Nothing in this License Agreement shall be deemed to create any
relationship of agency, partnership, or joint venture between PSF and
Licensee.  This License Agreement does not grant permission to use PSF
trademarks or trade name in a trademark sense to endorse or promote
products or services of Licensee, or any third party.

8. By copying, installing or otherwise using Python, Licensee
agrees to be bound by the terms and conditions of this License
Agreement.


BEOPEN.COM LICENSE AGREEMENT FOR PYTHON 2.0
-------------------------------------------

BEOPEN PYTHON OPEN SOURCE LICENSE AGREEMENT VERSION 1

1. This LICENSE AGREEMENT is between BeOpen.com ("BeOpen"), having an
office at 160 Saratoga Avenue, Santa Clara, CA 95051, and the
Individual or Organization ("Licensee") accessing and otherwise using
this software in source or binary form and its associated
documentation ("the Software").

2. Subject to the terms and conditions of this BeOpen Python License
Agreement, BeOpen hereby grants Licensee a non-exclusive,
royalty-free, world-wide license to reproduce, analyze, test, perform
and/or display publicly, prepare derivative works, distribute, and
otherwise use the Software alone or in any derivative version,
provided, however, that the BeOpen Python License is retained in the
Software, alone or in any derivative version prepared by Licensee.

3. BeOpen is making the Software available to Licensee on an "AS IS"
basis.  BEOPEN MAKES NO REPRESENTATIONS OR WARRANTIES, EXPRESS OR
IMPLIED.  BY WAY OF EXAMPLE, BUT NOT LIMITATION, BEOPEN MAKES NO AND
DISCLAIMS ANY REPRESENTATION OR WARRANTY OF MERCHANTABILITY OR FITNESS
FOR ANY PARTICULAR PURPOSE OR THAT THE USE OF THE SOFTWARE WILL NOT
INFRINGE ANY THIRD PARTY RIGHTS.

4. BEOPEN SHALL NOT BE LIABLE TO LICENSEE OR ANY OTHER USERS OF THE
SOFTWARE FOR ANY INCIDENTAL, SPECIAL, OR CONSEQUENTIAL DAMAGES OR LOSS
AS A RESULT OF USING, MODIFYING OR DISTRIBUTING THE SOFTWARE, OR ANY
DERIVATIVE THEREOF, EVEN IF ADVISED OF THE POSSIBILITY THEREOF.

5. This License Agreement will automatically terminate upon a material
breach of its terms and conditions.

6. This License Agreement shall be governed by and interpreted in all
respects by the law of the State of California, excluding conflict of
law provisions.  Nothing in this License Agreement shall be deemed to
create any relationship of agency, partnership, or joint venture
between BeOpen and Licensee.  This License Agreement does not grant
permission to use BeOpen trademarks or trade names in a trademark
sense to endorse or promote products or services of Licensee, or any
third party.  As an exception, the "BeOpen Python" logos available at
http://www.pythonlabs.com/logos.html may be used according to the
permissions granted on that web page.

7. By copying, installing or otherwise using the software, Licensee
agrees to be bound by the terms and conditions of this License
Agreement.


CNRI LICENSE AGREEMENT FOR PYTHON 1.6.1
---------------------------------------

1. This LICENSE AGREEMENT is between the Corporation for National
Research Initiatives, having an office at 1895 Preston White Drive,
Reston, VA 20191 ("CNRI"), and the Individual or Organization
("Licensee") accessing and otherwise using Python 1.6.1 software in
source or binary form and its associated documentation.

2. Subject to the terms and conditions of this License Agreement, CNRI
hereby grants Licensee a nonexclusive, royalty-free, world-wide
license to reproduce, analyze, test, perform and/or display publicly,
prepare derivative works, distribute, and otherwise use Python 1.6.1
alone or in any derivative version, provided, however, that CNRI's
License Agreement and CNRI's notice of copyright, i.e., "Copyright (c)
1995-2001 Corporation for National Research Initiatives; All Rights
Reserved" are retained in Python 1.6.1 alone or in any derivative
version prepared by Licensee.  Alternately, in lieu of CNRI's License
Agreement, Licensee may substitute the following text (omitting the
quotes): "Python 1.6.1 is made available subject to the terms and
conditions in CNRI's License Agreement.  This Agreement together with
Python 1.6.1 may be located on the Internet using the following
unique, persistent identifier (known as a handle): 1895.22/1013.  This
Agreement may also be obtained from a proxy server on the Internet
using the following URL: http://hdl.handle.net/1895.22/1013".

3. In the event Licensee prepares a derivative work that is based on
or incorporates Python 1.6.1 or any part thereof, and wants to make
the derivative work available to others as provided herein, then
Licensee hereby agrees to include in any such work a brief summary of
the changes made to Python 1.6.1.

4. CNRI is making Python 1.6.1 available to Licensee on an "AS IS"
basis.  CNRI MAKES NO REPRESENTATIONS OR WARRANTIES, EXPRESS OR
IMPLIED.  BY WAY OF EXAMPLE, BUT NOT LIMITATION, CNRI MAKES NO AND
DISCLAIMS ANY REPRESENTATION OR WARRANTY OF MERCHANTABILITY OR FITNESS
FOR ANY PARTICULAR PURPOSE OR THAT THE USE OF PYTHON 1.6.1 WILL NOT
INFRINGE ANY THIRD PARTY RIGHTS.

5. CNRI SHALL NOT BE LIABLE TO LICENSEE OR ANY OTHER USERS OF PYTHON
1.6.1 FOR ANY INCIDENTAL, SPECIAL, OR CONSEQUENTIAL DAMAGES OR LOSS AS
A RESULT OF MODIFYING, DISTRIBUTING, OR OTHERWISE USING PYTHON 1.6.1,
OR ANY DERIVATIVE THEREOF, EVEN IF ADVISED OF THE POSSIBILITY THEREOF.

6. This License Agreement will automatically terminate upon a material
breach of its terms and conditions.

7. This License Agreement shall be governed by the federal
intellectual property law of the United States, including without
limitation the federal copyright law, and, to the extent such
U.S. federal law does not apply, by the law of the Commonwealth of
Virginia, excluding Virginia's conflict of law provisions.
Notwithstanding the foregoing, with regard to derivative works based
on Python 1.6.1 that incorporate non-separable material that was
previously distributed under the GNU General Public License (GPL), the
law of the Commonwealth of Virginia shall govern this License
Agreement only as to issues arising under or with respect to
Paragraphs 4, 5, and 7 of this License Agreement.  Nothing in this
License Agreement shall be deemed to create any relationship of
agency, partnership, or joint venture between CNRI and Licensee.  This
License Agreement does not grant permission to use CNRI trademarks or
trade name in a trademark sense to endorse or promote products or
services of Licensee, or any third party.

8. By clicking on the "ACCEPT" button where indicated, or by copying,
installing or otherwise using Python 1.6.1, Licensee agrees to be
bound by the terms and conditions of this License Agreement.

        ACCEPT


CWI LICENSE AGREEMENT FOR PYTHON 0.9.0 THROUGH 1.2
--------------------------------------------------

Copyright (c) 1991 - 1995, Stichting Mathematisch Centrum Amsterdam,
The Netherlands.  All rights reserved.

Permission to use, copy, modify, and distribute this software and its
documentation for any purpose and without fee is hereby granted,
provided that the above copyright notice appear in all copies and that
both that copyright notice and this permission notice appear in
supporting documentation, and that the name of Stichting Mathematisch
Centrum or CWI not be used in advertising or publicity pertaining to
distribution of the software without specific, written prior
permission.

STICHTING MATHEMATISCH CENTRUM DISCLAIMS ALL WARRANTIES WITH REGARD TO
THIS SOFTWARE, INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS, IN NO EVENT SHALL STICHTING MATHEMATISCH CENTRUM BE LIABLE
FOR ANY SPECIAL, INDIRECT OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT
OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
~~~~

### commander 15.1.0

~~~~text
(The MIT License)

Copyright (c) 2011 TJ Holowaychuk

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

### crelt 1.0.7

~~~~text
Copyright (C) 2020 by Marijn Haverbeke

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### entities 4.5.0

~~~~text
Copyright (c) Felix Böhm
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS,
EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
~~~~

### escape-string-regexp 4.0.0

~~~~text
MIT License

Copyright (c) Sindre Sorhus (https://sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

### fast-deep-equal 3.1.3

~~~~text
MIT License

Copyright (c) 2017 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### fault 2.0.1

~~~~text
(The MIT License)

Copyright (c) 2015 Titus Wormer

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

### fflate 0.8.3

~~~~text
MIT License

Copyright (c) 2026 Arjun Barrett

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### heic-to 1.6.7

~~~~text
heic-to is free software: you can redistribute it and/or modify
it under the terms of the GNU Lesser General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

heic-to is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Lesser General Public License for more details.

---------------------------------------------------------------

GNU LESSER GENERAL PUBLIC LICENSE
                       Version 3, 29 June 2007

 Copyright (C) 2007 Free Software Foundation, Inc. <https://fsf.org/>
 Everyone is permitted to copy and distribute verbatim copies
 of this license document, but changing it is not allowed.


  This version of the GNU Lesser General Public License incorporates
the terms and conditions of version 3 of the GNU General Public
License, supplemented by the additional permissions listed below.

  0. Additional Definitions.

  As used herein, "this License" refers to version 3 of the GNU Lesser
General Public License, and the "GNU GPL" refers to version 3 of the GNU
General Public License.

  "The Library" refers to a covered work governed by this License,
other than an Application or a Combined Work as defined below.

  An "Application" is any work that makes use of an interface provided
by the Library, but which is not otherwise based on the Library.
Defining a subclass of a class defined by the Library is deemed a mode
of using an interface provided by the Library.

  A "Combined Work" is a work produced by combining or linking an
Application with the Library.  The particular version of the Library
with which the Combined Work was made is also called the "Linked
Version".

  The "Minimal Corresponding Source" for a Combined Work means the
Corresponding Source for the Combined Work, excluding any source code
for portions of the Combined Work that, considered in isolation, are
based on the Application, and not on the Linked Version.

  The "Corresponding Application Code" for a Combined Work means the
object code and/or source code for the Application, including any data
and utility programs needed for reproducing the Combined Work from the
Application, but excluding the System Libraries of the Combined Work.

  1. Exception to Section 3 of the GNU GPL.

  You may convey a covered work under sections 3 and 4 of this License
without being bound by section 3 of the GNU GPL.

  2. Conveying Modified Versions.

  If you modify a copy of the Library, and, in your modifications, a
facility refers to a function or data to be supplied by an Application
that uses the facility (other than as an argument passed when the
facility is invoked), then you may convey a copy of the modified
version:

   a) under this License, provided that you make a good faith effort to
   ensure that, in the event an Application does not supply the
   function or data, the facility still operates, and performs
   whatever part of its purpose remains meaningful, or

   b) under the GNU GPL, with none of the additional permissions of
   this License applicable to that copy.

  3. Object Code Incorporating Material from Library Header Files.

  The object code form of an Application may incorporate material from
a header file that is part of the Library.  You may convey such object
code under terms of your choice, provided that, if the incorporated
material is not limited to numerical parameters, data structure
layouts and accessors, or small macros, inline functions and templates
(ten or fewer lines in length), you do both of the following:

   a) Give prominent notice with each copy of the object code that the
   Library is used in it and that the Library and its use are
   covered by this License.

   b) Accompany the object code with a copy of the GNU GPL and this license
   document.

  4. Combined Works.

  You may convey a Combined Work under terms of your choice that,
taken together, effectively do not restrict modification of the
portions of the Library contained in the Combined Work and reverse
engineering for debugging such modifications, if you also do each of
the following:

   a) Give prominent notice with each copy of the Combined Work that
   the Library is used in it and that the Library and its use are
   covered by this License.

   b) Accompany the Combined Work with a copy of the GNU GPL and this license
   document.

   c) For a Combined Work that displays copyright notices during
   execution, include the copyright notice for the Library among
   these notices, as well as a reference directing the user to the
   copies of the GNU GPL and this license document.

   d) Do one of the following:

       0) Convey the Minimal Corresponding Source under the terms of this
       License, and the Corresponding Application Code in a form
       suitable for, and under terms that permit, the user to
       recombine or relink the Application with a modified version of
       the Linked Version to produce a modified Combined Work, in the
       manner specified by section 6 of the GNU GPL for conveying
       Corresponding Source.

       1) Use a suitable shared library mechanism for linking with the
       Library.  A suitable mechanism is one that (a) uses at run time
       a copy of the Library already present on the user's computer
       system, and (b) will operate properly with a modified version
       of the Library that is interface-compatible with the Linked
       Version.

   e) Provide Installation Information, but only if you would otherwise
   be required to provide such information under section 6 of the
   GNU GPL, and only to the extent that such information is
   necessary to install and execute a modified version of the
   Combined Work produced by recombining or relinking the
   Application with a modified version of the Linked Version. (If
   you use option 4d0, the Installation Information must accompany
   the Minimal Corresponding Source and Corresponding Application
   Code. If you use option 4d1, you must provide the Installation
   Information in the manner specified by section 6 of the GNU GPL
   for conveying Corresponding Source.)

  5. Combined Libraries.

  You may place library facilities that are a work based on the
Library side by side in a single library together with other library
facilities that are not Applications and are not covered by this
License, and convey such a combined library under terms of your
choice, if you do both of the following:

   a) Accompany the combined library with a copy of the same work based
   on the Library, uncombined with any other library facilities,
   conveyed under the terms of this License.

   b) Give prominent notice with the combined library that part of it
   is a work based on the Library, and explaining where to find the
   accompanying uncombined form of the same work.

  6. Revised Versions of the GNU Lesser General Public License.

  The Free Software Foundation may publish revised and/or new versions
of the GNU Lesser General Public License from time to time. Such new
versions will be similar in spirit to the present version, but may
differ in detail to address new problems or concerns.

  Each version is given a distinguishing version number. If the
Library as you received it specifies that a certain numbered version
of the GNU Lesser General Public License "or any later version"
applies to it, you have the option of following the terms and
conditions either of that published version or of any later version
published by the Free Software Foundation. If the Library as you
received it does not specify a version number of the GNU Lesser
General Public License, you may choose any version of the GNU Lesser
General Public License ever published by the Free Software Foundation.

  If the Library as you received it specifies that a proxy can decide
whether future versions of the GNU Lesser General Public License shall
apply, that proxy's public statement of acceptance of any version is
permanent authorization for you to choose that version for the
Library.
~~~~

### highlight.js 11.8.0

~~~~text
BSD 3-Clause License

Copyright (c) 2006, Ivan Sagalaev.
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

* Neither the name of the copyright holder nor the names of its
  contributors may be used to endorse or promote products derived from
  this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
~~~~

### is-buffer 2.0.5

~~~~text
The MIT License (MIT)

Copyright (c) Feross Aboukhadijeh

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### isomorphic.js 0.2.5

~~~~text
The MIT License (MIT)

Copyright (c) 2020 Kevin Jahns.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### js-tokens 4.0.0

~~~~text
The MIT License (MIT)

Copyright (c) 2014, 2015, 2016, 2017, 2018 Simon Lydell

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### katex 0.19.1

~~~~text
The MIT License (MIT)

Copyright (c) 2013-2020 Khan Academy and other contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### lib0 0.2.120, y-prosemirror 1.3.7, y-protocols 1.0.7

~~~~text
The MIT License (MIT)

Copyright (c) 2019 Kevin Jahns.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### linkify-it 5.0.2

~~~~text
Copyright (c) 2015 Vitaly Puzrin.

Permission is hereby granted, free of charge, to any person
obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.
~~~~

### linkifyjs 4.4.0

~~~~text
Copyright (c) 2024 Nick Frasser

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### loose-envify 1.4.0

~~~~text
The MIT License (MIT)

Copyright (c) 2015 Andres Suarez

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### lowlight 2.9.0, nspell 2.1.5

~~~~text
(The MIT License)

Copyright (c) 2016 Titus Wormer

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

### markdown-it 14.3.3

~~~~text
Copyright (c) 2014 Vitaly Puzrin, Alex Kocharin.

Permission is hereby granted, free of charge, to any person
obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.
~~~~

### marked 12.0.2

~~~~text
# License information

## Contribution License Agreement

If you contribute code to this project, you are implicitly allowing your code
to be distributed under the MIT license. You are also implicitly verifying that
all code is your original work. `</legalese>`

## Marked

Copyright (c) 2018+, MarkedJS (https://github.com/markedjs/)
Copyright (c) 2011-2018, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

## Markdown

Copyright © 2004, John Gruber
http://daringfireball.net/
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
* Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
* Neither the name “Markdown” nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

This software is provided by the copyright holders and contributors “as is” and any express or implied warranties, including, but not limited to, the implied warranties of merchantability and fitness for a particular purpose are disclaimed. In no event shall the copyright owner or contributors be liable for any direct, indirect, incidental, special, exemplary, or consequential damages (including, but not limited to, procurement of substitute goods or services; loss of use, data, or profits; or business interruption) however caused and on any theory of liability, whether in contract, strict liability, or tort (including negligence or otherwise) arising in any way out of the use of this software, even if advised of the possibility of such damage.
~~~~

### mdurl 2.1.0

~~~~text
Copyright (c) 2015 Vitaly Puzrin, Alex Kocharin.

Permission is hereby granted, free of charge, to any person
obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

--------------------------------------------------------------------------------

.parse() is based on Joyent's node.js `url` code:

Copyright Joyent, Inc. and other Node contributors. All rights reserved.
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.
~~~~

### orderedmap 2.1.1, w3c-keyname 2.2.8

~~~~text
Copyright (C) 2016 by Marijn Haverbeke and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### prosemirror-changeset 2.4.6

~~~~text
Copyright (C) 2017 by Marijn Haverbeke and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### prosemirror-collab 1.3.1, prosemirror-commands 1.7.2, prosemirror-dropcursor 1.8.4, prosemirror-gapcursor 1.4.1, prosemirror-history 1.5.1, prosemirror-inputrules 1.6.0, prosemirror-keymap 1.2.3, prosemirror-markdown 1.13.9, prosemirror-menu 1.3.2, prosemirror-model 1.25.13, prosemirror-schema-basic 1.2.5, prosemirror-schema-list 1.6.0, prosemirror-state 1.4.4, prosemirror-transform 1.12.5, prosemirror-view 1.42.9

~~~~text
Copyright (C) 2015-2017 by Marijn Haverbeke and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### prosemirror-tables 1.8.5

~~~~text
Copyright (C) 2015-2016 by Marijn Haverbeke and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### punycode.js 2.3.1, uc.micro 2.1.0

~~~~text
Copyright Mathias Bynens <https://mathiasbynens.be/>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
~~~~

### react 18.3.1, react-dom 18.3.1, scheduler 0.23.2

~~~~text
MIT License

Copyright (c) Facebook, Inc. and its affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### rope-sequence 1.3.4

~~~~text
Copyright (C) 2016 by Marijn Haverbeke

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
~~~~

### tippy.js 6.3.7

~~~~text
MIT License

Copyright (c) 2017-present atomiks

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### use-sync-external-store 1.7.0

~~~~text
MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### yjs 13.6.33

~~~~text
The MIT License (MIT)

Copyright (c) 2023
  - Kevin Jahns.
  - Chair of Computer Science 5 (Databases & Information Systems), RWTH Aachen University, Germany

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### zod 4.6.7

~~~~text
MIT License

Copyright (c) 2025 Colin McDonnell

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~~

### Packages without a licence file

These packages name their licence in `package.json` but ship no licence file; see their links above:
@tiptap/core (MIT), @tiptap/extension-blockquote (MIT), @tiptap/extension-bold (MIT), @tiptap/extension-bubble-menu (MIT), @tiptap/extension-bullet-list (MIT), @tiptap/extension-code (MIT), @tiptap/extension-code-block (MIT), @tiptap/extension-code-block-lowlight (MIT), @tiptap/extension-collaboration (MIT), @tiptap/extension-collaboration-cursor (MIT), @tiptap/extension-color (MIT), @tiptap/extension-document (MIT), @tiptap/extension-drag-handle (MIT), @tiptap/extension-drag-handle-react (MIT), @tiptap/extension-dropcursor (MIT), @tiptap/extension-floating-menu (MIT), @tiptap/extension-gapcursor (MIT), @tiptap/extension-hard-break (MIT), @tiptap/extension-heading (MIT), @tiptap/extension-highlight (MIT), @tiptap/extension-history (MIT), @tiptap/extension-horizontal-rule (MIT), @tiptap/extension-italic (MIT), @tiptap/extension-link (MIT), @tiptap/extension-list-item (MIT), @tiptap/extension-mention (MIT), @tiptap/extension-node-range (MIT), @tiptap/extension-ordered-list (MIT), @tiptap/extension-paragraph (MIT), @tiptap/extension-placeholder (MIT), @tiptap/extension-strike (MIT), @tiptap/extension-table (MIT), @tiptap/extension-table-cell (MIT), @tiptap/extension-table-header (MIT), @tiptap/extension-table-row (MIT), @tiptap/extension-text (MIT), @tiptap/extension-text-style (MIT), @tiptap/extension-typography (MIT), @tiptap/extension-underline (MIT), @tiptap/pm (MIT), @tiptap/react (MIT), @tiptap/starter-kit (MIT), @tiptap/suggestion (MIT), format (MIT).
