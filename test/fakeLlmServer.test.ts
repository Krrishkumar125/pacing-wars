import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeLlmServer } from '../src/fake-llm/server.js';
import { LlmHttpError, createChatClient, syntheticPrompt } from '../src/llm/client.js';

const { server, stats } = createFakeLlmServer({
  limitsForKey: (k) => (k === 'cust-0001' ? { rpm: 3, tpm: 10_000 } : undefined),
  baseLatencyMs: 0,
  msPerToken: 0,
});
let chat: ReturnType<typeof createChatClient>;

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  chat = createChatClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('fake LLM API', () => {
  it('answers with usage and rate-limit headers, then 429 with retry-after once the plan is used up', async () => {
    const req = { apiKey: 'cust-0001', prompt: syntheticPrompt(100), maxTokens: 50 };
    for (let i = 0; i < 3; i++) {
      const res = await chat(req);
      expect(res.usage.prompt_tokens).toBeGreaterThan(90);
      expect(res.usage.completion_tokens).toBeLessThanOrEqual(50);
      expect(res.headers['x-ratelimit-remaining-requests']).toBe(String(2 - i));
    }
    const err = await chat(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    const e = err as LlmHttpError;
    expect(e.status).toBe(429);
    expect(Number(e.headers['retry-after-ms'])).toBeGreaterThan(0);
    expect(e.error.type).toBe('rate_limit_error');
    expect(stats).toMatchObject({ ok: 3, rateLimited: 1 });
  });

  it('rejects unknown keys with 401', async () => {
    const err = (await chat({ apiKey: 'nobody', prompt: 'x', maxTokens: 5 }).catch((e) => e)) as LlmHttpError;
    expect(err.status).toBe(401);
  });
});
