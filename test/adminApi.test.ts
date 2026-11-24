import { describe, expect, it } from 'vitest';
import { FlagsmithAdminApi, FlagsmithAdminError } from '../src/flagsmith/adminApi.js';

function fakeFetch(routes: Record<string, unknown>) {
  const calls: Array<{ method: string; url: string; body?: unknown; auth?: string }> = [];
  const impl = (async (url: URL, init: RequestInit) => {
    const method = init.method ?? 'GET';
    calls.push({
      method,
      url: url.pathname + url.search,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: (init.headers as Record<string, string>).Authorization,
    });
    const key = `${method} ${url.pathname}${url.search}`;
    if (!(key in routes)) return new Response('{"detail":"nope"}', { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('FlagsmithAdminApi', () => {
  it('switches an existing warehouse connection to the Flagsmith database', async () => {
    const { impl, calls } = fakeFetch({
      'GET /api/v1/environments/k/warehouse-connections/': [{ id: 3, status: 'connected', config: null }],
      'PATCH /api/v1/environments/k/warehouse-connections/3/': {
        id: 3,
        status: 'connected',
        config: { source: 'flagsmith_database' },
      },
    });
    const api = new FlagsmithAdminApi({ apiUrl: 'http://fs/api/v1', token: 't0k', fetchImpl: impl });
    const w = await api.ensureFlagsmithWarehouse('k');
    expect(w.config).toEqual({ source: 'flagsmith_database' });
    expect(calls[1]).toMatchObject({
      method: 'PATCH',
      body: { warehouse_type: 'postgres', config: { source: 'flagsmith_database' } },
      auth: 'Token t0k',
    });
  });

  it('creates a Mean metric only when it does not exist yet', async () => {
    const existing = {
      id: 9,
      name: 'On time',
      aggregation: 'mean',
      direction: 'up',
      definition: { version: 1, event: 'e' },
    };
    const { impl, calls } = fakeFetch({ 'GET /api/v1/environments/k/experiment-metrics/': { results: [existing] } });
    const api = new FlagsmithAdminApi({ apiUrl: 'http://fs/api/v1/', token: 't', fetchImpl: impl });
    const m = await api.ensureMetric('k', {
      name: 'On time',
      description: '',
      aggregation: 'mean',
      direction: 'up',
      event: 'e',
    });
    expect(m.id).toBe(9);
    expect(calls).toHaveLength(1);
  });

  it('raises a typed error with the status', async () => {
    const { impl } = fakeFetch({});
    const api = new FlagsmithAdminApi({ apiUrl: 'http://fs/api/v1/', token: 't', fetchImpl: impl });
    await expect(api.listExperiments('k')).rejects.toBeInstanceOf(FlagsmithAdminError);
  });
});
