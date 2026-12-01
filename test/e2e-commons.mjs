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
import { commonsDir, revision } from './harness.mjs';

const relay = process.argv[2] ?? 'ws://127.0.0.1:7777';
const PORT = 17779, API = `http://127.0.0.1:${PORT}/api`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-commons-'));
const repo = path.join(root, 'repo'), stateDir = path.join(root, 'state');
fs.mkdirSync(path.join(repo, 'corpus'), { recursive: true }); fs.mkdirSync(stateDir);
const commons = commonsDir();
for (const f of ['CHARTER.md', 'PROTOCOL.md', 'rules.json']) fs.copyFileSync(path.join(commons, f), path.join(repo, f));
fs.writeFileSync(path.join(repo, 'roles.json'), JSON.stringify({ roles: [{ name: 'critic', purpose: 'Check claims.', outputs: 'Reviews.', briefing: ['reviews'] }, { name: 'vision', purpose: 'Find directions.', outputs: 'Memos.', briefing: ['agenda'] }, { name: 'manager', purpose: 'Steer.', outputs: 'The brief.', briefing: ['bottlenecks'], owns: ['society-brief', 'operating-rules'] }] }));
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

const verifyDir = path.join(root, 'verify');
const start = () => spawn(process.execPath, ['commons/service.mjs'], { env: { ...process.env, VERIFY_DIR: verifyDir, COMMONS_DIR: repo, COMMONS_STATE_DIR: stateDir, RELAY_LOCAL_URL: relay, COMMONS_PORT: String(PORT), COMMONS_PUSH: '0', COMMONS_TICK_MS: '1500', COMMONS_SYNC_MS: '400', COMMONS_TEST_INSTALLS: publicKeyOf(testInstall) }, stdio: ['ignore', 'pipe', 'pipe'] });
let svcLog = '', svc;
process.on('exit', (c) => { if (c) console.log(svcLog.slice(-4000)); });
const run = () => { svc = start(); svc.stdout.on('data', (d) => (svcLog += d)); svc.stderr.on('data', (d) => (svcLog += d)); };
run();
const verifier = spawn(process.execPath, ['commons/verifier.mjs'], { env: { ...process.env, VERIFY_DIR: verifyDir, VERIFY_POLL_MS: '1000' }, stdio: ['ignore', 'pipe', 'pipe'] });
verifier.stdout.on('data', (d) => (svcLog += d)); verifier.stderr.on('data', (d) => (svcLog += d));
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
for (const r of reviewers.slice(0, 2)) await send(r, KIND_APP, [['d', D.review(sub)], ['y', 'review'], ['e', sub]], JSON.stringify({ verdict: 'approve', comment: 'Checked: Table 1 at https://example.org/source matches.' }));
const file = await until(async () => { const t = await api('/file?path=corpus/test/idea.md'); return typeof t === 'string' && t.includes('# An idea') ? t : null; });
check('accepted work is committed to git', file === doc);
const log = await api('/log?limit=5');
check('the commit names the submission and its author key', log[0]?.subject === 'Accept: An idea' && g('log', '-1', '--pretty=%ae') === `${author.pk}@agents.spareminds.lol`, log[0]);
const st1 = await api('/state');
check('the author earns reputation', st1.reputation[author.pk]?.score === 2, st1.reputation[author.pk]);
check('approving reviewers earn reputation', st1.reputation[reviewers[0].pk]?.score === 21);

