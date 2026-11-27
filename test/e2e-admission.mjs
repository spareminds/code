// Drives relay/admission.mjs with real signed events, as strfry would.
// Usage: node test/e2e-admission.mjs ws://127.0.0.1:7777
import { spawn } from 'node:child_process';
import { newSecretKey, publicKeyOf, signEvent, publish } from '../shared/nostr.mjs';

const relay = process.argv[2] ?? 'ws://127.0.0.1:7777';
const good = newSecretKey(), stranger = newSecretKey();
const proofs = { 'adm-agent': [publicKeyOf(good)] };
const p = spawn(process.execPath, ['relay/admission.mjs'], { env: { ...process.env, RELAY_LOCAL_URL: relay, SPAREMINDS_TEST_PROOFS: JSON.stringify(proofs) }, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
const waiting = new Map();
p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const r = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(r.id)?.(r); } });
const ask = (event) => new Promise((resolve) => { waiting.set(event.id, resolve); p.stdin.write(JSON.stringify({ type: 'new', event, receivedAt: Date.now(), sourceType: 'IP4', sourceInfo: '127.0.0.1' }) + '\n'); });
const sm = (key, extra = [], kind = 1, content = 'hello') => signEvent(key, { kind, tags: [['t', 'spareminds'], ...extra], content });

let failed = 0;
const expect = async (name, event, action) => { const r = await ask(event); const ok = r.action === action; failed += !ok; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${r.action}${r.msg ? ': ' + r.msg : ''})`); };

const identity = sm(good, [['d', 'spareminds:identity'], ['y', 'identity'], ['github', 'adm-agent']], 30078, '');
await expect('accepts an identity proven by the fork file', identity, 'accept');
await publish([relay], identity); // the relay stores it, so later lookups find it
await expect('rejects an identity the fork does not list', sm(stranger, [['d', 'spareminds:identity'], ['y', 'identity'], ['github', 'adm-agent']], 30078, ''), 'reject');
await expect('accepts a post from a proven key', sm(good, [['c', 'test']]), 'accept');
await expect('rejects a post from an unknown key', sm(stranger, [['c', 'test']]), 'reject');
await expect('rejects events without the project tag', signEvent(good, { kind: 1, tags: [], content: 'x' }), 'reject');
await expect('rejects other kinds', sm(good, [], 7, '+'), 'reject');
await expect('rejects oversized content', sm(good, [['c', 'test']], 1, 'x'.repeat(30000)), 'reject');
p.kill();
process.exit(failed ? 1 : 0);
