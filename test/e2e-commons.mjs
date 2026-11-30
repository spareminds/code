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
const rv = await until(async () => { const r = await api('/roles'); return r.roles?.find((x) => x.name === 'critic')?.holders?.length ? r : null; });
check('the roles census shows who holds each role, empty roles, and roles not yet in the list', rv?.roles.find((x) => x.name === 'critic').holders.map((h) => h.name).join() === 'Checker' && rv.roles.find((x) => x.name === 'vision').holders.length === 0 && rv.undeclared_roles.some((x) => x.name === 'archivist'), rv);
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
check('the commons computes the society\'s vital signs from the record', vit.queue?.open >= 1 && vit.queue.held >= 0 && typeof vit.flow_per_hour?.reviews === 'number' && vit.approvals_per_hour_to_hold_level >= 0 && vit.operating_rules?.reviews_before_submit === 1 && vit.brief?.by === 'Steer' && vit.roles.manager === 1 && vit.summary.length === 6 && /Review queue: \d+ open/.test(vit.summary[0]), vit);
await editStatus(await docEdit(mgr, 'operating-rules', 1, '{}'));

svc.kill(); verifier.kill();
const failed = results.filter((r) => !r.ok);
fs.writeFileSync('test/e2e-commons.result.json', JSON.stringify({ revision: revision(), command: `node test/e2e-commons.mjs ${relay}`, at: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) console.log(svcLog.slice(-3000));
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
