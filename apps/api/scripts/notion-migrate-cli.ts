import { runCli } from '../src/migrate/cli.ts';

process.exitCode = await runCli(process.argv.slice(2), process.env, console);
