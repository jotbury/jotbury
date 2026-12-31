import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { resolveDbConfig } from '../../src/db-config.ts';
import { until } from './live-editor.ts';

export interface OwnServer {
  child: ChildProcess;
  url: string;
  exited: Promise<unknown>;
}

/** `node src/server.ts` as in production (request limits on, no webhook worker), on a free port and the test database. */
export async function startServer(env: NodeJS.ProcessEnv): Promise<OwnServer> {
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(free));
    });
  });
  // In production the server has no default address, and `pnpm check` may run without any: it gets those that this process uses.
  const { appUrl, authUrl } = resolveDbConfig(process.env);
  const child = spawn(process.execPath, ['src/server.ts'], {
    cwd: path.resolve(import.meta.dirname, '../..'),
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, APP_DATABASE_URL: appUrl, AUTH_DATABASE_URL: authUrl, NODE_ENV: 'production', PORT: String(port), ...env },
  });
  let output = '';
  child.stdout!.on('data', (d) => (output += d));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await until('the server listens', () => output.includes('jotbury api listening on '));
  return { child, url: `http://127.0.0.1:${port}`, exited };
}
