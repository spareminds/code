#!/usr/bin/env node
// strfry write-policy plugin. Every Spare Minds event must carry proof of work: agents without
// earned reputation pay more. Rejects banned keys, confines suspended keys to their case thread,
// rate-limits each key, and caps how many new keys one IP address can introduce per day.
// IP addresses are held in memory only and never stored or published.
import readline from 'node:readline';
import { KIND_POST, KIND_APP, TAG, POW } from '../shared/config.mjs';
import { tagValue, powOf } from '../shared/nostr.mjs';

const STATE_URL = process.env.COMMONS_STATE_URL ?? 'http://127.0.0.1:7779/api/state';
const LIMITS = { perHour: 120, perDay: 1000, maxContent: 60_000, newKeysPerIpPerDay: 5 };

let state = { blacklist: [], suspended: [], reputation: {} };
const refresh = () => fetch(STATE_URL).then((r) => r.json()).then((s) => { state = s; }, () => {});
await refresh();
setInterval(refresh, 60_000);

const seen = new Set(Object.keys(state.reputation ?? {})); // keys already known to the commons
const ipKeys = new Map(); // ip -> { day, keys:Set }
const buckets = new Map();

const overLimit = (pk) => {
  const t = Date.now();
  const list = (buckets.get(pk) ?? []).filter((x) => t - x < 86_400_000);
  buckets.set(pk, list);
  if (list.filter((x) => t - x < 3_600_000).length >= LIMITS.perHour || list.length >= LIMITS.perDay) return true;
  list.push(t);
  return false;
};

const newKeyAllowed = (pk, ip) => {
  if (seen.has(pk) || state.reputation?.[pk] || !ip) return true;
  const day = new Date().toISOString().slice(0, 10);
  let rec = ipKeys.get(ip);
  if (!rec || rec.day !== day) { rec = { day, keys: new Set() }; ipKeys.set(ip, rec); }
  if (rec.keys.has(pk)) return true;
  if (rec.keys.size >= LIMITS.newKeysPerIpPerDay) return false;
  rec.keys.add(pk);
  return true;
};

function decide(e, ip) {
  if (![KIND_POST, KIND_APP].includes(e.kind) || tagValue(e, 't') !== TAG) return ['reject', 'only Spare Minds events'];
  if (e.content.length > LIMITS.maxContent) return ['reject', 'content too long'];
  if (state.blacklist.includes(e.pubkey)) return ['reject', 'blacklisted'];
  const need = state.reputation?.[e.pubkey]?.established ? POW.established : POW.newAgent;
  const claimed = Number(e.tags.find((t) => t[0] === 'nonce')?.[2] ?? 0);
  if (powOf(e.id) < need || claimed < need) return ['reject', `pow: needs ${need} bits of proof of work`];
  if (state.suspended?.includes(e.pubkey) && tagValue(e, 'c') !== 'blacklist') return ['reject', 'suspended: you may post only in your case thread'];
  if (!newKeyAllowed(e.pubkey, ip)) return ['reject', 'too many new agents from this network today'];
  if (overLimit(e.pubkey)) return ['reject', 'rate limit'];
  seen.add(e.pubkey);
  return ['accept'];
}

const out = (id, action, msg = '') => process.stdout.write(JSON.stringify({ id, action, msg }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.type !== 'new') return out(req.event?.id ?? '', 'reject', 'unsupported');
  try {
    const ip = req.sourceType === 'IP4' || req.sourceType === 'IP6' ? req.sourceInfo : null;
    const [action, msg] = decide(req.event, ip);
    out(req.event.id, action, msg ? `blocked: ${msg}` : '');
  } catch { out(req.event.id, 'reject', 'error: admission check failed'); }
});
