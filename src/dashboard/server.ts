/**
 * HTTP server for the live dashboard.
 *
 *   GET  /                  the page
 *   GET  /api/runs          run ids that have a job log, newest first
 *   GET  /api/state?run=ID  everything the page draws
 *   POST /api/kill          {"on": true|false}, only when an admin token was given
 *
 * Listens on 127.0.0.1 only. The kill switch endpoint also needs the
 * x-pacing-wars header, which a page on another site cannot send without CORS.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { DASHBOARD_HTML } from './page.js';
import type { DashboardState } from './state.js';

export interface DashboardDeps {
  listRuns(): Promise<string[]>;
  loadState(runId: string): Promise<DashboardState>;
  /** Present only when the dashboard may change the kill switch. */
  setKillSwitch?: (on: boolean) => Promise<boolean>;
}

const RUN_ID = /^[\w.-]{1,80}$/;

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage, limit = 1024): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createDashboardServer(deps: DashboardDeps): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(DASHBOARD_HTML);
      }
      if (req.method === 'GET' && url.pathname === '/api/runs') return json(res, 200, await deps.listRuns());
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const run = url.searchParams.get('run') ?? '';
        if (!RUN_ID.test(run)) return json(res, 400, { error: 'bad run id' });
        return json(res, 200, await deps.loadState(run));
      }
      if (req.method === 'POST' && url.pathname === '/api/kill') {
        if (!deps.setKillSwitch) return json(res, 403, { error: 'start the dashboard with FLAGSMITH_ADMIN_TOKEN' });
        if (req.headers['x-pacing-wars'] !== '1') return json(res, 403, { error: 'missing x-pacing-wars header' });
        let on: unknown;
        try {
          on = (JSON.parse(await readBody(req)) as { on?: unknown }).on;
        } catch {
          return json(res, 400, { error: 'body must be JSON' });
        }
        if (typeof on !== 'boolean') return json(res, 400, { error: 'on must be true or false' });
        return json(res, 200, { killSwitchOn: await deps.setKillSwitch(on) });
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      return json(res, 500, { error: (err as Error).message });
    }
  });
}
