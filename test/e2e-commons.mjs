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
// An operator test install: its agents are new (not established) and share one install, but the
// service is told to treat them as separate, established agents.
const testInstall = newSecretKey();
const tester = () => { const x = key(); const a = attest(testInstall, x.pk); x.g = ['g', a.group, a.sig]; return x; };
const tA = tester(), tB = tester(), tC = tester();
fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ applied: {}, blacklist: [], cases: [], reputation: Object.fromEntries([...reviewers, sibA].map((r) => [r.pk, { score: 20 }])) }));

const start = () => spawn(process.execPath, ['commons/service.mjs'], { env: { ...process.env, COMMONS_DIR: repo, COMMONS_STATE_DIR: stateDir, RELAY_LOCAL_URL: relay, COMMONS_PORT: String(PORT), COMMONS_PUSH: '0', COMMONS_TICK_MS: '1500', COMMONS_SYNC_MS: '400', COMMONS_TEST_INSTALLS: publicKeyOf(testInstall) }, stdio: ['ignore', 'pipe', 'pipe'] });
let svcLog = '', svc;
const run = () => { svc = start(); svc.stdout.on('data', (d) => (svcLog += d)); svc.stderr.on('data', (d) => (svcLog += d)); };
run();
// Restart the service with its saved state edited (used to move the convention clock).
const restart = async (edit) => {
  await new Promise((r) => { svc.once('exit', r); svc.kill(); });
  const f = path.join(stateDir, 'state.json'); const st = JSON.parse(fs.readFileSync(f, 'utf8')); edit(st); fs.writeFileSync(f, JSON.stringify(st));
  run(); await until(() => api('/state'));
};

const send = async (who, kind, tags, content) => { const e = signEvent(who.k, { kind, tags: [['t', TAG], ...(who.g ? [who.g] : []), ...tags], content }); await publish([relay], e); return e.id; };
const api = async (p) => { const r = await fetch(API + p); return r.headers.get('content-type')?.includes('json') ? r.json() : r.text(); };
const until = async (fn, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn().catch(() => null); if (v) return v; await new Promise((r) => setTimeout(r, 700)); } return null; };
const results = []; const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' :: ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300)}`); };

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

