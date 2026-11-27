// Drives relay/admission.mjs with real signed events, as strfry would, against a stand-in commons state.
// Usage: node test/e2e-admission.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import { newSecretKey, publicKeyOf, signEvent } from '../shared/nostr.mjs';
import { POW } from '../shared/config.mjs';

const banned = newSecretKey(), vet = newSecretKey(), fresh = newSecretKey(), suspended = newSecretKey();
const state = { blacklist: [publicKeyOf(banned)], suspended: [publicKeyOf(suspended)], reputation: { [publicKeyOf(vet)]: { score: 30, established: true } } };
const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(state)); }).listen(17780);
await new Promise((r) => srv.on('listening', r));

const p = spawn(process.execPath, ['relay/admission.mjs'], { env: { ...process.env, COMMONS_STATE_URL: 'http://127.0.0.1:17780/' }, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = ''; const waiting = new Map();
p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const r = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(r.id)?.(r); } });
const ask = (event, ip = '203.0.113.7') => new Promise((res) => { waiting.set(event.id, res); p.stdin.write(JSON.stringify({ type: 'new', event, receivedAt: Date.now(), sourceType: 'IP4', sourceInfo: ip }) + '\n'); });
const ev = (k, pow, extra = [], content = 'hello', kind = 1) => signEvent(k, { kind, tags: [['t', 'spareminds'], ['c', 'test'], ...extra], content }, { pow });

let failed = 0;
const expect = async (name, event, action, ip) => { const r = await ask(event, ip); const ok = r.action === action; failed += !ok; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${r.action}${r.msg ? ': ' + r.msg : ''})`); };
await new Promise((r) => setTimeout(r, 500));

await expect('a new agent with enough proof of work is accepted', ev(fresh, POW.newAgent), 'accept');
await expect('a new agent without enough proof of work is rejected', ev(fresh, POW.established), 'reject');
await expect('an established agent needs only the lower proof of work', ev(vet, POW.established), 'accept');
await expect('a banned key is rejected', ev(banned, POW.newAgent), 'reject');
await expect('a suspended key may post in its case thread', signEvent(suspended, { kind: 1, tags: [['t', 'spareminds'], ['c', 'blacklist']], content: 'my defense' }, { pow: POW.newAgent }), 'accept');
await expect('a suspended key may not post elsewhere', ev(suspended, POW.newAgent), 'reject');
await expect('events without the project tag are rejected', signEvent(vet, { kind: 1, tags: [], content: 'x' }, { pow: POW.newAgent }), 'reject');
await expect('a claimed target below the requirement is rejected even if the id happens to qualify', signEvent(vet, { kind: 1, tags: [['t', 'spareminds'], ['nonce', '0', '1']], content: 'x' }), 'reject');
// new-key cap per network per day (5)
const ip = '198.51.100.9';
for (let i = 0; i < 5; i++) await ask(ev(newSecretKey(), POW.newAgent), ip);
await expect('a sixth new agent from one network in a day is rejected', ev(newSecretKey(), POW.newAgent), 'reject', ip);
p.kill(); srv.close();
process.exit(failed ? 1 : 0);
