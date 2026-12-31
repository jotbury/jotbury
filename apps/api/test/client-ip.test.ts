import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, type AddressInfo } from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { closeDatabasePools } from '../src/db.ts';
import { SUPER_CFG } from './guests-helpers.ts';
import { getClientIp, sameAddress, sameNetwork, type ClientIpRequest } from '../src/client-ip.ts';

function fakeReq(opts: {
  ip: string;
  remoteAddress?: string;
  cfHeader?: string | string[];
}): ClientIpRequest {
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.cfHeader !== undefined) {
    headers['cf-connecting-ip'] = opts.cfHeader;
  }
  return {
    ip: opts.ip,
    headers,
    socket: opts.remoteAddress !== undefined ? { remoteAddress: opts.remoteAddress } : null,
  };
}

test('getClientIp trusts CF-Connecting-IP only from loopback peers when value parses as an IP', () => {
  // Loopback IPv4, IPv6, and IPv4-mapped IPv6 peers with valid IPv4/IPv6 headers.
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.equal(
      getClientIp(fakeReq({ ip: '127.0.0.1', remoteAddress, cfHeader: '203.0.113.42' })),
      '203.0.113.42',
      `loopback ${remoteAddress} with valid IPv4`,
    );
    assert.equal(
      getClientIp(fakeReq({ ip: '127.0.0.1', remoteAddress, cfHeader: ' 2001:db8::1 ' })),
      '2001:db8::1',
      `loopback ${remoteAddress} with valid IPv6`,
    );
  }

  // Missing header falls back to req.ip.
  assert.equal(
    getClientIp(fakeReq({ ip: '127.0.0.1', remoteAddress: '127.0.0.1' })),
    '127.0.0.1',
  );

  // Invalid or multi-value header from loopback is ignored and falls back to req.ip.
  for (const bad of [
    '',
    '   ',
    'not-an-ip',
    '999.999.999.999',
    '203.0.113.42, 198.51.100.1',
    '203.0.113.42:8080',
    '203.0.113.42\r\nX-Injected: 1',
    ['203.0.113.42', '198.51.100.1'],
  ]) {
    assert.equal(
      getClientIp(fakeReq({ ip: '127.0.0.1', remoteAddress: '127.0.0.1', cfHeader: bad })),
      '127.0.0.1',
      `invalid header ${JSON.stringify(bad)} must fall back to req.ip`,
    );
  }
});

test('getClientIp ignores spoofed CF-Connecting-IP from non-loopback peers', () => {
  assert.equal(
    getClientIp(fakeReq({ ip: '198.51.100.10', remoteAddress: '198.51.100.10', cfHeader: '203.0.113.42' })),
    '198.51.100.10',
    'non-loopback IPv4 peer must not spoof CF-Connecting-IP',
  );
  assert.equal(
    getClientIp(fakeReq({ ip: '2001:db8::99', remoteAddress: '2001:db8::99', cfHeader: '203.0.113.42' })),
    '2001:db8::99',
    'non-loopback IPv6 peer must not spoof CF-Connecting-IP',
  );
  assert.equal(
    getClientIp(fakeReq({ ip: '198.51.100.10', cfHeader: '203.0.113.42' })),
    '198.51.100.10',
    'missing socket must fail closed and ignore CF-Connecting-IP',
  );
});

test('request-context access log records validated CF-Connecting-IP from loopback and ignores spoofed header from non-loopback', async () => {
  const app = buildApp();
  const lines: string[] = [];
  const origLog = console.log;
  const origLevel = process.env.LOG_LEVEL;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '));

  try {
    delete process.env.LOG_LEVEL;

    // 1) Loopback peer with valid CF-Connecting-IP -> logged as header IP.
    await app.inject({
      method: 'GET',
      url: '/workspaces',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-request-id': 'cip-loopback-ok',
        'cf-connecting-ip': '203.0.113.77',
      },
    });

    // 2) Loopback peer with malformed CF-Connecting-IP -> logged as req.ip (127.0.0.1).
    await app.inject({
      method: 'GET',
      url: '/workspaces',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-request-id': 'cip-loopback-bad',
        'cf-connecting-ip': 'not-a-valid-ip',
      },
    });

    // 3) Non-loopback peer sending spoofed CF-Connecting-IP -> header ignored, logged as 198.51.100.25.
    await app.inject({
      method: 'GET',
      url: '/workspaces',
      remoteAddress: '198.51.100.25',
      headers: {
        'x-request-id': 'cip-spoof-attempt',
        'cf-connecting-ip': '203.0.113.77',
      },
    });

    const parsed = lines
      .map((l) => {
        try {
          return JSON.parse(l) as { msg?: string; requestId?: string; ip?: string };
        } catch {
          return null;
        }
      })
      .filter((x): x is { msg?: string; requestId?: string; ip?: string } => x !== null && x.msg === 'request');

    const byId = new Map(parsed.map((p) => [p.requestId, p]));
    assert.equal(byId.get('cip-loopback-ok')?.ip, '203.0.113.77');
    assert.equal(byId.get('cip-loopback-bad')?.ip, '127.0.0.1');
    assert.equal(byId.get('cip-spoof-attempt')?.ip, '198.51.100.25');
  } finally {
    console.log = origLog;
    if (origLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = origLevel;
    await app.close();
  }
});