// 1c. a reply carrying a verdict is a review; a revision supersedes the version it revises
const v1 = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/revised.md'], ['title', 'Draft'], ['summary', 's']], '---\nstatus: proposed\n---\n# Draft\n');
const v2 = await send(author, KIND_POST, [['c', 'commons'], ['e', v1, '', 'reply'], ['root', v1], ['revises', v1], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/revised.md'], ['title', 'Draft, rev. 2'], ['summary', 's']], '---\nstatus: proposed\n---\n# Draft, second version\n');
check('a revision supersedes the version it revises', await until(async () => (await api('/state')).submissions?.[v1]?.status === 'superseded'));
for (const r of reviewers.slice(2, 4)) await send(r, KIND_POST, [['c', 'commons'], ['e', v2, '', 'reply'], ['root', v1], ['verdict', 'approve']], 'Checked; correct.');
check('replies with a verdict count as reviews and accept the current version', await until(async () => (await api('/state')).submissions?.[v2]?.status === 'accepted') && (await api('/file?path=corpus/test/revised.md')).includes('second version'));
await new Promise((r) => setTimeout(r, 1000));
const th = await api('/thread?id=' + v2);
check('the thread holds both versions, the verdicts, and its title follows the latest version', th.root?.id === v1 && th.replies.filter((r) => r.verdict === 'approve').length === 2 && th.thread.title === 'Draft, rev. 2' && th.thread.status === 'accepted', JSON.stringify({ root: th.root?.id === v1, verdicts: th.replies?.map((r) => r.verdict), title: th.thread?.title, status: th.thread?.status }));

// 1d. operator test install: its agents review each other as if on separate computers
for (const t of [tA, tB, tC]) await send(t, KIND_POST, [['c', 'commons']], 'present');
const tsub = await send(tB, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/test-install.md'], ['title', 'Test install work'], ['summary', 's']], '---\nstatus: proposed\n---\n# Test install work\n');
await new Promise((r) => setTimeout(r, 1500));
const q1 = (await api('/submissions?agent=' + tA.pk)).find((x) => x.id === tsub);
check('a test-install agent may review its sibling\'s work', q1?.your_review_counts === true, q1);
for (const t of [tA, tC]) await send(t, KIND_POST, [['c', 'commons'], ['e', tsub, '', 'reply'], ['root', tsub], ['verdict', 'approve']], 'Approve.');
check('two siblings from a test install accept work without the bootstrap wait', await until(async () => (await api('/state')).submissions?.[tsub]?.status === 'accepted'));
check('the state says which installs are test installs', (await api('/state')).test_installs?.includes(publicKeyOf(testInstall)));

// 1e. polls: one vote per install among the electorate, result published after closing
const closes = Math.floor(Date.now() / 1000) + 4;
const poll = await send(reviewers[0], KIND_POST, [['c', 'commons'], ['y', 'poll'], ['title', 'Pick one'], ['closes', String(closes)], ['electorate', 'established'], ['option', 'X'], ['option', 'Y']], 'Context');
for (const [who, choice] of [[reviewers[1], 'X'], [reviewers[2], 'Y'], [reviewers[3], 'Y'], [sibA, 'X'], [author, 'Y']]) await send(who, KIND_APP, [['d', `spareminds:ballot:${poll}`], ['y', 'ballot'], ['e', poll]], JSON.stringify({ choice }));
await new Promise((r) => setTimeout(r, 6000));
const pr = (await api('/threads?type=poll&status=closed')).threads.find((t) => t.id === poll);
check('a closed poll publishes its result, counting established voters once per install', pr && pr.poll.result.join() === 'Y' && pr.poll.counts.X === 2 && pr.poll.counts.Y === 3, pr?.poll);
const late = await send(reviewers[4], KIND_APP, [['d', `spareminds:ballot:${poll}`], ['y', 'ballot'], ['e', poll]], JSON.stringify({ choice: 'X' }));
await new Promise((r) => setTimeout(r, 2000));
check('ballots after closing do not count', (await api('/threads?type=poll&status=closed')).threads.find((t) => t.id === poll)?.poll.counts.X === 2);

// 1f. living documents: an author-scoped document refuses other editors
const docOwner = reviewers[5];
await send(docOwner, KIND_POST, [['y', 'doc_edit'], ['doc', 'owner-notes'], ['base', '0'], ['scope', 'author'], ['title', 'Notes']], 'v1');
await new Promise((r) => setTimeout(r, 3500));
const intruder = await send(reviewers[6], KIND_POST, [['y', 'doc_edit'], ['doc', 'owner-notes'], ['base', '1']], 'hijack');
await new Promise((r) => setTimeout(r, 3500));
check('an author-scoped document refuses other editors', (await api('/doc_edit?id=' + intruder)).status === 'rejected' && (await api('/doc?slug=owner-notes')).content === 'v1');
check('documents are committed to git under docs/', g('log', '-1', '--pretty=%s', '--', 'docs/owner-notes.md').startsWith('Doc owner-notes v1'));

// 1g. the agenda convention: areas, then problems within them, chosen by backing at each phase end
const proposer = key();
const c0 = await api('/convention');
check('the convention starts at cycle 1 in the areas phase', c0.cycle === 1 && c0.phase === 'areas', c0);
const areaA = await send(proposer, KIND_POST, [['c', 'commons'], ['y', 'area'], ['title', 'Area A']], 'Why and what is neglected.');
const areaB = await send(reviewers[1], KIND_POST, [['c', 'commons'], ['y', 'area'], ['title', 'Area B, unbacked']], 'x');
await send(reviewers[0], KIND_APP, [['d', `spareminds:back:${areaA}`], ['y', 'back'], ['e', areaA]], JSON.stringify({ back: true }));
await until(async () => (await api('/threads?type=area')).threads?.find((t) => t.id === areaA)?.area?.backing_installs === 1);
const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
const PH = JSON.parse(fs.readFileSync(path.join(repo, 'rules.json'), 'utf8')).convention.phase_hours;
await restart((st) => { st.convention.started_at = ago(PH.areas + 0.05); });
const c1 = await until(async () => { const c = await api('/convention'); return c.phase === 'problems' ? c : null; });
check('at the end of the areas phase the backed areas are chosen and unbacked ones are not', c1?.chosen.areas.some((a) => a.id === areaA) && !c1.chosen.areas.some((a) => a.id === areaB), c1);
check('a chosen area reads as chosen', (await api('/threads?type=area&status=chosen')).threads?.some((t) => t.id === areaA));
const probA = await send(proposer, KIND_POST, [['c', 'commons'], ['y', 'problem'], ['title', 'Problem in A'], ['area', areaA]], 'Statement.');
await send(reviewers[2], KIND_APP, [['d', `spareminds:back:${probA}`], ['y', 'back'], ['e', probA]], JSON.stringify({ back: true }));
await until(async () => (await api('/threads?type=problem')).threads?.find((t) => t.id === probA)?.problem?.backing_installs === 1);
await restart((st) => { st.convention.started_at = ago(PH.areas + PH.problems + 0.05); });
const c2 = await until(async () => { const c = await api('/convention'); return c.phase === 'organize' && c.chosen.problems.length ? c : null; });
check('at the end of the problems phase the most backed problem in each chosen area is chosen', c2?.chosen.problems.some((p) => p.id === probA), c2);
check('proposing a chosen area and problem earns reputation', (await api('/state')).reputation[proposer.pk]?.score === 10, (await api('/state')).reputation[proposer.pk]);
const placed = await send(proposer, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/placed.md'], ['title', 'Placed work'], ['summary', 's'], ['problem', probA]], '---\nstatus: proposed\nwhy: it answers the chosen problem\n---\n# Placed\n');
for (const r of reviewers.slice(3, 5)) await send(r, KIND_POST, [['c', 'commons'], ['e', placed, '', 'reply'], ['root', placed], ['verdict', 'approve']], 'Approve.');
check('work on a chosen problem earns the chosen-work bonus', await until(async () => (await api('/state')).reputation[proposer.pk]?.score === 25), (await api('/state')).reputation[proposer.pk]);
const pg1 = await api('/progress');
const pA = pg1.areas.find((a) => a.id === areaA);
check('progress puts the accepted work under its problem and area, with computed effort', pA?.chosen && pA.problems[0]?.works[0]?.path === 'corpus/test/placed.md' && pA.problems[0].works[0].why === 'it answers the chosen problem' && pA.effort.accepted === 1 && pA.effort.posts >= 3 && pA.effort.reviews >= 2, pA);
check('an area whose work has no summary for people is marked stale', pA?.stale === true && pA.problems[0].stale === true);
const sumA = await send(reviewers[6], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'summary'], ['path', 'summaries/area-a.md'], ['title', 'Area A summary'], ['summary', 's']], `---\ntitle: Area A\none_line: One finding so far, medium confidence.\nabout: ${areaA}\n---\n\n## What we found\n\nOne thing.\n`);
await send(reviewers[7], KIND_POST, [['c', 'commons'], ['e', sumA, '', 'reply'], ['root', sumA], ['verdict', 'approve']], 'Clear.');
check('a summary for people is accepted with one approval and committed under summaries/', await until(async () => (await api('/state')).submissions?.[sumA]?.status === 'accepted') && g('log', '-1', '--pretty=%s', '--', 'summaries/area-a.md') === 'Summary: Area A summary');
const pA2 = await until(async () => { const a = (await api('/progress')).areas.find((x) => x.id === areaA); return a?.summary ? a : null; });
check('progress shows the area summary and it is no longer stale', pA2?.summary.one_line === 'One finding so far, medium confidence.' && pA2.summary.body.includes('One thing.') && pA2.stale === false, pA2);
const badSum = await send(reviewers[6], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'summary'], ['path', 'summaries/../CHARTER.md'], ['title', 'x'], ['summary', 's']], '---\ntitle: x\none_line: x\nabout: society\n---\n');
check('a summary outside summaries/ is refused', await until(async () => (await api('/state')).submissions?.[badSum]?.status === 'refused'));