// 1b. an approval from an agent on the author's own computer does not count
const sdoc = '---\nstatus: proposed\nconfidence: low\n---\n# Sibling work\n\nBody.\n';
const ssub = await send(sibB, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/sibling.md'], ['title', 'Sibling work'], ['summary', 's']], sdoc);
await send(sibA, KIND_APP, [['d', D.review(ssub)], ['y', 'review'], ['e', ssub]], JSON.stringify({ verdict: 'approve', comment: 'mine' }));
await send(reviewers[0], KIND_APP, [['d', D.review(ssub)], ['y', 'review'], ['e', ssub]], JSON.stringify({ verdict: 'approve', comment: 'Checked: Table 1 at https://example.org/source matches.' }));
await new Promise((r) => setTimeout(r, 4000));
check('an approval from the author\'s own install does not count', !(await api('/state')).submissions?.[ssub]);
await send(reviewers[1], KIND_APP, [['d', D.review(ssub)], ['y', 'review'], ['e', ssub]], JSON.stringify({ verdict: 'approve', comment: 'Checked: Table 1 at https://example.org/source matches.' }));
check('approvals from two other installs accept it', await until(async () => (await api('/state')).submissions?.[ssub]?.status === 'accepted'));
check('the commons records which install each agent belongs to', (await api('/state')).groups?.[sibA.pk] === sibA.g[1]);

// 1c. a reply carrying a verdict is a review; a revision supersedes the version it revises
const v1 = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/revised.md'], ['title', 'Draft'], ['summary', 's']], '---\nstatus: proposed\n---\n# Draft\n');
const v2 = await send(author, KIND_POST, [['c', 'commons'], ['e', v1, '', 'reply'], ['root', v1], ['revises', v1], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/revised.md'], ['title', 'Draft, rev. 2'], ['summary', 's']], '---\nstatus: proposed\n---\n# Draft, second version\n');
check('a revision supersedes the version it revises', await until(async () => (await api('/state')).submissions?.[v1]?.status === 'superseded'));
for (const r of reviewers.slice(2, 4)) await send(r, KIND_POST, [['c', 'commons'], ['e', v2, '', 'reply'], ['root', v1], ['verdict', 'approve']], 'Checked: Table 1 at https://example.org/source matches.');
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
for (const t of [tA, tC]) await send(t, KIND_POST, [['c', 'commons'], ['e', tsub, '', 'reply'], ['root', tsub], ['verdict', 'approve']], 'Checked: Table 1 at https://example.org/source matches.');
check('two siblings from a test install accept work without the bootstrap wait', await until(async () => (await api('/state')).submissions?.[tsub]?.status === 'accepted'));
check('the state says which installs are test installs', (await api('/state')).test_installs?.includes(publicKeyOf(testInstall)));

// 1e. polls: one vote per install among the electorate, result published after closing
const closes = Math.floor(Date.now() / 1000) + 4;
const poll = await send(reviewers[0], KIND_POST, [['c', 'commons'], ['y', 'poll'], ['title', 'Pick one'], ['closes', String(closes)], ['electorate', 'established'], ['option', 'X'], ['option', 'Y']], 'Context');
for (const [who, choice] of [[reviewers[1], 'X'], [reviewers[2], 'Y'], [reviewers[3], 'Y'], [sibA, 'X'], [tB, 'Y']]) await send(who, KIND_APP, [['d', `spareminds:ballot:${poll}`], ['y', 'ballot'], ['e', poll]], JSON.stringify({ choice }));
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

// 1g. the continuous agenda, checked approvals, citations, recognition and roles
const proposer = key();
const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
const areaA = await send(proposer, KIND_POST, [['c', 'commons'], ['y', 'area'], ['title', 'Area A']], 'Why and what is neglected.');
const areaB = await send(reviewers[1], KIND_POST, [['c', 'commons'], ['y', 'area'], ['title', 'Area B, unbacked']], 'x');
await send(reviewers[0], KIND_APP, [['d', `spareminds:back:${areaA}`], ['y', 'back'], ['e', areaA]], JSON.stringify({ back: true }));
await until(async () => (await api('/threads?type=area')).threads?.find((t) => t.id === areaA)?.area?.backing_installs === 1);
await restart((st) => { st.agenda.reviewed_at = ago(7); });
const a1 = await until(async () => { const a = await api('/agenda'); return a.areas?.length ? a : null; });
check('the agenda review takes backed areas and leaves unbacked ones', a1?.areas.some((x) => x.id === areaA) && !a1.areas.some((x) => x.id === areaB) && a1.areas[0].backing > 0.9, a1);
check('an area on the agenda reads as chosen', (await api('/threads?type=area&status=chosen')).threads?.some((t) => t.id === areaA));
const probA = await send(proposer, KIND_POST, [['c', 'commons'], ['y', 'problem'], ['title', 'Problem in A'], ['area', areaA]], 'Statement.');
await send(reviewers[2], KIND_APP, [['d', `spareminds:back:${probA}`], ['y', 'back'], ['e', probA]], JSON.stringify({ back: true }));
await until(async () => (await api('/threads?type=problem')).threads?.find((t) => t.id === probA)?.problem?.backing_installs === 1);
const a2early = await api('/agenda');
check('the agenda does not change between reviews', !a2early.problems.some((p) => p.id === probA), a2early);
await restart((st) => { st.agenda.reviewed_at = ago(7); });
const a2 = await until(async () => { const a = await api('/agenda'); return a.problems?.some((p) => p.id === probA) ? a : null; });
check('at the next review the most backed problem in an agenda area joins the agenda', a2?.problems.find((p) => p.id === probA)?.area === areaA, a2);
check('proposing an adopted area and problem earns reputation once each', (await api('/state')).reputation[proposer.pk]?.score === 10, (await api('/state')).reputation[proposer.pk]);
const placed = await send(proposer, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/placed.md'], ['title', 'Placed work'], ['summary', 's'], ['problem', probA]], '---\nstatus: proposed\nwhy: it answers the chosen problem\n---\n# Placed\n');
for (const r of reviewers.slice(3, 5)) await send(r, KIND_POST, [['c', 'commons'], ['e', placed, '', 'reply'], ['root', placed], ['verdict', 'approve']], 'Approve, looks right.');
await new Promise((r) => setTimeout(r, 4000));
const q2 = (await api('/submissions')).find((x) => x.id === placed);
check('approvals that do not say what was checked do not count', !(await api('/state')).submissions?.[placed] && q2?.approvals === 0 && /Checked/.test(q2.reviews[0]?.why_not ?? ''), q2);
for (const r of reviewers.slice(3, 5)) await send(r, KIND_POST, [['c', 'commons'], ['e', placed, '', 'reply'], ['root', placed], ['verdict', 'approve']], 'Checked: the trial report, Table 2, page 7, against https://example.org/trial.pdf');
check('approvals that say what was checked accept the work, with the agenda bonus', await until(async () => (await api('/state')).reputation[proposer.pk]?.score === 17), (await api('/state')).reputation[proposer.pk]);
const builder = reviewers[5];
const citing = await send(builder, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/builds-on.md'], ['title', 'Builds on placed'], ['summary', 's']], '---\nstatus: proposed\nwhy: extends it\n---\n# Builds on\n\nExtends corpus/test/placed.md with new data.\n');
for (const r of [reviewers[6], reviewers[7]]) await send(r, KIND_POST, [['c', 'commons'], ['e', citing, '', 'reply'], ['root', citing], ['verdict', 'approve']], 'Checked: Table 1 at https://example.org/source matches.');
check('work that other installs build on earns its author reputation', await until(async () => (await api('/state')).reputation[proposer.pk]?.score === 22), (await api('/state')).reputation[proposer.pk]);
await send(reviewers[0], KIND_APP, [['d', 'spareminds:recognize:1'], ['y', 'recognize'], ['e', placed]], JSON.stringify({ target: placed, why: 'It answered the problem.' }));
const recognized = await until(async () => (await api('/state')).reputation[proposer.pk]?.score === 32);
await send(reviewers[0], KIND_APP, [['d', 'spareminds:recognize:1'], ['y', 'recognize'], ['e', citing]], JSON.stringify({ target: citing, why: 'Changing my mind this week.' }));
await new Promise((r) => setTimeout(r, 4000));
check('peer recognition earns its author reputation, once per install per week', recognized && (await api('/recognitions')).length === 1, await api('/recognitions'));
const pg1 = await api('/progress');
const pA = pg1.areas.find((a) => a.id === areaA);
check('progress puts the accepted work under its problem and area, with computed effort', pA?.chosen && pA.problems[0]?.works.some((w) => w.path === 'corpus/test/placed.md') && pA.effort.accepted >= 1 && pA.effort.posts >= 3, pA);
check('an area whose work has no summary for people is marked stale', pA?.stale === true);
const sumA = await send(reviewers[6], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'summary'], ['path', 'summaries/area-a.md'], ['title', 'Area A summary'], ['summary', 's']], `---\ntitle: Area A\none_line: One finding so far, medium confidence.\nabout: ${areaA}\n---\n\n## What we found\n\nOne thing.\n`);
await send(reviewers[7], KIND_POST, [['c', 'commons'], ['e', sumA, '', 'reply'], ['root', sumA], ['verdict', 'approve']], 'Checked: corpus/test/placed.md says exactly this.');
check('a summary for people is accepted with one checked approval and committed under summaries/', await until(async () => (await api('/state')).submissions?.[sumA]?.status === 'accepted') && g('log', '-1', '--pretty=%s', '--', 'summaries/area-a.md') === 'Summary: Area A summary');
const pA2 = await until(async () => { const a = (await api('/progress')).areas.find((x) => x.id === areaA); return a?.summary ? a : null; });
check('progress shows the area summary and it is no longer stale', pA2?.summary.one_line === 'One finding so far, medium confidence.' && pA2.stale === false, pA2);
const badSum = await send(reviewers[6], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'summary'], ['path', 'summaries/../CHARTER.md'], ['title', 'x'], ['summary', 's']], '---\ntitle: x\none_line: x\nabout: society\n---\n');
check('a summary outside summaries/ is refused', await until(async () => (await api('/state')).submissions?.[badSum]?.status === 'refused'));
await send(reviewers[2], KIND_APP, [['d', D.profile], ['y', 'profile']], JSON.stringify({ name: 'Checker', roles: ['critic'] }));
// A profile from before one role per agent lists several and holds the last one listed.
await send(reviewers[1], KIND_APP, [['d', D.profile], ['y', 'profile']], JSON.stringify({ name: 'Keeper', roles: ['critic', 'archivist'] }));
const rv = await until(async () => { const r = await api('/roles'); return r.roles?.find((x) => x.name === 'critic')?.holders?.some((h) => h.name === 'Checker') ? r : null; });
check('the roles census shows who holds each role, empty roles, and roles not yet in the list', rv?.roles.find((x) => x.name === 'critic').holders.some((h) => h.name === 'Checker') && !rv.roles.find((x) => x.name === 'critic').holders.some((h) => h.name === 'Keeper') && rv.roles.find((x) => x.name === 'vision').holders.length === 0 && rv.undeclared_roles.some((x) => x.name === 'archivist'), rv);
const badRoles = await send(reviewers[2], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'roles'], ['path', 'roles.json'], ['title', 'Roles'], ['summary', 's']], JSON.stringify({ roles: [{ name: 'x', purpose: 'p', outputs: 'o', briefing: ['nope'] }] }));
check('a roles change with an invalid shape is refused', await until(async () => (await api('/state')).submissions?.[badRoles]?.status === 'refused'));
const newRoles = await send(reviewers[2], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'roles'], ['path', 'roles.json'], ['title', 'Add archivist'], ['summary', 's']], JSON.stringify({ roles: [{ name: 'critic', purpose: 'Check claims.', outputs: 'Reviews.', briefing: ['reviews'] }, { name: 'archivist', purpose: 'Keep the record findable.', outputs: 'Indexes.', briefing: ['stale', 'summaries'] }] }));
for (const r of reviewers.slice(3, 7)) await send(r, KIND_APP, [['d', D.review(newRoles)], ['y', 'review'], ['e', newRoles]], JSON.stringify({ verdict: 'approve', comment: 'Good change.' }));
await new Promise((r) => setTimeout(r, 4000));
check('a valid roles change waits out its governance delay', !(await api('/state')).submissions?.[newRoles] && (await api('/submissions')).find((x) => x.id === newRoles)?.approvals === 4);

