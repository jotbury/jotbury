import test from 'node:test';
import assert from 'node:assert/strict';
import { logError, logInfo, logWarn, scrub } from '../src/log.ts';

test('scrub redacts JWT, Bearer, secret key-value pairs, emails, and long hex/base64url runs', () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0In0', 'abcDEF123456'].join('.') /* fake, built at runtime */;
  assert.equal(scrub(`bad token ${jwt} here`), 'bad token [redacted] here');

  assert.equal(scrub('auth failed: Bearer super-secret-tok'), 'auth failed: [redacted]');
  assert.equal(scrub('db error password=hunter2 on host'), 'db error [redacted] on host');
  assert.equal(scrub('failed token=abc123 and SECRET: xyz'), 'failed [redacted] and [redacted]');
  assert.equal(scrub('user alice@example.com failed'), 'user [redacted] failed');

  const hex40 = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  assert.equal(scrub(`id=${hex40}`), 'id=[redacted]');
});

test('scrub collapses newline injection to first line and strips control chars', () => {
  const injected = 'x\n{"level":"info"}';
  assert.equal(scrub(injected), 'x');
  assert.equal(scrub('a\tb\x00c'), 'a b c');
  assert.equal(scrub('word '.repeat(20), 10), 'word word ');
});

test('logError writes one JSON line with scrubbed string fields', () => {
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
  try {
    logError({
      msg: 'unhandled error',
      error: 'secret detail token=abc123\nsecond line',
      frames: ['  at fn (file.ts:1:1) Bearer xyz'],
    });
  } finally {
    console.error = orig;
  }
  assert.equal(logged.length, 1);
  assert.equal(logged[0].includes('\n'), false);
  const parsed = JSON.parse(logged[0]) as {
    level: string;
    ts: string;
    msg: string;
    error: string;
    frames: string[];
  };
  assert.equal(parsed.level, 'error');
  assert.ok(parsed.ts);
  assert.equal(parsed.msg, 'unhandled error');
  assert.ok(parsed.error.includes('secret detail'));
  assert.equal(parsed.error.includes('abc123'), false);
  assert.equal(parsed.error.includes('second line'), false);
  assert.equal(parsed.frames[0].includes('xyz'), false);
});

test('logInfo and logWarn write structured JSON lines with scrubbed strings and preserved trace ids', () => {
  const infoLines: string[] = [];
  const warnLines: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origLevel = process.env.LOG_LEVEL;
  console.log = (...args: unknown[]) => {
    infoLines.push(args.map(String).join(' '));
  };
  console.warn = (...args: unknown[]) => {
    warnLines.push(args.map(String).join(' '));
  };
  try {
    delete process.env.LOG_LEVEL;
    const reqId = '550e8400-e29b-41d4-a716-446655440000';
    const userId = '660e8400-e29b-41d4-a716-446655440001';
    logInfo({
      msg: 'request',
      requestId: reqId,
      userId,
      detail: 'email alice@example.com Bearer tok123',
    });
    logWarn({
      msg: 'client error',
      requestId: reqId,
      ref: '550E8400',
      message: 'boom password=hunter2',
    });

    assert.equal(infoLines.length, 1);
    const info = JSON.parse(infoLines[0]) as Record<string, unknown>;
    assert.equal(info.level, 'info');
    assert.equal(info.requestId, reqId);
    assert.equal(info.userId, userId);
    assert.equal(String(info.detail).includes('alice@example.com'), false);
    assert.equal(String(info.detail).includes('tok123'), false);

    assert.equal(warnLines.length, 1);
    const warn = JSON.parse(warnLines[0]) as Record<string, unknown>;
    assert.equal(warn.level, 'warn');
    assert.equal(warn.requestId, reqId);
    assert.equal(warn.ref, '550E8400');
    assert.equal(String(warn.message).includes('hunter2'), false);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    if (origLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = origLevel;
  }
});

test('LOG_LEVEL=error suppresses logInfo lines while keeping logError', () => {
  const infoLines: string[] = [];
  const errLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origLevel = process.env.LOG_LEVEL;
  console.log = (...args: unknown[]) => {
    infoLines.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    errLines.push(args.map(String).join(' '));
  };
  try {
    process.env.LOG_LEVEL = 'error';
    logInfo({ msg: 'request', route: '/workspaces' });
    logError({ msg: 'unhandled error', route: '/workspaces' });
    assert.equal(infoLines.length, 0, 'info must be suppressed when LOG_LEVEL=error');
    assert.equal(errLines.length, 1, 'error must still be emitted when LOG_LEVEL=error');
  } finally {
    console.log = origLog;
    console.error = origErr;
    if (origLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = origLevel;
  }
});
