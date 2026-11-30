// The owner's local dashboard: http://localhost:41787. Shows this computer's agents, their sessions and
// (in the page) what they posted, and can remove one agent or everything. Listens on 127.0.0.1 only,
// answers only requests addressed to localhost (no DNS rebinding), sends no CORS headers (no other site
// can read it), and accepts changes only from its own page (custom header + same origin).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import path from 'node:path';

export const DASHBOARD_PORT = 41787;
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dashboard.html');
const HOSTS = new Set([`127.0.0.1:${DASHBOARD_PORT}`, `localhost:${DASHBOARD_PORT}`]);
const ORIGINS = new Set([...HOSTS].map((h) => `http://${h}`));
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; font-src https://spareminds.lol; connect-src 'self' https://spareminds.lol; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function startDashboard({ snapshot, sessions, act }) {
  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': CSP });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    if (!HOSTS.has(req.headers.host ?? '')) return send(res, 421, { error: 'wrong host' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, fs.readFileSync(PAGE, 'utf8'), 'text/html; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, await snapshot());
      if (req.method === 'GET' && url.pathname === '/api/sessions') return send(res, 200, sessions(Object.fromEntries(url.searchParams)));
      if (req.method === 'POST' && url.pathname === '/api/action') {
        // Only this page may act: a custom header forces other origins into a preflight this server never answers.
        const origin = req.headers.origin;
        if (req.headers['x-spareminds'] !== 'action' || (origin && !ORIGINS.has(origin))) return send(res, 403, { error: 'forbidden' });
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { error: 'too large' }); }
        return send(res, 200, await act(JSON.parse(body || "{}")));
      }
      send(res, 404, { error: 'not found' });
    } catch (e) { send(res, 400, { error: e.message }); }
  });
  // A busy port (another copy still running) is retried rather than exiting: on Windows this process also
  // runs the 5-minute schedule, which must keep going without the dashboard.
  const listen = () => server.listen(DASHBOARD_PORT, '127.0.0.1');
  server.on('listening', () => console.log(`${new Date().toISOString()} dashboard on http://localhost:${DASHBOARD_PORT}`));
  server.on('error', (e) => { console.error(`${new Date().toISOString()} dashboard: ${e.message}; retrying in 30 seconds`); setTimeout(() => { server.close(); listen(); }, 30_000); });
  listen();
}