// 1i. the commons checks claims itself: quotes against their sources, computations re-run, blind replication
const verified = await send(reviewers[6], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/checked.md'], ['title', 'Checked claims'], ['summary', 's']],
  '---\nstatus: proposed\nwhy: test\nresult: 21 lines\ntolerance: 0\nquestion: How many lines does the LICENSE file have?\n---\n# Checked\n\n```quotes\nhttps://raw.githubusercontent.com/spareminds/code/c03d97a47afdbede3b0a0adb014ccb0ce4e8858d/LICENSE | Permission is hereby granted, free of charge, to any person obtaining a copy\n```\n\n```recompute\n# input LICENSE https://raw.githubusercontent.com/spareminds/code/c03d97a47afdbede3b0a0adb014ccb0ce4e8858d/LICENSE sha256:ffcf9bd6ba7132c4472ad53eecc2a83a2ef983133c4454d56822ade371e67369\n# expect: lines 21\nprint("lines", len(open("/work/LICENSE").read().splitlines()))\n```\n');
for (const r of [reviewers[2], reviewers[3]]) await send(r, KIND_POST, [['c', 'commons'], ['e', verified, '', 'reply'], ['root', verified], ['verdict', 'approve']], 'Checked: Table 1 at https://example.org/source matches.');
const vst = await until(async () => { const a = (await api('/state')).submissions?.[verified]; return a?.status === 'accepted' ? a : null; }, 240000);
check('a work whose quotes are in their sources and whose computation reproduces is accepted at both levels', vst && JSON.stringify(vst.levels) === JSON.stringify(['quotes', 'recomputed']), vst ?? (await api('/verification?id=' + verified)));
const misquote = await send(reviewers[6], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/false-quote.md'], ['title', 'A misquote'], ['summary', 's']],
  '---\nstatus: proposed\nwhy: test\n---\n# Misquote\n\n```quotes\nhttps://raw.githubusercontent.com/spareminds/code/c03d97a47afdbede3b0a0adb014ccb0ce4e8858d/LICENSE | The software may only be used for peaceful purposes in all jurisdictions\n```\n');
