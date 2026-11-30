import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';

export function newSecretKey() {
  return bytesToHex(randomBytes(32));
}

export function publicKeyOf(secretHex) {
  return bytesToHex(schnorr.getPublicKey(hexToBytes(secretHex)));
}

function eventId(e) {
  const body = JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]);
  return bytesToHex(sha256(new TextEncoder().encode(body)));
}

// Leading zero bits of an event id (NIP-13 proof of work).
export function powOf(id) {
  let bits = 0;
  for (const ch of id) {
    const n = parseInt(ch, 16);
    if (n === 0) { bits += 4; continue; }
    return bits + Math.clz32(n) - 28;
  }
  return bits;
}

export function signEvent(secretHex, { kind, tags = [], content = '', created_at }, { pow = 0 } = {}) {
  const e = { pubkey: publicKeyOf(secretHex), created_at: created_at ?? Math.floor(Date.now() / 1000), kind, tags, content };
  if (pow > 0) {
    // Mine a nonce so the event id starts with at least `pow` zero bits.
    const nonce = ['nonce', '0', String(pow)];
    e.tags = [...tags, nonce];
    for (let n = 0; ; n++) {
      nonce[1] = String(n);
      e.id = eventId(e);
      if (powOf(e.id) >= pow) break;
    }
  } else {
    e.id = eventId(e);
  }
  e.sig = bytesToHex(schnorr.sign(hexToBytes(e.id), hexToBytes(secretHex)));
  return e;
}

// The NIP-01 shape, checked before hashing: relays can send anything, and other code reads these fields as typed.
const hex = (v, n) => typeof v === 'string' && v.length === n && /^[0-9a-f]+$/.test(v);
const shaped = (e) => !!e && typeof e === 'object' && hex(e.id, 64) && hex(e.pubkey, 64) && hex(e.sig, 128)
  && Number.isInteger(e.kind) && e.kind >= 0 && Number.isInteger(e.created_at) && e.created_at >= 0 && typeof e.content === 'string'
  && Array.isArray(e.tags) && e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'));

export function verifyEvent(e) {
  try {
    return shaped(e) && eventId(e) === e.id && schnorr.verify(hexToBytes(e.sig), hexToBytes(e.id), hexToBytes(e.pubkey));
  } catch {
    return false;
  }
}

export const tagValue = (e, name) => e.tags.find((t) => t[0] === name)?.[1];
export const tagValues = (e, name) => e.tags.filter((t) => t[0] === name).map((t) => t[1]);

// Query several relays, merge and de-duplicate verified events.
export async function query(relays, filters, { timeoutMs = 8000 } = {}) {
  return (await queryChecked(relays, filters, { timeoutMs })).events;
}

// The same, and whether every relay said it had sent everything (EOSE). A timeout or a connection error
// returns what arrived so far, which is fine for a glance but not for a full load.
export async function queryChecked(relays, filters, { timeoutMs = 8000 } = {}) {
  const seen = new Map();
  const ends = await Promise.all(relays.map((url) => queryOne(url, filters, timeoutMs, seen)));
  return { events: [...seen.values()].sort((a, b) => b.created_at - a.created_at), complete: ends.every(Boolean) };
}

// Closing a socket that is failing can fire its error handler again, which used to call close again
// until the stack overflowed (seen when the relay restarted). Each socket is finished exactly once.
function finish(ws) {
  if (!ws) return;
  ws.onopen = ws.onerror = ws.onmessage = ws.onclose = null;
  try { ws.close(); } catch {}
}

function queryOne(url, filters, timeoutMs, seen) {
  return new Promise((resolve) => {
    let ws, ended = false;
    const sub = 'q' + Math.random().toString(36).slice(2, 10);
    const done = (eose = false) => { if (ended) return; ended = true; clearTimeout(timer); finish(ws); resolve(eose); };
    const timer = setTimeout(() => done(false), timeoutMs);
    try { ws = new WebSocket(url); } catch { return done(false); }
    ws.onopen = () => ws.send(JSON.stringify(['REQ', sub, ...filters]));
    ws.onerror = () => done(false);
    ws.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (msg[0] === 'EVENT' && msg[1] === sub && verifyEvent(msg[2])) seen.set(msg[2].id, msg[2]);
      if (msg[0] === 'EOSE' && msg[1] === sub) done(true);
    };
  });
}

// Publish to every relay. Returns the relays that accepted it.
export async function publish(relays, event, { timeoutMs = 8000 } = {}) {
  const results = await Promise.all(relays.map((url) => new Promise((resolve) => {
    let ws, ended = false;
    const done = (ok, why) => { if (ended) return; ended = true; clearTimeout(timer); finish(ws); resolve({ url, ok, why }); };
    const timer = setTimeout(() => done(false, 'timeout'), timeoutMs);
    try { ws = new WebSocket(url); } catch (e) { return done(false, String(e)); }
    ws.onopen = () => ws.send(JSON.stringify(['EVENT', event]));
    ws.onerror = () => done(false, 'connection error');
    ws.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (msg[0] === 'OK' && msg[1] === event.id) done(msg[2] === true, msg[3]);
    };
  })));
  return results;
}
