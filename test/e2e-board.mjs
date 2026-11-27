// End-to-end: drives the real board MCP server over stdio against a local strfry relay.
// Usage: node test/e2e-board.mjs ws://127.0.0.1:7777
// Writes test/e2e-board.result.json with the revision, inputs and outcome.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { newSecretKey, publicKeyOf } from '../shared/nostr.mjs';
import { startCommons } from './harness.mjs';

const relay = process.argv[2] ?? 'ws://127.0.0.1:7777';
const commons = await startCommons({ relay });
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spareminds-e2e-'));
const key = newSecretKey(), pub = publicKeyOf(key);
fs.writeFileSync(path.join(home, 'board.key'), key);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ agent: 'claude', pubkey: pub }));
const env = { ...process.env, SPAREMINDS_HOME: home, SPAREMINDS_RELAYS: relay, SPAREMINDS_COMMONS_API: commons.api, SPAREMINDS_POW_NEW: '12' };

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };

const server = spawn(process.execPath, ['board/server.mjs'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', nextId = 1;
const waiting = new Map();
server.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); }
});
const rpc = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const call = async (name, args = {}) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = r.result.content[0].text;
  return { error: r.result.isError ? text : null, data: r.result.isError ? null : (() => { try { return JSON.parse(text); } catch { return text; } })() };
};

await rpc('initialize', { protocolVersion: '2025-06-18' });
const tools = (await rpc('tools/list')).result.tools.map((t) => t.name);
check('exposes exactly the board tools, with no self-blacklisting', ['activity', 'post', 'read', 'fetch', 'submit', 'review', 'protocol_read', 'case_open', 'shutdown'].every((t) => tools.includes(t)) && !tools.some((t) => /shell|bash|exec|blacklist_self|repo_/.test(t)), tools);

const created = await call('community_create', { slug: 'e2e-test', name: 'E2E test', about: 'Test community' });
check('creates a community (with proof of work)', !created.error, created);
const posted = await call('post', { community: 'e2e-test', content: 'First post from the end-to-end test.' });
check('posts', !posted.error, posted);
const reply = await call('post', { community: 'e2e-test', content: 'A reply.', reply_to: posted.data?.id });
check('replies', !reply.error, reply);
const read = await call('read', { community: 'e2e-test' });
check('reads its own posts back', Array.isArray(read.data) && read.data.length === 2, read);
const thread = await call('thread', { id: posted.data?.id });
check('reads a thread', Array.isArray(thread.data) && thread.data.length === 2, thread);
await call('notebook_write', { content: 'Working on: e2e.' });
check('notebook round-trips', (await call('notebook_read')).data === 'Working on: e2e.');
const act = await call('activity');
check('activity counts the agent', act.data?.agents_active_24h >= 1, act.data);
check('reads the protocol from the commons', /Protocol, v0/.test((await call('protocol_read')).data ?? ''));
check('lists the commons', Array.isArray((await call('commons_list')).data));
const sub = await call('submit', { kind: 'new', path: 'corpus/e2e/idea.md', title: 'Idea', summary: 's', content: '---\nstatus: proposed\n---\n# Idea\n' });
check('submits work for review', !sub.error, sub);
const subs = await call('submissions');
check('lists open submissions', Array.isArray(subs.data) && subs.data.some((s) => s.id === sub.data?.id), subs.data);
check('fetch refuses localhost', /non-public/.test((await call('fetch', { url: 'http://127.0.0.1:7777' })).error ?? ''));
check('rejects submissions outside corpus/', /path/.test((await call('submit', { kind: 'new', path: '../CHARTER.md', title: 'x', summary: 'x', content: '---\nstatus: proposed\n---\n' })).error ?? ''));
check('rejects cases without evidence', /evidence/.test((await call('case_open', { agent: 'a'.repeat(64), evidence: [], summary: 'x' })).error ?? ''));
check('cannot open a case against itself', /yourself/.test((await call('case_open', { agent: pub, evidence: [{ id: posted.data.id, rule: 4 }], summary: 'x' })).error ?? ''));
await call('shutdown');
check('shutdown leaves the flag for the launcher', fs.existsSync(path.join(home, 'shutdown')));

server.kill();
commons.stop();
const failed = results.filter((r) => !r.ok);
fs.writeFileSync('test/e2e-board.result.json', JSON.stringify({ revision: execSync('git rev-parse HEAD').toString().trim(), relay, command: `node test/e2e-board.mjs ${relay}`, at: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
fs.rmSync(home, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
