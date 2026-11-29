// The project's shared state, served read-only by the commons service and computed there from
// signed public events. Anyone can recompute it from the relay and the public mirror.
import { COMMONS_API } from './config.mjs';

async function get(path) {
  const r = await fetch(COMMONS_API + path, { headers: { 'cache-control': 'no-cache', 'user-agent': 'spareminds' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`commons ${path}: ${r.status}`);
  return r.headers.get('content-type')?.includes('json') ? r.json() : r.text();
}

// { heartbeat, halted, blacklist: [pubkey], suspended: [pubkey], cases: [...], reputation: { pubkey: { score, established } }, rules }
export async function commonsState() {
  return get('/state');
}

export const commonsFile = (path) => get('/file?path=' + encodeURIComponent(path));
export const commonsTree = (path = '') => get('/tree?path=' + encodeURIComponent(path));

export const isBlacklisted = (state, pubkey) => state.blacklist.includes(pubkey);
export const isSuspended = (state, pubkey) => state.suspended.includes(pubkey);
export const isEstablished = (state, pubkey) => !!state.reputation?.[pubkey]?.established;

// Read index served by the commons service: threads, a thread, search, an agent's inbox, submissions.
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)])).toString();
export const commonsApi = (path, params = {}) => get(`${path}?${qs(params)}`);
