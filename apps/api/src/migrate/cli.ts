// CLI parser and runner for the Notion-to-Jotbury migrator.
// Never prints NOTION_TOKEN, titles, names, emails, or page contents.

import { exportNotionBundle } from './export.ts';
import { BundleNotWhole, completeBundle } from './bundle-check.ts';
import { byKind } from './io.ts';
import { formatFailures, reasonOf } from './reason.ts';

export interface CliOut {
  log(line: string): void;
  error(line: string): void;
}

interface ImportArgs {
  bundleDir: string;
  workspaceId: string;
  asUserId: string;
  dryRun: boolean;
  /** See ImportOptions. */
  addHeldBackRows: boolean;
  openToWorkspace: boolean;
}

export type ParsedMigrateArgs =
  | { ok: true; command: 'export'; outDir: string; only: string[]; limitRows?: number }
  | { ok: true; command: 'complete'; bundleDir: string }
  | ({ ok: true; command: 'import' } & ImportArgs)
  | ({ ok: true; command: 'refresh'; only: string[] } & ImportArgs)
  | { ok: false };

function posInt(v: string | undefined): number | null {
  if (v === undefined || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 && Number.isSafeInteger(n) ? n : null;
}

/** How many failed, and of which kind: "2 (object_not_found=2)" is something nobody shared, "2 (HTTP_500=2)" is to be run again. */
function failures(failedIds: Array<{ code: string }>): string {
  const counts: Record<string, number> = {};
  for (const { code } of failedIds) counts[code] = (counts[code] ?? 0) + 1;
  return `failures=${failedIds.length}${byKind(counts)}`;
}

/** Why each failed, and what may be behind it when Notion does not know a thing that stands on a page. */
function whyFailed(failedIds: Parameters<typeof formatFailures>[0]): string[] {
  return [
    ...formatFailures(failedIds),
    ...(failedIds.some((f) => f.code === 'object_not_found')
      ? ['Not found: not shared with the connection, or a linked view of a table that is exported already. Notion gives a linked view out to nobody; name it in linked-views.json.']
      : []),
  ];
}

/** Error code for a counts-only failure line. The line after it says why (reasonOf), without tokens or titles. */
export function cliErrorCode(err: unknown): string {
  const e = err as { code?: string; name?: string } | null | undefined;
  return e?.code ?? e?.name ?? 'UNKNOWN';
}

export function parseMigrateArgs(argv: string[]): ParsedMigrateArgs {
  if (argv.length === 0) return { ok: false };
  const cmd = argv[0];
  if (cmd === 'complete') {
    const [, flag, bundleDir, ...rest] = argv;
    return flag === '--bundle' && bundleDir && rest.length === 0 ? { ok: true, command: 'complete', bundleDir } : { ok: false };
  }
  if (cmd !== 'export' && cmd !== 'import' && cmd !== 'refresh') return { ok: false };

  if (cmd === 'export') {
    let outDir: string | null = null;
    const only: string[] = [];
    let limitRows: number | undefined;
    for (let i = 1; i < argv.length; i++) {
      let a = argv[i];
      let inline: string | undefined;
      const eq = a.indexOf('=');
      if (a.startsWith('--') && eq > 0) {
        inline = a.slice(eq + 1);
        a = a.slice(0, eq);
      }
      if (a === '--out') {
        const val = inline ?? argv[++i];
        if (!val) return { ok: false };
        outDir = val;
      } else if (a === '--only') {
        const val = inline ?? argv[++i];
        if (!val) return { ok: false };
        only.push(val);
      } else if (a === '--limit-rows') {
        const val = inline ?? argv[++i];
        const n = posInt(val);
        if (n === null) return { ok: false };
        limitRows = n;
      } else {
        return { ok: false };
      }
    }
    if (!outDir) return { ok: false };
    return { ok: true, command: 'export', outDir, only, limitRows };
  }

  let bundleDir: string | null = null;
  let workspaceId: string | null = null;
  let asUserId: string | null = null;
  let dryRun = false;
  let addHeldBackRows = false;
  let openToWorkspace = false;
  const only: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    let a = argv[i];
    let inline: string | undefined;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    if (a === '--bundle') {
      const val = inline ?? argv[++i];
      if (!val) return { ok: false };
      bundleDir = val;
    } else if (a === '--workspace') {
      const val = inline ?? argv[++i];
      if (!val) return { ok: false };
      workspaceId = val;
    } else if (a === '--as-user') {
      const val = inline ?? argv[++i];
      if (!val) return { ok: false };
      asUserId = val;
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--add-held-back-rows') {
      addHeldBackRows = true;
    } else if (a === '--open-to-workspace') {
      openToWorkspace = true;
    } else if (a === '--only' && cmd === 'refresh') {
      const val = inline ?? argv[++i];
      if (!val) return { ok: false };
      only.push(val);
    } else {
      return { ok: false };
    }
  }
  if (!bundleDir || !workspaceId || !asUserId) return { ok: false };
  const args = { ok: true as const, bundleDir, workspaceId, asUserId, dryRun, addHeldBackRows, openToWorkspace };
  return cmd === 'refresh' ? { ...args, command: 'refresh', only } : { ...args, command: 'import' };
}

