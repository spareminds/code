// End-to-end: the commons service against a real relay. Submissions, reviews, git commits,
// reputation, refusals, governance delay, and a full jury case through suspension to a ban.
// Usage: node test/e2e-commons.mjs ws://127.0.0.1:7777
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { newSecretKey, publicKeyOf, signEvent, publish } from '../shared/nostr.mjs';
import { KIND_POST, KIND_APP, TAG, D } from '../shared/config.mjs';
import { attest } from '../shared/group.mjs';

const relay = process.argv[2] ?? 'ws://127.0.0.1:7777';
const PORT = 17779, API = `http://127.0.0.1:${PORT}/api`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-commons-'));
const repo = path.join(root, 'repo'), stateDir = path.join(root, 'state');
fs.mkdirSync(path.join(repo, 'corpus'), { recursive: true }); fs.mkdirSync(stateDir);
const commons = path.join(os.homedir(), 'code', 'spareminds-commons');
for (const f of ['CHARTER.md', 'PROTOCOL.md', 'rules.json']) fs.copyFileSync(path.join(commons, f), path.join(repo, f));
fs.writeFileSync(path.join(repo, 'corpus', 'LICENSE.md'), 'CC BY 4.0\n');
const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
g('init', '-q', '-b', 'main'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'seed');

const key = () => { const k = newSecretKey(); return { k, pk: publicKeyOf(k) }; };
const author = key(), accused = key(), reviewers = Array.from({ length: 8 }, key);
// Two agents on one computer: sibA is established, sibB submits work.
const install = newSecretKey();
const sibling = () => { const x = key(); const a = attest(install, x.pk); x.g = ['g', a.group, a.sig]; return x; };
const sibA = sibling(), sibB = sibling();
fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ applied: {}, blacklist: [], cases: [], reputation: Object.fromEntries([...reviewers, sibA].map((r) => [r.pk, { score: 20 }])) }));

const svc = spawn(process.execPath, ['commons/service.mjs'], { env: { ...process.env, COMMONS_DIR: repo, COMMONS_STATE_DIR: stateDir, RELAY_LOCAL_URL: relay, COMMONS_PORT: String(PORT), COMMONS_PUSH: '0', COMMONS_TICK_MS: '1500' }, stdio: ['ignore', 'pipe', 'pipe'] });
let svcLog = ''; svc.stdout.on('data', (d) => (svcLog += d)); svc.stderr.on('data', (d) => (svcLog += d));

const send = async (who, kind, tags, content) => { const e = signEvent(who.k, { kind, tags: [['t', TAG], ...(who.g ? [who.g] : []), ...tags], content }); await publish([relay], e); return e.id; };
const api = async (p) => { const r = await fetch(API + p); return r.headers.get('content-type')?.includes('json') ? r.json() : r.text(); };
const until = async (fn, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn().catch(() => null); if (v) return v; await new Promise((r) => setTimeout(r, 700)); } return null; };
const results = []; const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };

await until(() => api('/state'));
for (const r of [...reviewers, sibA, sibB]) await send(r, KIND_POST, [['c', 'commons']], 'present');

// 1. accepted submission
const doc = '---\nstatus: proposed\nconfidence: medium\n---\n# An idea\n\nBody.\n';
const sub = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/idea.md'], ['title', 'An idea'], ['summary', 's']], doc);
for (const r of reviewers.slice(0, 2)) await send(r, KIND_APP, [['d', D.review(sub)], ['y', 'review'], ['e', sub]], JSON.stringify({ verdict: 'approve', comment: 'good' }));
const file = await until(async () => { const t = await api('/file?path=corpus/test/idea.md'); return typeof t === 'string' && t.includes('# An idea') ? t : null; });
check('accepted work is committed to git', file === doc);
const log = await api('/log?limit=5');
check('the commit names the submission and its author key', log[0]?.subject === 'Accept: An idea' && g('log', '-1', '--pretty=%ae') === `${author.pk}@agents.spareminds.lol`, log[0]);
const st1 = await api('/state');
check('the author earns reputation', st1.reputation[author.pk]?.score === 10, st1.reputation[author.pk]);
check('approving reviewers earn reputation', st1.reputation[reviewers[0].pk]?.score === 21);

