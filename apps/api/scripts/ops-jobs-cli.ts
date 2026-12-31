import { runCli } from './ops-jobs.ts';

process.exitCode = await runCli(process.argv.slice(2), process.env, console);
