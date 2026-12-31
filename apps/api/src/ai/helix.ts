// OpenAI-compatible client for the self-hosted Helix LLM server (llama.cpp).
//
// Jotbury is the only caller and Helix is loopback-only on the same host, so all page
// content stays on your own server — no external SaaS, no metered cost. The base URL
// is server-side config; the front end never sees it (it only talks to the Jotbury API).
//
// Config (env):
//   HELIX_URL           primary base URL, e.g. http://127.0.0.1:11436
//   HELIX_FALLBACK_URL  optional fallback base URL
//   HELIX_MODEL         model id, default "helix-3.6.1"
//   HELIX_TIMEOUT_MS    per-request timeout, default 120000

export interface HelixConfig {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  fallbackBaseUrl?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
}

// Raised when Helix cannot be reached or returns no usable content. The route maps
// this to a 502 so the client sees a clear "AI unavailable" rather than a crash.
export class HelixUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HelixUnavailableError';
  }
}

export class HelixClient {
  private cfg: HelixConfig;
  constructor(cfg: HelixConfig) {
    this.cfg = cfg;
  }

  private async complete(baseUrl: string, messages: ChatMessage[], opts: ChatOptions): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
    try {
      const url = `${baseUrl.replace(/\/$/, '')}/v1/chat/completions`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.cfg.model,
          messages,
          temperature: opts.temperature ?? 0.3,
          max_tokens: opts.maxTokens ?? 1500,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new HelixUnavailableError(`Helix ${res.status}: ${body.slice(0, 200)}`);
      }
      const data: { choices?: { message?: { content?: string } }[] } = await res.json();
      const text = data.choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new HelixUnavailableError('Helix returned no content');
      return text;
    } catch (e) {
      if (e instanceof HelixUnavailableError) throw e;
      throw new HelixUnavailableError(`Helix request failed: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // Try the primary base URL; on failure, try the fallback (if any) exactly once.
  // This mirrors how the existing Aiden app reaches Helix (AIDEN_HELIX_URL + fallback).
  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
    try {
      return await this.complete(this.cfg.baseUrl, messages, opts);
    } catch (e) {
      if (this.cfg.fallbackBaseUrl) {
        return await this.complete(this.cfg.fallbackBaseUrl, messages, opts);
      }
      throw e;
    }
  }
}

/** The AI server this instance is set up with; undefined or empty: none. */
export function helixBaseUrl(): string | undefined {
  const isTest = process.env.NODE_ENV === 'test';
  return process.env.HELIX_URL ?? (isTest ? 'http://127.0.0.1:0' : undefined);
}

// Build a client from the environment. Read at call time so tests can point it at a mock.
// In test mode with no HELIX_URL set, we default to an unroutable local address so a
// missing config is a loud 502, never a silent call to a real model.
export function clientFromEnv(): HelixClient {
  const baseUrl = helixBaseUrl();
  if (!baseUrl) throw new HelixUnavailableError('HELIX_URL is not configured');
  return new HelixClient({
    baseUrl,
    fallbackBaseUrl: process.env.HELIX_FALLBACK_URL,
    model: process.env.HELIX_MODEL ?? 'helix-3.6.1',
    timeoutMs: Number(process.env.HELIX_TIMEOUT_MS ?? 120000),
  });
}
