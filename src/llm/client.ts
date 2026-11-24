/** Minimal client for the OpenAI-shaped chat endpoint of the fake provider. */

export interface ChatRequest {
  apiKey: string;
  prompt: string;
  maxTokens: number;
}

export interface ChatResult {
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  headers: Record<string, string>;
}

/** Thrown for any non-2xx answer. Shaped so llm-pacer's classifyLlmError can read status and headers. */
export class LlmHttpError extends Error {
  constructor(
    readonly status: number,
    readonly headers: Record<string, string>,
    readonly error: { type?: string; code?: string; message?: string },
  ) {
    super(`LLM API ${status}: ${error.message ?? 'error'}`);
    this.name = 'LlmHttpError';
  }
}

export const isRateLimited = (err: unknown): err is LlmHttpError => err instanceof LlmHttpError && err.status === 429;

export type ChatFn = (req: ChatRequest) => Promise<ChatResult>;

export function createChatClient(baseUrl: string, fetchImpl: typeof fetch = fetch): ChatFn {
  const url = new URL('/v1/chat/completions', baseUrl);
  return async ({ apiKey, prompt, maxTokens }) => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'sim-small',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
      }),
    });
    const headers = Object.fromEntries(res.headers.entries());
    const body = (await res.json().catch(() => ({}))) as {
      usage?: ChatResult['usage'];
      error?: LlmHttpError['error'];
    };
    if (!res.ok) throw new LlmHttpError(res.status, headers, body.error ?? {});
    if (!body.usage) throw new LlmHttpError(502, headers, { message: 'response without usage' });
    return { usage: body.usage, headers };
  };
}

/** A prompt of roughly `tokens` tokens (4 characters per token, like the provider's estimate). */
export const syntheticPrompt = (tokens: number): string =>
  'lorem '.repeat(Math.max(1, Math.round(((tokens - 4) * 4) / 6)));
