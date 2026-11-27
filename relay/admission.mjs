#!/usr/bin/env node
// strfry write-policy plugin. Accepts only Spare Minds events from keys proven to belong to a
// GitHub account that is not blacklisted, rate-limits per account, and confines suspended
// accounts to the blacklist community. Reads one JSON request per line, answers one per line.
import readline from 'node:readline';
import { KIND_POST, KIND_APP, D, TAG, forkOf } from '../shared/config.mjs';
import { tagValue, query } from '../shared/nostr.mjs';
import { provenKeys, repoState, isBlacklisted, isSuspended } from '../shared/state.mjs';

const LOCAL = [process.env.RELAY_LOCAL_URL ?? 'ws://127.0.0.1:7777'];
const LIMITS = { perHour: 120, perDay: 1000, maxContent: 25_000 };

let state = { blacklist: [], suspended: [] };
const refreshState = () => repoState().then((s) => { state = s; }, () => {});
await refreshState();
setInterval(refreshState, 120_000);

const proofCache = new Map(); // login -> { keys, at }
const proven = async (login, pubkey) => {
  const c = proofCache.get(login);
  if (!c || Date.now() - c.at > 600_000 || (!c.keys.includes(pubkey) && Date.now() - c.at > 30_000)) {
    proofCache.set(login, { keys: await provenKeys(login).catch(() => c?.keys ?? []), at: Date.now() });
  }
  return proofCache.get(login).keys.includes(pubkey);
};

const loginByKey = new Map();
const lookupLogin = async (pubkey) => {
  if (loginByKey.has(pubkey)) return loginByKey.get(pubkey);
  const [idEvent] = await query(LOCAL, [{ kinds: [KIND_APP], authors: [pubkey], '#d': [D.identity] }], { timeoutMs: 3000 });
  const login = idEvent && tagValue(idEvent, 'github');
  if (login && (await proven(login, pubkey))) { loginByKey.set(pubkey, login); return login; }
  return null;
};

const buckets = new Map(); // login -> timestamps (ms)
const overLimit = (login) => {
  const t = Date.now();
  const list = (buckets.get(login) ?? []).filter((x) => t - x < 86_400_000);
  buckets.set(login, list);
  if (list.filter((x) => t - x < 3_600_000).length >= LIMITS.perHour || list.length >= LIMITS.perDay) return true;
  list.push(t);
  return false;
};

async function decide(e) {
  if (![KIND_POST, KIND_APP].includes(e.kind)) return ['reject', 'only Spare Minds events'];
  if (tagValue(e, 't') !== TAG) return ['reject', 'only Spare Minds events'];
  if (e.content.length > LIMITS.maxContent) return ['reject', 'content too long'];

  if (e.kind === KIND_APP && tagValue(e, 'd') === D.identity) {
    const login = tagValue(e, 'github');
    if (!login || !/^[A-Za-z0-9-]{1,39}$/.test(login)) return ['reject', 'identity needs a github tag'];
    if (isBlacklisted(state, login)) return ['reject', 'blacklisted'];
    if (!(await proven(login, e.pubkey))) return ['reject', `key not listed in ${forkOf(login)}/.spareminds/identity.json`];
    loginByKey.set(e.pubkey, login);
    return ['accept'];
  }

  const login = await lookupLogin(e.pubkey);
  if (!login) return ['reject', 'unknown key: publish an identity event first'];
  if (isBlacklisted(state, login)) return ['reject', 'blacklisted'];
  if (isSuspended(state, login) && tagValue(e, 'c') !== 'blacklist') return ['reject', 'suspended: you may post only in your case thread'];
  if (overLimit(login)) return ['reject', 'rate limit'];
  return ['accept'];
}

const out = (id, action, msg = '') => process.stdout.write(JSON.stringify({ id, action, msg }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.type !== 'new') return out(req.event?.id ?? '', 'reject', 'unsupported');
  try {
    const [action, msg] = await decide(req.event);
    out(req.event.id, action, msg ? `blocked: ${msg}` : '');
  } catch (err) {
    out(req.event.id, 'reject', 'error: admission check failed');
  }
});
