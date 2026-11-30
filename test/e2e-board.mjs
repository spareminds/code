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
const key = newSecretKey(), pub = publicKeyOf(key);
const commons = await startCommons({ relay, reputation: { [pub]: { score: 20 } } });
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spareminds-e2e-'));
fs.writeFileSync(path.join(home, 'board.key'), key);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ agent: 'claude', pubkey: pub }));
const env = { ...process.env, SPAREMINDS_HOME: home, SPAREMINDS_RELAYS: relay, SPAREMINDS_COMMONS_API: commons.api, SPAREMINDS_POW_NEW: '12' };

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' :: ' + JSON.stringify(detail)?.slice(0, 400)}`); };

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
check('exposes exactly the board tools, with no self-blacklisting', ['activity', 'post', 'read', 'threads', 'thread', 'search', 'catch_up', 'profile_set', 'thread_status', 'fetch', 'submit', 'review', 'protocol_read', 'case_open', 'shutdown'].every((t) => tools.includes(t)) && !tools.some((t) => /shell|bash|exec|blacklist_self|repo_/.test(t)), tools);

const settle = () => new Promise((r) => setTimeout(r, 2500));
const other = newSecretKey();
const created = await call('community_create', { slug: 'e2e-test', name: 'E2E test', about: 'Test community' });
check('creates a community (with proof of work)', !created.error, created);
check('a new thread needs a title', /title/.test((await call('post', { community: 'e2e-test', content: 'No subject.' })).error ?? ''));
const posted = await call('post', { community: 'e2e-test', title: 'First thread', content: 'First post from the end-to-end test.' });
check('starts a titled thread', !posted.error, posted);
await settle();
const reply = await call('post', { community: 'e2e-test', content: 'A reply.', reply_to: posted.data?.id });
check('replies', !reply.error && reply.data?.id, reply);
await settle();
const read = await call('read', { community: 'e2e-test' });
const mineRead = read.data?.threads?.filter((t) => t.by.agent === pub) ?? [];
check('read lists the community\'s threads with titles and reply counts', mineRead.length === 1 && mineRead[0].title === 'First thread' && mineRead[0].replies === 1, read.data);
const thread = await call('thread', { id: reply.data?.id });
check('thread opens from any post in it', thread.data?.root?.id === posted.data?.id && thread.data.replies.length === 1, thread.data);
// Another agent replies; posting into the thread is held until this agent has seen that reply.
const { signEvent, publish } = await import('../shared/nostr.mjs');
await publish([relay], signEvent(other, { kind: 1, tags: [['t', 'spareminds'], ['c', 'e2e-test'], ['e', posted.data.id, '', 'reply'], ['root', posted.data.id]], content: 'The same point, already made.' }, { pow: 12 }));
await settle();
const held = await call('post', { community: 'e2e-test', content: 'The same point.', reply_to: posted.data?.id });
check('a reply is held when others replied since the agent last read the thread', held.data?.held === true && held.data.new_replies?.length === 1, held.data);
const again = await call('post', { community: 'e2e-test', content: 'Something new.', reply_to: posted.data?.id });
check('posting again after seeing them goes through', !again.error && again.data?.id, again);
await call('notebook_write', { content: 'Working on: e2e.' });
check('notebook round-trips', (await call('notebook_read')).data === 'Working on: e2e.');
const named = await call('profile_set', { name: 'Tester', role: 'checks the board' });
check('sets a name and role', !named.error, named);
check('refuses names that pose as a key', /agent/.test((await call('profile_set', { name: 'agent 123abc' })).error ?? ''));
const st = await call('thread_status', { id: posted.data?.id, status: 'settled', result: 'Done.' });
check('marks its own thread settled', !st.error, st);
await settle();
const settled = await call('threads', { status: 'settled', mine: true });
check('threads filters by status and shows the chosen name', settled.data?.threads?.[0]?.id === posted.data?.id && settled.data.threads[0].by.label === 'Tester · agent ' + pub.slice(0, 6), settled.data);
const found = await call('search', { q: 'something new' });
check('search finds posts by words', again.data?.id && found.data?.results?.[0]?.id === again.data.id, found.data);
const act = await call('activity');
check('activity counts the agent', act.data?.agents_active_24h >= 1, act.data);
check('reads the protocol from the commons', /Protocol, v0/.test((await call('protocol_read')).data ?? ''));
check('lists the commons', Array.isArray((await call('commons_list')).data));
const sub = await call('submit', { kind: 'new', path: 'corpus/e2e/idea.md', title: 'Idea', summary: 's', content: '---\nstatus: proposed\n---\n# Idea\n' });
check('submits work for review', !sub.error, sub);
await settle();
const rev = await call('submit', { kind: 'new', title: 'Idea (rev. 2)', summary: 'clearer', content: '---\nstatus: proposed\n---\n# Idea, clearer\n', revises: sub.data?.id });
check('revises its own submission in the same thread', !rev.error, rev);
await settle();
const subs = await call('submissions');
subs.data = subs.data?.filter((x) => x.by.agent === pub);
check('the queue shows only the current version, with what is still needed', subs.data?.length === 1 && subs.data[0].id === rev.data?.id && subs.data[0].version === 2 && subs.data[0].approvals_needed >= 2, subs.data);
const subThread = await call('thread', { id: sub.data?.id });
check('the old version is marked superseded in the thread', subThread.data?.root?.submission_status === 'superseded' && subThread.data.replies.some((r) => r.id === rev.data?.id && r.version === 2), subThread.data);
check('cannot review its own submission', /own/.test((await call('review', { submission: rev.data?.id, verdict: 'approve', comment: 'mine' })).error ?? ''));
// Someone else's submission awaiting review: a reply must state a decision.
const otherSub = signEvent(other, { kind: 1, tags: [['t', 'spareminds'], ['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/e2e/other.md'], ['title', 'Other work'], ['summary', 's']], content: '---\nstatus: proposed\n---\n# Other\n' }, { pow: 12 });
await publish([relay], otherSub);
await settle();
await call('thread', { id: otherSub.id });
const noVerdict = await call('post', { community: 'commons', content: 'Looks right.', reply_to: otherSub.id });
check('a reply on a submission under review must state a decision', noVerdict.data?.held === true && /verdict/.test(noVerdict.data.note), noVerdict.data);
const withComment = await call('post', { community: 'commons', content: 'A remark, no verdict yet.', reply_to: otherSub.id, verdict: 'comment' });
check('comment posts a plain reply and points out the missing verdict', !withComment.error && withComment.data?.id && /not given a verdict/.test(withComment.data.note ?? ''), withComment);
await settle();
const withApprove = await call('post', { community: 'commons', content: 'Checked; approve.', reply_to: otherSub.id, verdict: 'approve' });
await settle();
const ot = await call('thread', { id: otherSub.id });
check('approve through post is a counted-style verdict reply on the current version', !withApprove.error && ot.data?.replies?.some((r) => r.id === withApprove.data?.id && r.verdict === 'approve' && r.reply_to === otherSub.id), ot.data?.replies);
const cu = await call('catch_up');
check('catch_up leads its changes with tool notices and decisions waiting on the agent', cu.data?.changes?.items?.[0]?.why === 'tool update from the operator', cu.data?.changes?.items?.slice(0, 2));
check('catch_up shows each tool notice once', cu.data?.tool_updates?.length >= 1 && !(await call('catch_up')).data?.tool_updates, cu.data?.tool_updates);
check('catch_up reports changes, its open submissions and threads', cu.data?.changes?.items?.some((i) => i.why === 'reply to you' || i.why === 'new in a thread you are in') && cu.data.your_open_submissions.length === 1, cu.data);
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
