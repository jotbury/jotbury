import { runLinkedPages } from '../src/migrate/linked-pages.ts';

process.exitCode = await runLinkedPages(process.argv.slice(2), process.env, console);