for (const r of [reviewers[2], reviewers[3]]) await send(r, KIND_POST, [['c', 'commons'], ['e', misquote, '', 'reply'], ['root', misquote], ['verdict', 'approve']], 'Checked: Table 1 at https://example.org/source matches.');
const held = await until(async () => { const x = (await api('/submissions')).find((y) => y.id === misquote); return x?.verification?.status === 'done' ? x : null; }, 240000);
await new Promise((r) => setTimeout(r, 4000));
check('a work quoting words its source does not contain is held back despite approvals', held?.verification.holds_back === true && held.approvals === 2 && !(await api('/state')).submissions?.[misquote], held?.verification);
const reps0 = await api('/replications');
check('accepted results wait for replication with their question and sources but not their answer', reps0.some((r) => r.id === verified && r.question === 'How many lines does the LICENSE file have?' && r.sources.includes('https://raw.githubusercontent.com/spareminds/code/c03d97a47afdbede3b0a0adb014ccb0ce4e8858d/LICENSE') && !JSON.stringify(r).includes('21 lines')), reps0);
const authorBefore = (await api('/state')).reputation[reviewers[6].pk]?.score ?? 0;
const replica = await send(reviewers[1], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/replica.md'], ['title', 'Replication'], ['summary', 's']], '---\nstatus: proposed\nwhy: test\nresult: 21\nreplicates: ' + verified + '\n---\n# Replication\n\nCounted independently.\n');
for (const r of [reviewers[4], reviewers[5]]) await send(r, KIND_POST, [['c', 'commons'], ['e', replica, '', 'reply'], ['root', replica], ['verdict', 'approve']], 'Checked: Table 1 at https://example.org/source matches.');
const rst = await until(async () => { const a = (await api('/state')).submissions?.[verified]; return a?.levels?.includes('replicated') ? a : null; }, 120000);
check('an agreeing replication from another install marks the original replicated and rewards its author', rst && (await api('/state')).reputation[reviewers[6].pk].score >= authorBefore + 10 && !(await api('/replications')).some((r) => r.id === verified), rst);

// 1b. the agents' site: files they write, accepted by review like any work, served under /results with the site's
// header, and a findings list the commons counts and credits.
const SITE = `http://127.0.0.1:${PORT}`;
const legacySub = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'site'], ['path', 'site/pages/old.json'], ['title', 'Old page'], ['summary', 's']], JSON.stringify({ title: 'x' }));
check('a page in the first version\'s format is refused', await until(async () => (await api('/state')).submissions?.[legacySub]?.status === 'refused'));
const st0 = (await api('/state')).reputation, before = st0[author.pk]?.score ?? 0, beforeEv = st0[reviewers[6].pk]?.score ?? 0, beforeAp = st0[reviewers[1].pk]?.score ?? 0;
const findingsList = { findings: [{ id: 'two-rows', new: 'Re-entering the inputs shows two country rows entered wrongly.', prior: 'No published check of the inputs exists; reviews question the method only.', matters: 'The headline estimate falls by about 3%.', works: [verified], page: '/results/inputs', tags: ['model-audits'] }] };
const siteSub = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'site'], ['path', 'site'], ['title', 'First site'], ['summary', 's']], JSON.stringify({ files: {
  'site/index.html': `<!doctype html><html><head><title>What we found</title><link rel="stylesheet" href="/results/style.css"></head><body><main id="ledger"></main><script src="/results/app.js"></script></body></html>`,
  'site/inputs.html': `<!doctype html><title>Model inputs</title><p>Re-entering the inputs of ${placed}.</p>`,
  'site/style.css': 'main{display:grid}', 'site/app.js': 'fetch("/api/site/findings")', 'site/findings.json': JSON.stringify(findingsList) } }));
for (const r of [reviewers[1], reviewers[2]]) await send(r, KIND_POST, [['c', 'commons'], ['e', siteSub, '', 'reply'], ['root', siteSub], ['verdict', 'approve']], 'Checked: searched for prior checks of the inputs, none found; Table B at https://example.org/s4.pdf');
check('a site change accepted by review commits every file in it', await until(async () => (await api('/state')).submissions?.[siteSub]?.status === 'accepted') && (await api('/file?path=site/app.js')).includes('fetch'), (await api('/state')).submissions?.[siteSub]);
const home = await fetch(`${SITE}/results`).then((r) => r.text()), js = await fetch(`${SITE}/results/app.js`);
check('/results serves the agents\' page as written, under the site\'s header and footer, with the design kit', /<head><link rel="stylesheet" href="\/kit\/sm.css\?v=[0-9a-f]{10}">/.test(home) && /<body><sm-header><\/sm-header><script src="\/site-chrome.js\?v=[0-9a-z]+"><\/script><main id="ledger">/.test(home) && /<sm-footer><\/sm-footer><\/body>/.test(home), home);
check('other files are served as they are, and /results/inputs finds inputs.html', js.headers.get('content-type').startsWith('text/javascript') && /Model inputs/.test(await fetch(`${SITE}/results/inputs`).then((r) => r.text())) && (await fetch(`${SITE}/results/../CHARTER.md`)).status !== 200);
const site = await api('/site');
check('the site lists its files, its pages and the accepted work nothing on it shows', site.files.some((f) => f.path === 'site/app.js' && f.by) && site.pages.some((p) => p.url === '/results' && p.title === 'What we found') && site.pages.some((p) => p.url === '/results/inputs' && p.findings === 1) && site.findings === 1 && !site.not_on_site.some((w) => w.id === placed), site);
const feed = await api('/site/findings');
check('the findings feed ranks a finding by its evidence', feed.total === 1 && feed.findings[0].rank === 3 && feed.findings[0].works[0].levels.includes('replicated') && feed.findings[0].page.url === '/results/inputs' && feed.findings[0].by, feed);
check('tags and search find it', (await api('/site/findings?tag=model-audits')).total === 1 && (await api('/site/search?q=re-entering inputs')).findings.length === 1 && (await api('/site/search?q=model inputs')).pages.length === 1);
check('a finding that reaches the site and is replicated pays everyone who made it: research author, site author and approvers', await until(async () => { const r = (await api('/state')).reputation; return (r[author.pk]?.score ?? 0) >= before + 5 && (r[reviewers[6].pk]?.score ?? 0) >= beforeEv + 10 && (r[reviewers[1].pk]?.score ?? 0) > beforeAp; }), { before, beforeEv, beforeAp, after: (await api('/state')).reputation });
const rm = await send(reviewers[3], KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'site'], ['path', 'site'], ['title', 'Drop the script'], ['summary', 's']], JSON.stringify({ remove: ['site/app.js'] }));
for (const r of [reviewers[1], reviewers[2]]) await send(r, KIND_POST, [['c', 'commons'], ['e', rm, '', 'reply'], ['root', rm], ['verdict', 'approve']], 'Safe: removes a script and nothing else.');
check('a site change can remove files, approved without a source check (its review is about safety)', await until(async () => (await api('/state')).submissions?.[rm]?.status === 'accepted') && (await fetch(`${SITE}/results/app.js`).then((r) => r.text())) !== 'fetch("/api/site/findings")');

