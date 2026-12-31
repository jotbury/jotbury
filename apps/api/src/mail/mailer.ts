import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import { logError } from '../log.ts';
import { finalizeOutbox, reserveOutbox } from './outbox.ts';

const DEFAULT_MAIL_PORT = 587;
const DEFAULT_MAIL_FROM = 'Jotbury <jotbury-no-reply@example.com>';
const TOTAL_TIMEOUT_MS = 20_000;
const MAX_EMAIL_LEN = 254;
const MAX_LOCAL_LEN = 64;
const MAX_RECIPIENT_PER_HOUR = 5;
const MAX_WORKSPACE_PER_DAY = 200;

// Conservative single-recipient email check (no whitespace, commas, angle brackets, or CR/LF).
const STRICT_EMAIL_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

export class MailInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailInputError';
  }
}

export interface SendMailInput {
  to: string;
  subject: string;
  text: string;
  html: string;
  template: string;
  workspaceId?: string | null;
  userId?: string | null;
}

export interface SendMailResult {
  sent: boolean;
  reason?: string;
  code?: string;
}

export interface MailStatus {
  configured: boolean;
  host: string | null;
  port: number | null;
  from: string;
  publicBaseUrl: string | null;
  relay: 'loopback' | 'external' | null;
}

const LOOPBACK_MAIL_HOSTS = new Set(['127.0.0.1', '::1']);
const LOOPBACK_BASE_URL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isLoopbackMailHost(host: string): boolean {
  return LOOPBACK_MAIL_HOSTS.has(host.trim().toLowerCase());
}

export function getPublicBaseUrl(): string | null {
  const raw = process.env.PUBLIC_BASE_URL?.trim();
  if (!raw) return null;
  const cleaned = raw.replace(/\/+$/, '');
  if (!/^https?:\/\/\S+$/i.test(cleaned)) return null;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol === 'https:') {
    return cleaned;
  }
  if (parsed.protocol === 'http:' && LOOPBACK_BASE_URL_HOSTS.has(parsed.hostname.toLowerCase())) {
    return cleaned;
  }
  return null;
}

export function isMailConfigured(): boolean {
  const host = process.env.MAIL_HOST?.trim();
  const baseUrl = getPublicBaseUrl();
  return Boolean(host && baseUrl);
}

export function getMailStatus(): MailStatus {
  const host = process.env.MAIL_HOST?.trim() || null;
  const fromRaw = process.env.MAIL_FROM?.trim() || DEFAULT_MAIL_FROM;
  const from = /[\r\n]/.test(fromRaw) ? DEFAULT_MAIL_FROM : fromRaw;
  return {
    configured: isMailConfigured(),
    host,
    port: host ? parsePort(process.env.MAIL_PORT) : null,
    from,
    publicBaseUrl: getPublicBaseUrl(),
    relay: host ? (isLoopbackMailHost(host) ? 'loopback' : 'external') : null,
  };
}

export function validateRecipientEmail(to: string): string {
  if (typeof to !== 'string') {
    throw new MailInputError('invalid recipient address');
  }
  if (/[\r\n]/.test(to)) {
    throw new MailInputError('CR/LF not allowed in email headers');
  }
  const trimmedTo = to.trim();
  if (trimmedTo.length === 0 || trimmedTo.length > MAX_EMAIL_LEN) {
    throw new MailInputError('invalid recipient address');
  }
  if (!STRICT_EMAIL_RE.test(trimmedTo)) {
    throw new MailInputError('invalid recipient address');
  }
  const at = trimmedTo.indexOf('@');
  const local = trimmedTo.slice(0, at);
  if (local.length === 0 || local.length > MAX_LOCAL_LEN || local.includes('..')) {
    throw new MailInputError('invalid recipient address');
  }
  return trimmedTo;
}

function validateInput(to: string, subject: string): string {
  const trimmedTo = validateRecipientEmail(to);
  if (typeof subject !== 'string') {
    throw new MailInputError('invalid recipient or subject');
  }
  if (/[\r\n]/.test(subject)) {
    throw new MailInputError('CR/LF not allowed in email headers');
  }
  if (subject.trim().length === 0) {
    throw new MailInputError('subject must not be empty');
  }
  return trimmedTo;
}