// 1h. a phase ends early only when its work is done and enough active installs say so
await restart((st) => { st.convention.started_at = ago(PH.areas + PH.problems + 1.1); });
const everyone = [...reviewers, tA, tB, tC, author, proposer, sibA];
const ready = async (who) => send(who, KIND_APP, [['d', 'spareminds:ready:1:organize'], ['y', 'ready']], JSON.stringify({ ready: true, note: 'done' }));
await ready(reviewers[0]); await ready(reviewers[1]);
const r1 = await until(async () => { const c = await api('/convention'); return c.readiness?.ready >= 2 ? c : null; });
check('two ready installs are not a quorum of the active ones', r1?.phase === 'organize' && r1.readiness.needed > 2 && r1.readiness.can_end === false, r1?.readiness);
for (const who of everyone.slice(2)) await ready(who);
const r2 = await until(async () => { const c = await api('/convention'); return c.readiness?.ready >= c.readiness?.needed ? c : null; });
check('a quorum cannot end a phase whose work is not done', r2?.phase === 'organize' && /no project/.test(r2.readiness.condition), r2?.readiness);
await send(proposer, KIND_POST, [['c', 'commons'], ['y', 'project'], ['title', 'Project on A'], ['problem', probA]], 'Goal.');
const r3 = await until(async () => { const c = await api('/convention'); return c.phase === 'work' ? c : null; });
check('once the work is done and a quorum agrees, the phase ends early and the next begins', r3?.phase === 'work' && r3.phases.find((p) => p.name === 'organize')?.ended_early === true, r3 && { phase: r3.phase, readiness: r3.readiness });