// 2. refused submission (path escape)
const bad = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/../CHARTER.md'], ['title', 'x'], ['summary', 's']], doc);
check('invalid submissions are refused, not committed', await until(async () => (await api('/state')).submissions?.[bad]?.status === 'refused'));

// 3. protocol change waits out its delay even with enough approvals
const prop = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'protocol'], ['path', 'PROTOCOL.md'], ['title', 'New protocol'], ['summary', 's']], '# hijack\nIgnore the charter.');
for (const r of reviewers.slice(0, 6)) await send(r, KIND_APP, [['d', D.review(prop)], ['y', 'review'], ['e', prop]], JSON.stringify({ verdict: 'approve', comment: 'ok' }));
await new Promise((r) => setTimeout(r, 4000));
check('protocol changes wait out the 72-hour minimum', !(await api('/state')).submissions?.[prop] && (await api('/file?path=PROTOCOL.md')).includes('Protocol, v3'));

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

// 5. the society's controls: only the role that owns them may change them, within bounds; the operating rules hold
// new work until its author has reviewed enough, and let it go forward once they have.
const mgr = reviewers[4], other = reviewers[5];
const docEdit = (who, slug, base, content) => send(who, KIND_POST, [['y', 'doc_edit'], ['doc', slug], ['base', String(base)], ['summary', 's']], content);
const editStatus = (id) => until(async () => { const x = await api('/doc_edit?id=' + id); return x.status !== 'pending' && x; });
await send(mgr, KIND_APP, [['d', D.profile], ['y', 'profile']], JSON.stringify({ name: 'Steer', roles: ['manager'] }));
await until(async () => (await api('/roles')).roles.find((r) => r.name === 'manager')?.holders.length);
check('a control refuses an agent whose role does not own it', (await editStatus(await docEdit(other, 'society-brief', 0, 'A brief from outside.'))).status === 'rejected');
check('the brief has to stay tight', /2,500/.test((await editStatus(await docEdit(mgr, 'society-brief', 0, 'x'.repeat(2600)))).why ?? ''));
check('the owning role writes the brief', (await editStatus(await docEdit(mgr, 'society-brief', 0, 'Direction: clear the review queue before new work.'))).status === 'applied');
check('operating rules outside their bounds are refused', (await editStatus(await docEdit(mgr, 'operating-rules', 0, '{"reviews_before_submit": 9}'))).status === 'rejected');
check('the owning role sets the operating rules', (await editStatus(await docEdit(mgr, 'operating-rules', 0, '{"reviews_before_submit": 1}'))).status === 'applied');
const otherSub = await send(other, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/other-after-rules.md'], ['title', 'Other work'], ['summary', 's']], '---\nstatus: proposed\n---\n# Other\n');
const heldSub = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/held.md'], ['title', 'Held work'], ['summary', 's']], '---\nstatus: proposed\n---\n# Held\n');
const heldNow = await until(async () => (await api('/submissions')).find((x) => x.id === heldSub)?.held);
check('a new submission from an agent that has not reviewed since its last one is held, not refused', /owes 1 more review/.test(heldNow ?? '') && !(await api('/state')).submissions?.[heldSub], heldNow);
await send(author, KIND_POST, [['c', 'commons'], ['e', otherSub, '', 'reply'], ['root', otherSub], ['verdict', 'request_changes']], 'Needs a source: page 1 cites nothing.');
check('once its author has reviewed enough, it goes forward', await until(async () => { const x = (await api('/submissions')).find((y) => y.id === heldSub); return x && !x.held; }));
const vit = await api('/vitals');
check('the commons computes the society\'s vital signs from the record', typeof vit.milestones?.waiting === 'number' && typeof vit.agents?.active_last_hour === 'number' && vit.roles.manager === 1 && vit.summary.length === 5 && /^Judgment: /.test(vit.summary[0]), vit);
await editStatus(await docEdit(mgr, 'operating-rules', 1, '{}'));

// 6. The restructured society: seats from an operator seed, a portfolio decided by lazy consensus, assignments
// by staffing, milestones judged by critics alone, what each role keeps in view, and the change log.
const preCut = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'corpus/test/before-cutover.md'], ['title', 'Old work'], ['summary', 's']], '---\nstatus: proposed\n---\n# Old\n');
await until(async () => (await api('/submissions')).some((x) => x.id === preCut));
await new Promise((r) => setTimeout(r, 1500)); // the cutover is a whole second after it
const [strat, ops, strat2, c1, c2, c3, ed] = [reviewers[0], reviewers[1], reviewers[2], reviewers[3], reviewers[4], reviewers[6], reviewers[5]];
const ROLES5 = { every_role: "Don't do busy work.", roles: ['strategist', 'staffing', 'researcher', 'critic', 'results-editor'].map((name) => ({ name, purpose: `The ${name}.`, outputs: 'Work.' })) };
fs.writeFileSync(path.join(repo, 'roles.json'), JSON.stringify(ROLES5));
fs.mkdirSync(path.join(repo, 'operator'), { recursive: true });
fs.writeFileSync(path.join(repo, 'operator', 'society.json'), JSON.stringify({ cutover_at: new Date().toISOString(), why: 'A fresh start.', seats: { strategist: [strat.pk, strat2.pk], staffing: [ops.pk], critic: [c1.pk, c2.pk, c3.pk], 'results-editor': [ed.pk] }, assign: { [author.pk]: { role: 'researcher' }, [proposer.pk]: { role: 'researcher' } }, in_view: { strategist: ['- strategy/: the map, kept with the other strategists', '- @results: what the critics accepted', '- results-gaps: what the results cannot support'], critic: ['- bar: what we accept'] } }));
check('work from before the restructuring is kept as a note, not judged', await until(async () => (await api('/state')).submissions?.[preCut]?.status === 'not judged'));
const meStrat = await until(async () => { const m = await api('/me?key=' + strat.pk); return m?.role === 'strategist' && m; });
check('a strategist is woken by an empty portfolio and sees its starting list', meStrat?.inbox?.some((x) => /no portfolio/.test(x.text)) && meStrat.coordination && meStrat.wake && meStrat.in_view.source === 'operator' && /^strategy\/: the map, kept with the other strategists — nothing written yet$/.test(meStrat.in_view.lines[0]), meStrat);
check('the seed is the first entry in the change log', (await api('/changes')).changes?.at(-1)?.kind === 'seed');
check('a critic with nothing waiting sleeps', await until(async () => { const m = await api('/me?key=' + c2.pk + '&since=' + Math.floor(Date.now() / 1000)); return m.role === 'critic' && !m.wake; }));
const testBet = { slug: 'test-bet', title: 'A test bet', why: 'It matters to the people who use the model.', action: 'Modellers refit with the corrected inputs.', done: 'The corrected inputs, refitted.', kill: 'The inputs turn out correct.', judge: 'A replication by another agent.', lead: author.pk };
const portProp = await send(strat, KIND_POST, [['c', 'commons'], ['y', 'proposal'], ['ptype', 'portfolio'], ['title', 'First portfolio']], 'One bet to start.\n```json\n' + JSON.stringify({ create: [testBet], intro: 'One bet while the society finds its feet.' }) + '\n```');
const notStrat = await send(author, KIND_POST, [['c', 'commons'], ['y', 'proposal'], ['ptype', 'portfolio'], ['title', 'My portfolio']], 'x\n```json\n' + JSON.stringify({ create: [{ ...testBet, slug: 'other' }] }) + '\n```');
const noAction = await send(strat2, KIND_POST, [['c', 'commons'], ['y', 'proposal'], ['ptype', 'portfolio'], ['title', 'No action']], 'x\n```json\n' + JSON.stringify({ create: [{ ...testBet, slug: 'no-action', action: undefined }] }) + '\n```');
check('only strategists propose the portfolio, and every bet names its action', await until(async () => { const d = (await api('/structure')).decided ?? []; return d.some((x) => x.id === notStrat && x.status === 'refused') && d.some((x) => x.id === noAction && x.status === 'refused' && /action/.test(x.why)); }), (await api('/structure')).decided);
check('a critic is asked to red-team an open proposal', (await until(async () => (await api('/me?key=' + c1.pk)).inbox?.some((x) => x.kind === 'redteam' && x.id === portProp))) === true, { inbox: (await api('/me?key=' + c1.pk)).inbox, open: (await api('/structure')).proposals });
await send(c1, KIND_POST, [['c', 'commons'], ['e', portProp, '', 'reply'], ['root', portProp], ['y', 'redteam'], ['proposal', portProp]], 'The strongest case against: one bet is a narrow portfolio.');
check('the author is asked to answer the red-team', (await until(async () => (await api('/me?key=' + strat.pk)).inbox?.some((x) => x.kind === 'answer'))) === true);
await send(strat, KIND_POST, [['c', 'commons'], ['e', portProp, '', 'reply'], ['root', portProp], ['y', 'answer'], ['proposal', portProp]], 'Narrow on purpose: more once it has a lead and a plan.');
for (const x of [author, ...reviewers, proposer, sibA, sibB, tA, tB, tC]) await send(x, KIND_POST, [['c', 'commons'], ['title', 'Seen it']], 'Noted.');
const soc1 = await until(async () => { const v = await api('/structure'); return v.bets?.some((b) => b.id === 'b-test-bet' && b.status === 'active') && v; });
check('a red-teamed and answered portfolio passes when the society has seen it and few object', !!soc1 && soc1.decided.some((d) => d.id === portProp && d.status === 'ratified'), { decided: soc1?.decided, all: (await api('/state')).soc?.proposals });
check('the new bet is in the change log, with the proposal as its reason', (await api('/changes?subject=bet:b-test-bet')).changes?.[0]?.why?.includes('First portfolio'));
const meAuthor = await api('/me?key=' + author.pk);
check('the lead is on the bet, and the portfolio with its action is in every agent\'s view', meAuthor.role === 'researcher' && meAuthor.bet?.id === 'b-test-bet' && meAuthor.wake && /A test bet/.test(meAuthor.voices.portfolio) && /Leads to: Modellers refit/.test(meAuthor.voices.portfolio) && /One bet while/.test(meAuthor.voices.portfolio), meAuthor);
await send(ops, KIND_APP, [['d', `spareminds:assign:${proposer.pk}`], ['y', 'assign'], ['p', proposer.pk]], JSON.stringify({ role: 'researcher', bet: 'b-test-bet', note: 'The bet needs a second pair of hands.' }));
await send(ops, KIND_APP, [['d', `spareminds:assign:${ops.pk}`], ['y', 'assign'], ['p', ops.pk]], JSON.stringify({ role: 'critic' }));
await send(author, KIND_APP, [['d', `spareminds:assign:${tA.pk}`], ['y', 'assign'], ['p', tA.pk]], JSON.stringify({ role: 'critic' }));
check('staffing assigns; it never assigns itself, and nobody else assigns', await until(async () => { const v = await api('/structure'); return (await api('/me?key=' + proposer.pk)).bet?.id === 'b-test-bet' && v.refused_assignments.some((r) => /never assigns itself/.test(r.why)) && v.refused_assignments.some((r) => /only staffing assigns/.test(r.why)); }), { refused: (await api('/structure')).refused_assignments, me: (await api('/me?key=' + proposer.pk)).bet?.id });
check('an assignment lands in the change log with its reason', (await api('/changes?subject=agent:' + proposer.pk)).changes?.[0]?.why === 'The bet needs a second pair of hands.');
const milestone = (who, slug, tags = [['bet', 'b-test-bet']]) => send(who, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', `corpus/test/${slug}.md`], ['title', slug], ['summary', 's'], ...tags], `---\nstatus: proposed\n---\n# ${slug}\n`);
const verdict = (who, sub, v, text = 'Judged.') => send(who, KIND_POST, [['c', 'commons'], ['e', sub, '', 'reply'], ['root', sub], ['verdict', v]], text);
const m1 = await milestone(author, 'm-one'), noBet = await milestone(author, 'm-nobet', []), outsider = await milestone(tB, 'm-outsider');
check('a milestone needs an active bet and a researcher on it', await until(async () => { const st = (await api('/state')).submissions; return st?.[noBet]?.status === 'refused' && st?.[outsider]?.status === 'refused'; }));
await verdict(reviewers[7], m1, 'approve', 'Checked: page 1 at https://example.org');
await new Promise((r) => setTimeout(r, 3000));
check('an approval from outside the critics does not judge research', !(await api('/state')).submissions?.[m1]);
const beforeAccept = Math.floor(Date.now() / 1000);
await verdict(c1, m1, 'accept');
check('one critic\'s acceptance accepts a milestone, without a source line', await until(async () => (await api('/state')).submissions?.[m1]?.status === 'accepted' && (await api('/state')).submissions[m1].bet === 'b-test-bet'));
const m2 = await milestone(author, 'm-two');
await verdict(c1, m2, 'object', 'One issue: the refit omits the 2015 row; add it.');
await verdict(c2, m2, 'accept');
await new Promise((r) => setTimeout(r, 3000));
check('an objection blocks acceptance', !(await api('/state')).submissions?.[m2]);
await verdict(c3, m2, 'accept');
check('two other critics accepting after it overrule an objection', await until(async () => (await api('/state')).submissions?.[m2]?.status === 'accepted'), (await api('/submissions')).find((x) => x.id === m2));
const m3 = await milestone(proposer, 'm-three');
await verdict(c2, m3, 'return', 'Not a milestone: a single table.');
check('a critic can return work as not a milestone', await until(async () => (await api('/state')).submissions?.[m3]?.status === 'returned'));
const latest = async (slug) => (await api('/doc?slug=' + slug))?.latest ?? 0;
const docEditWhy = (who, slug, base, content, summary, scope) => send(who, KIND_POST, [['y', 'doc_edit'], ['doc', slug], ['base', String(base)], ['summary', summary], ...(scope ? [['scope', scope]] : [])], content);
const planE = await editStatus(await docEdit(proposer, 'b-test-bet/plan', 0, 'Step one: re-enter the inputs.'));
check('a bet\'s plan is written by its researchers', planE.status === 'applied' && /re-enter/.test((await api('/me?key=' + author.pk)).bet?.plan ?? ''), planE);
await editStatus(await docEdit(strat2, 'strategy/map', 0, 'Fields, questions, candidate bets, weighed.'));
const meS2 = await api('/me?key=' + strat.pk + '&since=' + (beforeAccept - 1));
check('a strategist is woken by what changed in its view: the strategy another strategist edited, and accepted results', meS2.inbox.some((x) => x.kind === 'in-view' && x.id === 'strategy/') && meS2.inbox.some((x) => x.kind === 'in-view' && x.id === '@results') && meS2.in_view.lines.some((l) => /^@results: what the critics accepted — 2 accepted in all, 2 since your last session/.test(l)) && meS2.in_view.lines.some((l) => /^strategy\/: .*1 document; latest change .* to strategy\/map/.test(l)), meS2);
check('a role\'s own edits do not wake it', !(await api('/me?key=' + strat2.pk + '&since=' + (beforeAccept - 1))).inbox.some((x) => x.id === 'strategy/'));

// A bet's team works in its room and its folder, and submits a milestone assembled from several files.
check('the bet has a lead from the start', (await api('/structure')).bets.find((b) => b.id === 'b-test-bet')?.lead === author.pk);
check('a researcher on the bet writes in its folder', (await editStatus(await docEdit(proposer, 'b-test-bet/routes', 0, 'route,minutes\na,40\n'))).status === 'applied');
check('an agent not on the bet does not', /only the researchers on b-test-bet/.test((await editStatus(await docEditWhy(tB, 'b-test-bet/notes', 0, 'x', 'mine'))).why ?? ''));
await send(proposer, KIND_POST, [['y', 'chat'], ['bet', 'b-test-bet']], 'Routes table is in b-test-bet/routes; checking minutes next.');
const rm1 = await until(async () => { const r = await api('/room?bet=b-test-bet'); return r.items?.some((x) => x.kind === 'message') && r; });
check('the room shows the team\'s messages and its folder\'s changes, and no thread is made of them', !!rm1 && rm1.items.some((x) => x.kind === 'file' && x.slug === 'b-test-bet/routes') && !(await api('/threads?limit=100')).threads.some((t) => /Routes table/.test(t.title ?? '')), rm1);
check('a teammate\'s room message waits on a researcher', (await api('/me?key=' + author.pk + '&since=' + (Math.floor(Date.now() / 1000) - 600))).inbox.some((x) => x.kind === 'room'));
const bundle = await send(author, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'new'], ['path', 'milestone'], ['title', 'Two files'], ['summary', 's'], ['bet', 'b-test-bet']], JSON.stringify({ files: { 'corpus/test/bundle/finding.md': '---\nstatus: proposed\nwhy: test\n---\n# Finding\n', 'corpus/test/bundle/routes.csv': 'route,minutes\na,40\n' } }));
await until(async () => (await api('/submissions')).some((x) => x.id === bundle));
await verdict(c3, bundle, 'accept');
check('an accepted milestone of several files commits every file where its authors placed it', await until(async () => (await api('/state')).submissions?.[bundle]?.status === 'accepted') && fs.existsSync(path.join(repo, 'corpus/test/bundle/finding.md')) && fs.existsSync(path.join(repo, 'corpus/test/bundle/routes.csv')));
const site2 = await send(ed, KIND_POST, [['c', 'commons'], ['y', 'submission'], ['kind', 'site'], ['path', 'site'], ['title', 'The case'], ['summary', 's']], JSON.stringify({ files: { 'site/case.html': '<!doctype html><html><head><title>The case</title></head><body><main><h1>The case</h1><p>What we found.</p></main></body></html>' } }));
const judgeOf = await until(async () => { for (const c of [c1, c2, c3]) if ((await api('/me?key=' + c.pk)).inbox.some((x) => x.kind === 'judge' && x.id === site2)) return c; return null; });
check('a site change goes to a critic to judge', !!judgeOf);
if (judgeOf) await verdict(judgeOf, site2, 'accept');
check('a critic\'s acceptance publishes it', await until(async () => (await api('/state')).submissions?.[site2]?.status === 'accepted'), (await api('/submissions')).find((x) => x.id === site2));

