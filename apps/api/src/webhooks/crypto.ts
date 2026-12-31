import crypto from 'node:crypto';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const CIPHERTEXT_VERSION = 'v1';
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export class WebhooksDisabledError extends Error {
  constructor() {
    super('webhooks are disabled (WEBHOOK_SECRET_KEY is not configured)');
  }
}

/**
 * Parse WEBHOOK_SECRET_KEY from the environment (must be a strict 32-byte base64 key).
 * Returns null when missing or malformed — never falls back to a weak or static key.
 */
export function getWebhookSecretKey(): Buffer | null {
  const raw = process.env.WEBHOOK_SECRET_KEY?.trim();
  if (!raw || !BASE64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== KEY_BYTES) return null;
  return buf;
}

export function isWebhooksConfigured(): boolean {
  return getWebhookSecretKey() !== null;
}

/** Generate a cryptographically random 32-byte base64url signing secret (shown once). */
export function generateWebhookSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** Encrypt a webhook signing secret with AES-256-GCM using WEBHOOK_SECRET_KEY. */
export function encryptWebhookSecret(plaintext: string): string {
  const key = getWebhookSecretKey();
  if (!key) throw new WebhooksDisabledError();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CIPHERTEXT_VERSION}:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

/** Decrypt a stored AES-256-GCM webhook signing secret for outbound HMAC signing. */
export function decryptWebhookSecret(stored: string): string {
  const key = getWebhookSecretKey();
  if (!key) throw new WebhooksDisabledError();
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== CIPHERTEXT_VERSION) {
    throw new Error('invalid encrypted webhook secret format');
  }
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
    throw new Error('invalid encrypted webhook secret parameters');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** Compute X-Jotbury-Signature header value: sha256=HMAC-SHA256(secret, `${timestamp}.${body}`). */
export function signWebhookPayload(secret: string, timestamp: string, body: string): string {
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');
  return `sha256=${mac}`;
}

/**
 * Inbound hook signature v2: sha256=HMAC-SHA256(secret, `${timestamp}.${deliveryId}.${body}`). Unlike v1 it also covers
 * the X-Jotbury-Delivery id, so the id is authenticated and alone identifies the event for replay protection (WH-10).
 */
export function signWebhookPayloadV2(secret: string, timestamp: string, deliveryId: string, body: string): string {
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${deliveryId}.${body}`, 'utf8')
    .digest('hex');
  return `sha256=${mac}`;
}
