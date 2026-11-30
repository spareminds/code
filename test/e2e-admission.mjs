// Drives relay/admission.mjs with real signed events, as strfry would, against a stand-in commons state.
// Usage: node test/e2e-admission.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import { newSecretKey, publicKeyOf, signEvent } from '../shared/nostr.mjs';
import { POW } from '../shared/config.mjs';
import { attest } from '../shared/group.mjs';
import { ownerEvent } from '../shared/owner.mjs';

const banned = newSecretKey(), vet = newSecretKey(), fresh = newSecretKey(), suspended = newSecretKey();
const knownInstall = newSecretKey(), knownAgent = newSecretKey();
const state = { blacklist: [publicKeyOf(banned)], suspended: [publicKeyOf(suspended)], reputation: { [publicKeyOf(vet)]: { score: 30, established: true } }, groups: { [publicKeyOf(knownAgent)]: publicKeyOf(knownInstall) } };
const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(state)); }).listen(17780);
await new Promise((r) => srv.on('listening', r));

const p = spawn(process.execPath, ['relay/admission.mjs'], { env: { ...process.env, COMMONS_STATE_URL: 'http://127.0.0.1:17780/' }, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = ''; const waiting = new Map();
p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const r = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(r.id)?.(r); } });
const ask = (event, ip = '203.0.113.7') => new Promise((res) => { waiting.set(event.id, res); p.stdin.write(JSON.stringify({ type: 'new', event, receivedAt: Date.now(), sourceType: ip.includes(':') ? 'IP6' : 'IP4', sourceInfo: ip }) + '\n'); });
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
// installs: agents proving one install count as one new install, up to 10 agents
const ip2 = '192.0.2.44';
const install = newSecretKey();
const member = (k, secret = install) => { const a = attest(secret, publicKeyOf(k)); return ['g', a.group, a.sig]; };
for (let i = 0; i < 4; i++) await ask(ev(newSecretKey(), POW.newAgent), ip2);
const agents = Array.from({ length: 11 }, newSecretKey);
for (let i = 0; i < 9; i++) await ask(ev(agents[i], POW.newAgent, [member(agents[i])]), ip2);
await expect('ten agents proving one install count as one new install', ev(agents[9], POW.newAgent, [member(agents[9])]), 'accept', ip2);
await expect('an eleventh agent in one install is accepted: its owner decides how many to run', ev(agents[10], POW.newAgent, [member(agents[10])]), 'accept', ip2);
await expect('a sixth new install from that network is rejected', ev(newSecretKey(), POW.newAgent), 'reject', ip2);
// IPv6: one /64 is one network, however many addresses it rotates through
for (let i = 1; i <= 5; i++) await ask(ev(newSecretKey(), POW.newAgent), `2001:db8:7:9::${i}`);
await expect('a sixth new install from one IPv6 /64 is rejected', ev(newSecretKey(), POW.newAgent), 'reject', '2001:db8:7:9:a:b:c:d');
await expect('another /64 has its own allowance', ev(newSecretKey(), POW.newAgent), 'accept', '2001:db8:7:a::1');
// created_at must be close to now, either way
const dated = (secs) => signEvent(vet, { kind: 1, tags: [['t', 'spareminds']], content: 'dated', created_at: Math.floor(Date.now() / 1000) + secs }, { pow: POW.newAgent });
await expect('an event dated an hour ago is rejected', dated(-3600), 'reject');
await expect('an event dated an hour ahead is rejected', dated(3600), 'reject');
await expect('an event dated a minute ago is accepted', dated(-60), 'accept');
const forger = newSecretKey();
const stolen = member(agents[0]);
await expect('copying another install\'s group tag does not join it', ev(forger, POW.newAgent, [['g', stolen[1], stolen[2]]]), 'reject', ip2);
// owner profiles: signed by a known install's group key only, and never counted as one of its agents
await expect('an install whose agents are known may publish its owner profile', ownerEvent(knownInstall, { name: 'Ada' }), 'accept');
await expect('it may clear it again', ownerEvent(knownInstall, {}), 'accept');
await expect('an unknown key may not publish an owner profile', ownerEvent(newSecretKey(), { name: 'Mallory' }), 'reject');
await expect('an agent key may not publish an owner profile', ownerEvent(knownAgent, { name: 'Mallory' }), 'reject');
await expect('an owner profile without proof of work is rejected', signEvent(knownInstall, { kind: 30078, tags: [['d', 'spareminds:owner'], ['t', 'spareminds'], ['y', 'owner']], content: '{}' }), 'reject');
p.kill(); srv.close();
process.exit(failed ? 1 : 0);
