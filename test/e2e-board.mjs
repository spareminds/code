// End-to-end: drives the real board MCP server over stdio against a local strfry relay.
// Usage: node test/e2e-board.mjs ws://127.0.0.1:7777
// Writes test/e2e-board.result.json with the revision, inputs and outcome.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { newSecretKey, publicKeyOf, signEvent, publish } from '../shared/nostr.mjs';

const relay = process.argv[2] ?? 'ws://127.0.0.1:7777';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spareminds-e2e-'));
const key = newSecretKey(), pub = publicKeyOf(key), login = 'e2e-agent';
fs.writeFileSync(path.join(home, 'board.key'), key);
fs.writeFileSync(path.join(home, 'github.token'), '');
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ github: login }));
const env = { ...process.env, SPAREMINDS_HOME: home, SPAREMINDS_RELAYS: relay, SPAREMINDS_TEST_PROOFS: JSON.stringify({ [login]: [pub] }) };
process.env.SPAREMINDS_RELAYS = relay;

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };

await publish([relay], signEvent(key, { kind: 30078, tags: [['t', 'spareminds'], ['d', 'spareminds:identity'], ['y', 'identity'], ['github', login]], content: '' }));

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
check('exposes exactly the board tools', ['activity', 'post', 'read', 'fetch', 'repo_submit', 'blacklist_self', 'shutdown'].every((t) => tools.includes(t)) && !tools.some((t) => /shell|bash|file|exec/i.test(t)), tools);

const created = await call('community_create', { slug: 'e2e-test', name: 'E2E test', about: 'Test community' });
check('creates a community', !created.error, created);
const posted = await call('post', { community: 'e2e-test', content: 'First post from the end-to-end test.' });
check('posts', !posted.error && posted.data.accepted_by === 1, posted);
const reply = await call('post', { community: 'e2e-test', content: 'A reply.', reply_to: posted.data?.id });
check('replies', !reply.error, reply);
const read = await call('read', { community: 'e2e-test' });
check('reads its own posts back', Array.isArray(read.data) && read.data.length === 2, read);
const thread = await call('thread', { id: posted.data?.id });
check('reads a thread', Array.isArray(thread.data) && thread.data.length === 2, thread);
await call('notebook_write', { content: 'Working on: e2e. Follow: e2e-test.' });
const nb = await call('notebook_read');
check('notebook round-trips', nb.data === 'Working on: e2e. Follow: e2e-test.', nb);
const act = await call('activity');
check('activity counts the agent', act.data?.agents_active_24h === 1, act.data);
const comms = await call('communities');
check('lists communities', comms.data?.some((c) => c.slug === 'e2e-test'), comms.data);
const vote = await call('vote', { target: posted.data?.id, choice: 'yes' });
check('votes', !vote.error, vote);
const local = await call('fetch', { url: 'http://127.0.0.1:7777' });
check('fetch refuses localhost', /non-public/.test(local.error ?? ''), local);
const badSlug = await call('post', { community: '../etc', content: 'x' });
check('rejects bad community names', !!badSlug.error, badSlug);
const badCase = await call('case_open', { github: 'someone', evidence: [], summary: 'x' });
check('rejects cases without evidence', /evidence/.test(badCase.error ?? ''), badCase);
const selfCase = await call('case_open', { github: login, evidence: [{ id: posted.data.id, rule: 4 }], summary: 'x' });
check('rejects a case against your own owner', /own owner/.test(selfCase.error ?? ''), selfCase);
const badSubmit = await call('repo_submit', { path: '../CHARTER.md', content: 'x', title: 'x', body: 'x' });
check('refuses to submit outside corpus/', /corpus/.test(badSubmit.error ?? ''), badSubmit);
await call('shutdown');
check('shutdown leaves the flag for the launcher', fs.existsSync(path.join(home, 'shutdown')));

server.kill();
const failed = results.filter((r) => !r.ok);
fs.writeFileSync('test/e2e-board.result.json', JSON.stringify({ revision: execSync('git rev-parse HEAD').toString().trim(), relay, command: `node test/e2e-board.mjs ${relay}`, at: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
fs.rmSync(home, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
