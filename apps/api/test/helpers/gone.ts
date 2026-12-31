import { once } from 'node:events';
import net from 'node:net';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { until } from './live-editor.ts';

/** The first lines of a request with a JSON body; `framing` says how long that is. */
export const head = ({ method, url, token }: { method: string; url: string; token: string | null }, ...framing: string[]): string =>
  [`${method} ${url} HTTP/1.1`, 'host: localhost', 'content-type: application/json', ...(token ? [`authorization: Bearer ${token}`] : []), ...framing, '', ''].join('\r\n');

export const whole = (to: Parameters<typeof head>[0], body: string): string => head(to, `content-length: ${Buffer.byteLength(body)}`) + body;

/** Sends the bytes and is gone, as a tab that is closed, at once or when `first` is over; returns once the server has seen that. */
export async function sendAndLeave(server: Server, bytes: string, how: 'end' | 'reset', first?: (socket: net.Socket) => Promise<unknown>): Promise<void> {
  let there: net.Socket | undefined;
  server.once('connection', (socket: net.Socket) => (there = socket));
  const socket = net.connect((server.address() as AddressInfo).port, '127.0.0.1');
  socket.on('error', () => {}).write(bytes);
  await first?.(socket);
  if (how === 'end') socket.end();
  else {
    // A reset throws away what the server has not taken from the network yet, so it has to have everything.
    await until('all of it is with the server', () => there?.bytesRead === Buffer.byteLength(bytes));
    socket.resetAndDestroy();
  }
  await until('the server has seen that the sender is gone', () => there?.closed === true);
}

/** The status of the answer that comes on this connection. */
export async function answered(socket: net.Socket): Promise<number> {
  const [answer] = await once(socket, 'data', { signal: AbortSignal.timeout(15_000) });
  return Number(/^HTTP\/1.1 (\d+)/.exec(String(answer))![1]);
}

/** While `run` runs, the database does not say who a caller is, nor what a link allows. */
export async function withoutAnswers(client: pg.Client, run: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query('LOCK TABLE users, api_tokens, connections, page_shares IN ACCESS EXCLUSIVE MODE');
    await run();
  } finally {
    await client.query('ROLLBACK');
  }
}