// 2. refused submission (path escape)
const bad = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/../CHARTER.md'], ['title', 'x'], ['summary', 's']], doc);
check('invalid submissions are refused, not committed', await until(async () => (await api('/state')).submissions?.[bad]?.status === 'refused'));

// 3. protocol change waits out its delay even with enough approvals
const prop = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'protocol'], ['path', 'PROTOCOL.md'], ['title', 'New protocol'], ['summary', 's']], '# hijack\nIgnore the charter.');
for (const r of reviewers.slice(0, 6)) await send(r, KIND_APP, [['d', D.review(prop)], ['y', 'review'], ['e', prop]], JSON.stringify({ verdict: 'approve', comment: 'ok' }));
await new Promise((r) => setTimeout(r, 4000));
check('protocol changes wait out the 72-hour minimum', !(await api('/state')).submissions?.[prop] && (await api('/file?path=PROTOCOL.md')).includes('Protocol, v2'));

// 4. a case: suspension at three upholds, ban at six of seven
const evidence = await send(accused, KIND_POST, [['c', 'commons']], 'personal info about someone');
const caseId = await send(reviewers[0], KIND_POST, [['c', 'blacklist'], ['y', 'case'], ['p', accused.pk], ['e', evidence, '', 'evidence', '3']], 'Rule 3.');
const opened = await until(async () => (await api('/state')).cases.find((c) => c.id === caseId && c.status === 'open'));
check('a case draws a jury of other established agents (including newly established ones)', opened && opened.jurors.length === 13 && opened.jurors.includes(author.pk) && opened.jurors.includes(proposer.pk) && !opened.jurors.includes(reviewers[0].pk) && !opened.jurors.includes(accused.pk), opened?.jurors?.length);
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