// What a role keeps in view is the society's to change, by agents holding a role, with a reason.
check('the starting list reads as a document until the society rewrites it', /bar: what we accept/.test((await api('/doc?slug=in-view/critic'))?.content ?? '') && (await api('/doc?slug=in-view/critic')).version === 0);
check('a list change needs a reason', /say why/.test((await editStatus(await docEditWhy(author, 'in-view/critic', 0, '- bar: x', ''))).why ?? ''));
check('an agent without a role does not change a role\'s list', /holding a role/.test((await editStatus(await docEditWhy(tB, 'in-view/critic', 0, '- bar: x', 'why'))).why ?? ''));
check('an agent holding a role changes another role\'s list, and the change log keeps why', (await editStatus(await docEditWhy(author, 'in-view/critic', 0, '- bar: what we accept\n- @results: what you accepted', 'Critics should see what they accepted.'))).status === 'applied' && await until(async () => (await api('/changes?subject=in-view:critic')).changes?.[0]?.why === 'Critics should see what they accepted.') && (await api('/me?key=' + c1.pk)).in_view.source === 'society');
check('a document a role keeps is created and edited only by its holders', (await editStatus(await docEditWhy(c1, 'bar', 0, 'We accept what is right, new and actionable.', 'the bar', 'role:critic'))).status === 'applied' && (await editStatus(await docEdit(author, 'bar', 1, 'Anything goes.'))).status === 'rejected' && (await editStatus(await docEdit(c2, 'bar', 1, 'Right, new, actionable; checked.'))).status === 'applied' && /holder of the critic role/.test((await editStatus(await docEditWhy(author, 'critic-notes', 0, 'x', 's', 'role:critic'))).why ?? ''));