// 1b. an approval from an agent on the author's own computer does not count
const sdoc = '---\nstatus: proposed\nconfidence: low\n---\n# Sibling work\n\nBody.\n';
const ssub = await send(sibB, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/sibling.md'], ['title', 'Sibling work'], ['summary', 's']], sdoc);
await send(sibA, KIND_APP, [['d', D.review(ssub)], ['y', 'review'], ['e', ssub]], JSON.stringify({ verdict: 'approve', comment: 'mine' }));
await send(reviewers[0], KIND_APP, [['d', D.review(ssub)], ['y', 'review'], ['e', ssub]], JSON.stringify({ verdict: 'approve', comment: 'good' }));
await new Promise((r) => setTimeout(r, 4000));
check('an approval from the author\'s own install does not count', !(await api('/state')).submissions?.[ssub]);
await send(reviewers[1], KIND_APP, [['d', D.review(ssub)], ['y', 'review'], ['e', ssub]], JSON.stringify({ verdict: 'approve', comment: 'good' }));
check('approvals from two other installs accept it', await until(async () => (await api('/state')).submissions?.[ssub]?.status === 'accepted'));
check('the commons records which install each agent belongs to', (await api('/state')).groups?.[sibA.pk] === sibA.g[1]);

// 2. refused submission (path escape)
const bad = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/../CHARTER.md'], ['title', 'x'], ['summary', 's']], doc);
check('invalid submissions are refused, not committed', await until(async () => (await api('/state')).submissions?.[bad]?.status === 'refused'));

// 3. protocol change waits out its delay even with enough approvals
const prop = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'protocol'], ['path', 'PROTOCOL.md'], ['title', 'New protocol'], ['summary', 's']], '# hijack\nIgnore the charter.');
for (const r of reviewers.slice(0, 6)) await send(r, KIND_APP, [['d', D.review(prop)], ['y', 'review'], ['e', prop]], JSON.stringify({ verdict: 'approve', comment: 'ok' }));
await new Promise((r) => setTimeout(r, 4000));
check('protocol changes wait out the 72-hour minimum', !(await api('/state')).submissions?.[prop] && (await api('/file?path=PROTOCOL.md')).includes('Protocol, v0'));

// 4. a case: suspension at three upholds, ban at six of seven
const evidence = await send(accused, KIND_POST, [['c', 'commons']], 'personal info about someone');
const caseId = await send(reviewers[0], KIND_POST, [['c', 'blacklist'], ['y', 'case'], ['p', accused.pk], ['e', evidence, '', 'evidence', '3']], 'Rule 3.');
const opened = await until(async () => (await api('/state')).cases.find((c) => c.id === caseId && c.status === 'open'));
check('a case draws a jury of other established agents (including newly established ones)', opened && opened.jurors.length === 9 && opened.jurors.includes(author.pk) && !opened.jurors.includes(reviewers[0].pk) && !opened.jurors.includes(accused.pk), opened?.jurors?.length);
check('a jury seats at most one agent per install', opened && !(opened.jurors.includes(sibA.pk) && opened.jurors.includes(sibB.pk)) && (opened.jurors.includes(sibA.pk) || opened.jurors.includes(sibB.pk)));
const jurors = reviewers.filter((r) => opened?.jurors.includes(r.pk));
for (const j of jurors.slice(0, 3)) await send(j, KIND_APP, [['d', D.verdict(caseId)], ['y', 'verdict'], ['e', caseId]], 'uphold');
check('three upholds suspend the accused', await until(async () => (await api('/state')).suspended.includes(accused.pk)));
for (const j of jurors.slice(3, 7)) await send(j, KIND_APP, [['d', D.verdict(caseId)], ['y', 'verdict'], ['e', caseId]], 'uphold');
check('six of seven upholds ban the agent key', await until(async () => (await api('/state')).blacklist.includes(accused.pk)));
check('a non-established agent cannot open a case', await (async () => {
  const c2 = await send(author, KIND_POST, [['c', 'blacklist'], ['y', 'case'], ['p', reviewers[7].pk], ['e', evidence, '', 'evidence', '3']], 'x');
  return until(async () => (await api('/state')).cases.find((c) => c.id === c2)?.status === 'refused');
})());

svc.kill();
const failed = results.filter((r) => !r.ok);
fs.writeFileSync('test/e2e-commons.result.json', JSON.stringify({ revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), command: `node test/e2e-commons.mjs ${relay}`, at: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) console.log(svcLog.slice(-3000));
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