function parsePort(raw: string | undefined): number {
  if (!raw) return DEFAULT_MAIL_PORT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65535) {
    return DEFAULT_MAIL_PORT;
  }
  return parsed;
}

function extractSafeCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{2,32}$/i.test(code)) {
      return code;
    }
  }
  return 'UNKNOWN';
}

async function safeFinalizeOutbox(
  userId: string | null,
  reservationId: string,
  template: string,
  status: 'sent' | 'failed' | 'skipped',
  reason: string | null,
): Promise<void> {
  try {
    await finalizeOutbox({ userId, reservationId, status, reason });
  } catch (err) {
    logError({
      msg: 'mail outbox write failed',
      template,
      code: extractSafeCode(err),
    });
  }
}

export async function sendMail(input: SendMailInput): Promise<SendMailResult> {
  const to = validateInput(input.to, input.subject);
  const workspaceId = input.workspaceId ?? null;
  const userId = input.userId ?? null;
  const template = input.template;

  // Test mode with MAIL_HOST unset, or any unconfigured environment: no-op.
  if (!isMailConfigured()) {
    return { sent: false, reason: 'not_configured' };
  }

  const host = process.env.MAIL_HOST!.trim();
  const port = parsePort(process.env.MAIL_PORT);
  const secure = process.env.MAIL_SECURE === 'true';
  const loopback = isLoopbackMailHost(host);
  const insecureTest =
    process.env.NODE_ENV === 'test' && process.env.MAIL_INSECURE_TEST === 'true' && !secure;
  const user = process.env.MAIL_USER?.trim();
  const password = process.env.MAIL_PASSWORD;
  const fromRaw = process.env.MAIL_FROM?.trim() || DEFAULT_MAIL_FROM;
  const from = /[\r\n]/.test(fromRaw) ? DEFAULT_MAIL_FROM : fromRaw;

  // Atomically check per-recipient (5/hour) and per-workspace (200/day) send caps and reserve a slot.
  let reservationId: string;
  try {
    const reservation = await reserveOutbox({
      userId,
      workspaceId,
      template,
      to,
      recipientLimit: MAX_RECIPIENT_PER_HOUR,
      workspaceLimit: MAX_WORKSPACE_PER_DAY,
    });
    if (!reservation.allowed || !reservation.reservationId) {
      return { sent: false, reason: reservation.reason ?? 'rate_limited' };
    }
    reservationId = reservation.reservationId;
  } catch (err) {
    const code = extractSafeCode(err);
    logError({
      msg: 'mail send failed',
      template,
      code,
      host,
    });
    return { sent: false, reason: 'send_failed', code };
  }

  const transportOptions: SMTPTransport.Options = {
    host,
    port,
    secure,
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 15_000,
    ...(insecureTest
      ? { requireTLS: false, ignoreTLS: true }
      : loopback && !secure
        ? { ignoreTLS: true }
        : !secure
          ? { requireTLS: true }
          : {}),
    ...(user ? { auth: { user, pass: password ?? '' } } : {}),
  };
  const transport = nodemailer.createTransport(transportOptions);
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = new Error('mail send timed out') as Error & { code?: string };
        timeoutErr.code = 'ETIMEDOUT';
        reject(timeoutErr);
      }, TOTAL_TIMEOUT_MS);
      timer.unref?.();
    });

    await Promise.race([
      transport.sendMail({
        from,
        to,
        subject: input.subject,
        text: input.text,
        html: input.html,
      }),
      timeoutPromise,
    ]);
  } catch (err) {
    const code = extractSafeCode(err);
    logError({ msg: 'mail send failed', template, code, host });
    await safeFinalizeOutbox(userId, reservationId, template, 'failed', code);
    return { sent: false, reason: code === 'ETIMEDOUT' ? 'timeout' : 'send_failed', code };
  } finally {
    if (timer) clearTimeout(timer);
    transport.close();
  }

  await safeFinalizeOutbox(userId, reservationId, template, 'sent', null);
  return { sent: true };
}