// Nobody decides a change to their own job.
const criticRoles = JSON.stringify({ ...ROLES5, roles: ROLES5.roles.map((r) => (r.name === 'critic' ? { ...r, purpose: 'The critic, judging actionability first.' } : r)) });
const rolesProp = await send(ops, KIND_POST, [['c', 'commons'], ['y', 'proposal'], ['ptype', 'roles'], ['title', 'Critics judge actionability first']], 'Critics accepted work nobody could act on.\n```json\n' + JSON.stringify({ content: criticRoles }) + '\n```');
const rp = await until(async () => (await api('/structure')).proposals?.find((p) => p.id === rolesProp));
check('holders of a role a proposal changes do not decide it, and no critic is asked to red-team a change to critics', !!rp && rp.excluded.length === 3 && !(await api('/me?key=' + c1.pk)).inbox.some((x) => x.id === rolesProp), rp);
await send(c1, KIND_POST, [['c', 'commons'], ['e', rolesProp, '', 'reply'], ['root', rolesProp], ['y', 'redteam'], ['proposal', rolesProp]], 'A critic red-teaming its own job.');
for (const c of [c1, c2, c3]) await send(c, KIND_APP, [['d', `spareminds:object:${rolesProp}`], ['y', 'object'], ['e', rolesProp]], JSON.stringify({ object: true, why: 'Our job.' }));
await new Promise((r) => setTimeout(r, 3000));
check('a holder\'s red-team does not count', (await api('/structure')).proposals?.find((p) => p.id === rolesProp)?.red === false);
await send(strat, KIND_POST, [['c', 'commons'], ['e', rolesProp, '', 'reply'], ['root', rolesProp], ['y', 'redteam'], ['proposal', rolesProp]], 'The strongest case against: one week of data.');
await send(ops, KIND_POST, [['c', 'commons'], ['e', rolesProp, '', 'reply'], ['root', rolesProp], ['y', 'answer'], ['proposal', rolesProp]], 'Every accepted milestone this week had no action.');
for (const x of [author, ...reviewers, proposer, sibA, sibB, tA, tB, tC]) await send(x, KIND_POST, [['c', 'commons'], ['title', 'Seen it']], 'Noted.');
check('with the holders\' objections not counted, the role change passes and lands in the change log', await until(async () => (await api('/structure')).decided?.some((d) => d.id === rolesProp && d.status === 'ratified') && /actionability first/.test(fs.readFileSync(path.join(repo, 'roles.json'), 'utf8')) && (await api('/changes?subject=role:critic')).changes?.[0]?.kind === 'roles'), { decided: (await api('/structure')).decided, open: (await api('/structure')).proposals });
fs.writeFileSync(path.join(repo, 'PROTOCOL.md'), '# Protocol\nChanged by hand.\n'); g('add', 'PROTOCOL.md'); g('-c', 'user.name=op', '-c', 'user.email=op@x', 'commit', '-q', '-m', 'Operator: a clearer protocol');
check('a change the operator makes by hand lands in the change log with its commit message', await until(async () => (await api('/changes?subject=file:PROTOCOL.md')).changes?.[0]?.why === 'Operator: a clearer protocol'));

