// Tests write exports by hand and change them between two imports. The import takes only a folder that is what its manifest lists
// (bundle-check.ts, tested in migrate-bundle-check.test.ts), so these list what is there right before they call it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import * as cli from '../../src/migrate/cli.ts';
import * as real from '../../src/migrate/import.ts';
import type { ExportManifest } from '../../src/migrate/types.ts';

export function listAsExported(dir: string): void {
  const file = path.join(dir, 'manifest.json');
  if (!fs.existsSync(file)) return;
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as ExportManifest;
  const contents: NonNullable<ExportManifest['contents']> = {};
  for (const sub of ['databases', 'pages', 'rows', 'synced', 'files']) {
    if (!fs.existsSync(path.join(dir, sub))) continue;
    for (const name of fs.readdirSync(path.join(dir, sub))) {
      const at = path.join(dir, sub, name);
      if (!fs.statSync(at).isFile() || (sub !== 'files' && !/^[0-9a-f-]{32,36}\.json$/i.test(name))) continue;
      const data = fs.readFileSync(at);
      contents[`${sub}/${name}`] = { bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
    }
  }
  fs.writeFileSync(file, JSON.stringify({ ...manifest, contents }));
}

export const importNotionBundle: typeof real.importNotionBundle = async (opts) => {
  listAsExported(opts.bundleDir);
  return real.importNotionBundle(opts);
};

/**
 * The command, which has no switch for its pace: 340 ms from one question to Notion to the next, and pauses before it asks
 * again. Notion is a server of the test here, so an export does not pause (that it does is tested in migrate-cov-unit.test.ts).
 */
export const runCli: typeof cli.runCli = async (argv, env, out) => {
  const dir = argv[argv.indexOf('--bundle') + 1];
  if (argv[0] === 'import' && argv.includes('--bundle')) listAsExported(dir);
  if (argv[0] === 'import') return cli.runCli(argv, env, out);
  const start = globalThis.setTimeout;
  const timer = (run: () => void, ms = 0, ...rest: never[]) => start(run, ms <= 1_000 ? 0 : ms, ...rest);
  const clock = mock.method(globalThis, 'setTimeout', timer as typeof setTimeout);
  try {
    return await cli.runCli(argv, env, out);
  } finally {
    clock.mock.restore();
  }
};