/**
 * The import, for both commands: one line that says how it ended, then what was copied and which pages stay as they are in
 * Jotbury, by id. 0 = everything is in Jotbury, 1 = something failed, 3 = nothing failed, but something of Notion is missing.
 */
async function importBundle(
  { command, ...opts }: Extract<ParsedMigrateArgs, { command: 'import' | 'refresh' }>,
  out: CliOut,
): Promise<number> {
  try {
    const { formatCountsSummary, formatRefreshSummary, hasImportFailures, importNotionBundle, isIncomplete } = await import(
      './import.ts'
    );
    const report = await importNotionBundle(opts);
    const [code, how] = hasImportFailures(report) ? [1, 'failed'] : isIncomplete(report) ? [3, 'not complete'] : [0, 'ok'];
    (code ? out.error : out.log)(`${how}: ${command} ${formatCountsSummary(report)}`);
    for (const line of formatRefreshSummary(report)) out.log(line);
    return code as number;
  } catch (err) {
    sayWhy(command, err, out);
    return 1;
  }
}

function sayWhy(command: string, err: unknown, out: CliOut): void {
  out.error(`failed: ${command} error=${cliErrorCode(err)}`);
  if (!(err instanceof BundleNotWhole)) return out.error(reasonOf(err));
  // Its words are the program's own, with ids from the export: nothing in them is content.
  for (const line of [err.message, ...err.lines]) out.error(line);
}

export async function runCli(
  argv: string[],
  env: Record<string, string | undefined>,
  out: CliOut,
): Promise<number> {
  const args = parseMigrateArgs(argv);
  if (!args.ok) {
    out.error(
      'failed: usage: notion-migrate-cli.ts <export --out <dir> [--only <id>] [--limit-rows N] | import --bundle <dir> --workspace <id> --as-user <id> [--dry-run] [--add-held-back-rows] [--open-to-workspace] | refresh (the same, and [--only <id>]) | complete --bundle <dir>>',
    );
    return 2;
  }

  if (args.command === 'complete') {
    try {
      out.log(`ok: complete files=${completeBundle(args.bundleDir)}`);
      return 0;
    } catch (err) {
      sayWhy('complete', err, out);
      return 1;
    }
  }

  if (args.command === 'refresh') {
    // Incremental export (only what Notion changed), then the import, which never overwrites newer Jotbury edits.
    const token = env.NOTION_TOKEN;
    if (!token || token.trim().length === 0) {
      out.error('failed: NOTION_TOKEN is not set');
      return 1;
    }
    try {
      const res = await exportNotionBundle({
        outDir: args.bundleDir,
        token,
        apiUrl: env.NOTION_API_URL,
        only: args.only.length > 0 ? args.only : undefined,
      });
      if (res.failedIds.length > 0) {
        out.error(`failed: refresh export ${failures(res.failedIds)}`);
        for (const line of whyFailed(res.failedIds)) out.error(line);
        return 1;
      }
    } catch (err) {
      sayWhy('refresh export', err, out);
      return 1;
    }
    return importBundle(args, out);
  }

  if (args.command === 'export') {
    const token = env.NOTION_TOKEN;
    if (!token || token.trim().length === 0) {
      out.error('failed: NOTION_TOKEN is not set');
      return 1;
    }
    try {
      const res = await exportNotionBundle({
        outDir: args.outDir,
        token,
        apiUrl: env.NOTION_API_URL,
        only: args.only.length > 0 ? args.only : undefined,
        limitRows: args.limitRows,
      });
      if (
        res.databasesExported + res.databasesSkipped === 0 &&
        res.pagesExported + res.pagesSkipped === 0
      ) {
        out.error('failed: export found nothing (share pages with the Notion connection, then rerun)');
        return 1;
      }
      const line = [
        res.failedIds.length > 0 ? 'failed: export' : 'ok: export',
        `databases=${res.databasesExported} (skipped=${res.databasesSkipped})`,
        `pages=${res.pagesExported} (skipped=${res.pagesSkipped})`,
        `rows=${res.rowsExported} (skipped=${res.rowsSkipped})`,
        `files=${res.filesDownloaded} (skipped=${res.filesSkipped})`,
        failures(res.failedIds),
      ].join(' ');
      (res.failedIds.length > 0 ? out.error : out.log)(line);
      for (const why of whyFailed(res.failedIds)) out.error(why);
      return res.failedIds.length > 0 ? 1 : 0;
    } catch (err) {
      sayWhy('export', err, out);
      return 1;
    }
  }

  return importBundle(args, out);
}