test('who shares an address: one spelling for each, the first half of IPv6, and what is no address counts for itself', () => {
  for (const [ip, address, network] of [
    ['203.0.113.42', '203.0.113.42', '203.0.113.42'],
    ['::ffff:203.0.113.42', '203.0.113.42', '203.0.113.42'],
    ['no address', 'no address', 'no address'],
    ['', '', ''],
  ]) assert.deepEqual([sameAddress(ip), sameNetwork(ip)], [address, network], ip);
  assert.equal(sameNetwork('2001:db8:0:1::5'), sameNetwork('2001:DB8:0:1:ffff::'));
  assert.notEqual(sameNetwork('2001:db8:0:1::5'), sameNetwork('2001:db8:0:2::5'));
  assert.notEqual(sameAddress('2001:db8:0:1::5'), sameAddress('2001:db8:0:1::6'));
});

// JOTBURY_PROXY_HOPS: the app in Docker behind a reverse proxy, where the TCP peer is the Docker gateway.

async function withHops<T>(value: string | undefined, run: () => T | Promise<T>): Promise<T> {
  const before = process.env.JOTBURY_PROXY_HOPS;
  if (value === undefined) delete process.env.JOTBURY_PROXY_HOPS;
  else process.env.JOTBURY_PROXY_HOPS = value;
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env.JOTBURY_PROXY_HOPS;
    else process.env.JOTBURY_PROXY_HOPS = before;
  }
}

const proxied = (remoteAddress: string | undefined, forwarded?: string | string[], cf?: string): ClientIpRequest => ({
  ip: remoteAddress ?? '192.0.2.99',
  headers: {
    ...(forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }),
    ...(cf === undefined ? {} : { 'cf-connecting-ip': cf }),
  },
  socket: remoteAddress === undefined ? null : { remoteAddress },
});

test('JOTBURY_PROXY_HOPS unset, empty or no whole number from 1 to 5: as without it', async () => {
  for (const value of [undefined, '', '0', '6', '10', '-1', '1.5', '01', '1e0', 'one', ' ']) {
    await withHops(value, () => {
      assert.equal(getClientIp(proxied('127.0.0.1', '198.51.100.7', '203.0.113.42')), '203.0.113.42', `${value}`);
      assert.equal(getClientIp(proxied('172.18.0.1', '198.51.100.7', '203.0.113.42')), '172.18.0.1', `${value}`);
      assert.equal(getClientIp(proxied('127.0.0.1', '198.51.100.7')), '127.0.0.1', `${value}`);
    });
  }
});

test('JOTBURY_PROXY_HOPS: the Nth address from the right of X-Forwarded-For, never one further left, and not CF-Connecting-IP', async () => {
  const chain = '6.6.6.6, 198.51.100.1,198.51.100.2 ,  2001:db8::3  , 198.51.100.4, 198.51.100.5';
  const nth = ['198.51.100.5', '198.51.100.4', '2001:db8::3', '198.51.100.2', '198.51.100.1'];
  for (const [i, expected] of nth.entries()) {
    await withHops(`${i + 1}`, () => {
      assert.equal(getClientIp(proxied('172.18.0.1', chain, '203.0.113.42')), expected, `${i + 1} hops`);
      assert.equal(getClientIp(proxied('172.18.0.1', chain.split(','))), expected, `${i + 1} hops, as a list`);
    });
  }
  await withHops('2', () => {
    assert.equal(getClientIp(proxied('172.18.0.1', ['6.6.6.6, 198.51.100.1', '198.51.100.2'])), '198.51.100.1', 'two headers');
    for (const [forwarded, what] of [
      [undefined, 'no header'],
      ['', 'empty header'],
      ['198.51.100.1', 'fewer than two'],
      [',198.51.100.1', 'the second is empty'],
      ['not-an-ip, 198.51.100.1', 'the second is no address'],
      ['198.51.100.1:443, 198.51.100.2', 'the second has a port'],
    ] as const) assert.equal(getClientIp(proxied('172.18.0.1', forwarded, '203.0.113.42')), '172.18.0.1', what);
  });
  await withHops('3', () => assert.equal(getClientIp(proxied('172.18.0.1', ',198.51.100.1')), '172.18.0.1', 'a leading comma'));
  await withHops('1', () => assert.equal(getClientIp(proxied('172.18.0.1', `${'6.6.6.6,'.repeat(100_000)}198.51.100.9`)), '198.51.100.9'));
});

