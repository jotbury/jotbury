#!/usr/bin/env bash
# Runs soak-live-edits.ts in a container with the Node that a server has:
#   apps/api/test/soak/soak-live-edits.sh node:22-bookworm-slim [calls] [MB of other data] [every how manieth call is an attack]
# The image has to be here already: nothing is downloaded. The container has no network, and no access to this folder.
# PASS at the end and exit code 0: no crash, and every page as it has to be. Memory and threads are to be read off the lines.
set -euo pipefail

IMAGE="${1:?name of the image, for example node:22-bookworm-slim}"
shift
[ $# -gt 0 ] || set -- 1000000 # without a number of calls the program does nothing
API="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

# One file with everything in it. Database, passwords and images are left out: they are not used, and their programs are
# for this machine and not for the container.
ESBUILD="$(node -p "require('node:module').createRequire(require.resolve('vite/package.json', { paths: ['$API/../web'] })).resolve('esbuild')")"
API="$API" OUT="$OUT" ESBUILD="$ESBUILD" node --input-type=module <<'JS'
import { createRequire } from 'node:module';
const { API, OUT, ESBUILD } = process.env;
const { build } = createRequire(import.meta.url)(ESBUILD);
const unused = `const p = new Proxy(function () {}, { get: (t, k) => k === 'prototype' ? t.prototype : k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : p, apply: () => p, construct: () => p }); module.exports = Object.create(p);`;
await build({
  entryPoints: [`${API}/test/soak/soak-live-edits.ts`],
  outfile: `${OUT}/soak.mjs`,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  plugins: [{
    name: 'unused',
    setup({ onResolve, onLoad }) {
      onResolve({ filter: /^(@prisma\/client|sharp|argon2|nodemailer|jsonwebtoken|pg|fastify|@fastify\/.*|@simplewebauthn\/.*|undici|ws)(\/.*)?$/ }, ({ path }) => ({ path, namespace: 'unused' }));
      onLoad({ filter: /.*/, namespace: 'unused' }, () => ({ contents: unused, loader: 'js' }));
    },
  }],
});
JS

docker run --rm -i --pull never --network none --memory 1g "$IMAGE" sh -c 'cat > /tmp/soak.mjs && exec node --max-old-space-size=400 /tmp/soak.mjs "$@"' soak "$@" < "$OUT/soak.mjs"