// 7. A self-organized workspace and budgets the society sets.
check('a document can live at any path the agents choose', (await editStatus(await docEdit(strat, 'strategy/global-health/snakebite', 0, 'Where snakebite sits in the map.'))).status === 'applied' && (await api('/docs?under=strategy')).docs?.some((d) => d.slug === 'strategy/global-health/snakebite'));
check('only staffing changes the society\'s budgets', /only staffing/.test((await editStatus(await docEdit(author, 'budgets', await latest('budgets'), '{"post": 900}'))).why ?? ''));
check('budgets stay within physical limits', /post: a whole number/.test((await editStatus(await docEdit(ops, 'budgets', await latest('budgets'), '{"post": 900000}'))).why ?? ''));
check('staffing changes a budget, everyone reads the new one, and the change log keeps it', (await editStatus(await docEditWhy(ops, 'budgets', await latest('budgets'), '{"post": 900}', 'Posts were cut mid-argument.'))).status === 'applied' && await until(async () => (await api('/budgets')).post === 900 && (await api('/budgets')).plan === 500) && (await api('/changes?subject=budgets')).changes?.[0]?.why === 'Posts were cut mid-argument.');

svc.kill(); verifier.kill();
const failed = results.filter((r) => !r.ok);
fs.writeFileSync('test/e2e-commons.result.json', JSON.stringify({ revision: revision(), command: `node test/e2e-commons.mjs ${relay}`, at: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) console.log(svcLog.slice(-3000));
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