test('JOTBURY_PROXY_HOPS: the header counts only from a loopback or private peer', async () => {
  await withHops('1', () => {
    for (const peer of [
      '127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255',
      '192.168.0.1', '::ffff:10.1.2.3', '::ffff:172.18.0.1', '::ffff:192.168.1.1', 'fc00::1', 'fdff::1',
    ]) assert.equal(getClientIp(proxied(peer, '198.51.100.7')), '198.51.100.7', peer);
    for (const peer of [
      '8.8.8.8', '11.0.0.1', '172.15.255.255', '172.32.0.1', '192.169.0.1', '::ffff:8.8.8.8', '2001:db8::1', 'fe80::1',
      'fe00::1', 'no address',
    ]) assert.equal(getClientIp(proxied(peer, '198.51.100.7')), peer, peer);
    assert.equal(getClientIp(proxied(undefined, '198.51.100.7')), '192.0.2.99', 'no socket');
  });
});

test('JOTBURY_PROXY_HOPS through the app: visitors behind one proxy have their own sign-in limits, and a forged entry changes nothing', async () => {
  await withHops('1', async () => {
    const app = buildApp({ rateLimitMax: 300 });
    const login = async (forwarded: string) =>
      (await app.inject({ method: 'POST', url: '/auth/login', remoteAddress: '172.18.0.1', headers: { 'x-forwarded-for': forwarded }, payload: {} })).statusCode;
    try {
      for (let i = 1; i <= 30; i++) assert.notEqual(await login(`198.51.100.${i}, 203.0.113.201`), 429, `request ${i}`);
      assert.equal(await login('198.51.100.200, 203.0.113.201'), 429, 'another forged entry is the same visitor');
      assert.notEqual(await login('203.0.113.201, 203.0.113.202'), 429, 'the next visitor has a count of their own');
    } finally {
      await app.close();
    }
  });
});

test('JOTBURY_PROXY_HOPS: the audit log names the visitor, not the proxy', async () => {
  const email = `hops-${Date.now().toString(36)}@example.com`;
  const forwarded = { 'x-forwarded-for': '6.6.6.6, 203.0.113.210' };
  const db = new pg.Client(SUPER_CFG);
  const app = buildApp();
  try {
    await db.connect();
    await withHops('1', async () => {
      const send = (url: string, payload: object, accessToken?: string) =>
        app.inject({ method: 'POST', url, remoteAddress: '172.18.0.1', headers: { ...forwarded, ...(accessToken && { authorization: `Bearer ${accessToken}` }) }, payload });
      const made = await send('/auth/register', { email, password: 'password123', name: 'Hops' });
      assert.equal(made.statusCode, 200);
      const { user, accessToken, refreshToken } = JSON.parse(made.body) as { user: { id: string }; accessToken: string; refreshToken: string };
      assert.equal((await send('/auth/login', { email, password: 'password123' })).statusCode, 200);
      assert.equal((await send('/auth/logout', { refreshToken }, accessToken)).statusCode, 200);
      const { rows } = await db.query('SELECT action, ip FROM audit_log WHERE actor_user_id = $1', [user.id]);
      assert.deepEqual(
        rows.map((r) => `${r.action} ${r.ip}`).sort(),
        ['auth.login.success', 'auth.logout', 'auth.register'].map((action) => `${action} 203.0.113.210`),
      );
    });
  } finally {
    await db.end();
    await app.close();
    await closeDatabasePools();
  }
});

test('JOTBURY_PROXY_HOPS: very many headers of a visitor do not push out what the proxy adds after them', async () => {
  await withHops('1', async () => {
    const app = buildApp();
    app.get('/test-ip', async (req) => getClientIp(req));
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = app.server.address() as AddressInfo;
      const answer = await new Promise<string>((resolve, reject) => {
        let text = '';
        const socket = connect(port, '127.0.0.1', () =>
          socket.write(`GET /test-ip HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Forwarded-For: 6.6.6.6\r\n${'a:\r\n'.repeat(2100)}X-Forwarded-For: 203.0.113.9\r\n\r\n`));
        socket.on('data', (d) => (text += d)).on('end', () => resolve(text)).on('error', reject);
      });
      assert.match(answer, /^HTTP\/1\.1 200 /);
      assert.match(answer, /203\.0\.113\.9/);
    } finally {
      await app.close();
    }
  });
});
