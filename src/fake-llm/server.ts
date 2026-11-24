/**
 * A fake, rate-limited LLM API with an OpenAI-shaped chat endpoint. No model,
 * no paid calls: it admits or rejects each request against the caller's plan,
 * waits a realistic time, and returns made-up text with token usage.
 *
 *   POST /v1/chat/completions   Authorization: Bearer <customer id>
 *        body { messages: [{role, content}], max_tokens }
 *   GET  /stats                 counters for the results page
 *   GET  /health
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { realClock, type Clock } from '../lib/clock.js';
import { mulberry32, type Rng } from '../lib/random.js';
import { KeyLimiter, type LimiterOptions, type PlanLimits } from './limiter.js';

export interface FakeLlmOptions {
  limitsForKey: (apiKey: string) => PlanLimits | undefined;
  limiter?: LimiterOptions;
  /** Response time = baseLatencyMs + completion tokens * msPerToken. */
  baseLatencyMs?: number;
  msPerToken?: number;
  clock?: Clock;
  rng?: Rng;
}

export interface FakeLlmStats {
  requests: number;
  ok: number;
  rateLimited: number;
  rejectedOther: number;
  tokensCharged: number;
}

export const estimatePromptTokens = (messages: Array<{ content?: unknown }>): number =>
  messages.reduce((n, m) => n + Math.ceil(String(m.content ?? '').length / 4) + 4, 0);

function readJson(req: IncomingMessage, limit = 1_000_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function createFakeLlmServer(opts: FakeLlmOptions): { server: Server; stats: FakeLlmStats } {
  const clock = opts.clock ?? realClock;
  const rng = opts.rng ?? mulberry32(7);
  const baseLatencyMs = opts.baseLatencyMs ?? 200;
  const msPerToken = opts.msPerToken ?? 3;
  const limiters = new Map<string, KeyLimiter>();
  const stats: FakeLlmStats = { requests: 0, ok: 0, rateLimited: 0, rejectedOther: 0, tokensCharged: 0 };

  const handleChat = async (req: IncomingMessage, res: ServerResponse) => {
    stats.requests++;
    const apiKey = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const limits = opts.limitsForKey(apiKey);
    if (!limits) {
      stats.rejectedOther++;
      return send(res, 401, {
        error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'Unknown API key' },
      });
    }
    let body: { messages?: Array<{ content?: unknown }>; max_tokens?: number };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      stats.rejectedOther++;
      return send(res, 400, { error: { type: 'invalid_request_error', message: 'Invalid JSON body' } });
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const maxTokens = Math.max(1, Math.min(4_096, Math.floor(Number(body.max_tokens ?? 256))));
    const promptTokens = estimatePromptTokens(messages);
    const charged = promptTokens + maxTokens;

    let limiter = limiters.get(apiKey);
    if (!limiter) {
      limiter = new KeyLimiter(limits, clock.now(), opts.limiter);
      limiters.set(apiKey, limiter);
    }
    const admission = limiter.admit(charged, clock.now());
    if (!admission.ok) {
      if (admission.reason === 'too_large') {
        stats.rejectedOther++;
        return send(
          res,
          400,
          {
            error: {
              type: 'invalid_request_error',
              code: 'context_too_large',
              message: 'Request is larger than the token limit',
            },
          },
          admission.headers,
        );
      }
      stats.rateLimited++;
      return send(
        res,
        429,
        {
          error: {
            type: 'rate_limit_error',
            code: 'rate_limit_exceeded',
            message: `Rate limit reached on ${admission.reason === 'rpm' ? 'requests' : 'tokens'} per min. Please try again in ${admission.retryAfterMs}ms.`,
          },
        },
        {
          ...admission.headers,
          'retry-after-ms': String(admission.retryAfterMs),
          'retry-after': String(Math.ceil(admission.retryAfterMs / 1000)),
        },
      );
    }

    stats.tokensCharged += charged;
    const completionTokens = Math.max(1, Math.round(maxTokens * (0.5 + rng() * 0.5)));
    await clock.sleep(baseLatencyMs + completionTokens * msPerToken);
    stats.ok++;
    return send(
      res,
      200,
      {
        id: `chatcmpl-sim-${stats.ok}`,
        object: 'chat.completion',
        model: 'sim-small',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Simulated answer.' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      },
      admission.headers,
    );
  };

  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      handleChat(req, res).catch(() => {
        if (!res.headersSent) send(res, 500, { error: { type: 'server_error', message: 'internal error' } });
      });
      return;
    }
    if (req.method === 'GET' && url === '/stats') return send(res, 200, stats);
    if (req.method === 'GET' && url === '/health') return send(res, 200, { ok: true });
    send(res, 404, { error: { message: 'not found' } });
  });
  server.keepAliveTimeout = 65_000;
  return { server, stats };
}
