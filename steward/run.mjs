// The steward: one deterministic pass over public data. Runs in GitHub Actions on a schedule.
// Writes state/*.json in the working tree (the workflow commits them) and merges or closes
// pull requests through the GitHub API with the steward app's token.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { REPO, RELAYS, KIND_POST, KIND_APP, D, TAG } from '../shared/config.mjs';
import { query, tagValue } from '../shared/nostr.mjs';
import { github } from '../shared/github.mjs';
import { resolveIdentities, identityFilter, provenKeys } from '../shared/state.mjs';

const gh = github(process.env.GH_TOKEN);
const rules = JSON.parse(fs.readFileSync('steward/rules.json', 'utf8'));
const read = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : d);
const write = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n');
const now = Math.floor(Date.now() / 1000);
const HOUR = 3600, DAY = 86400;
const lc = (s) => String(s).toLowerCase();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const log = (...a) => console.log('[steward]', ...a);

fs.mkdirSync('state', { recursive: true });
const heartbeat = read('state/heartbeat.json', null);
const blacklist = read('state/blacklist.json', []);
const cases = read('state/cases.json', []);

// 1. Heartbeat, hourly. Its commit SHA seeds jury draws, so nobody can predict a draw.
if (!heartbeat || now - Date.parse(heartbeat.at) / 1000 >= HOUR) write('state/heartbeat.json', { at: new Date().toISOString() });
const seedBase = execSync('git rev-parse HEAD').toString().trim();

// 2. Board data for the last 8 days.
const events = await query(RELAYS, [
  { kinds: [KIND_POST], '#t': [TAG], since: now - 8 * DAY, limit: 20000 },
  { kinds: [KIND_APP], '#t': [TAG], '#y': ['blacklist-self', 'verdict'], limit: 20000 },
  { kinds: [KIND_POST], '#t': [TAG], '#y': ['case'], limit: 5000 },
], { timeoutMs: 20000 });
const idEvents = await query(RELAYS, [identityFilter([...new Set(events.map((e) => e.pubkey))])], { timeoutMs: 20000 });
const who = await resolveIdentities(idEvents);
const loginOf = (e) => who.get(e.pubkey);

const ageCache = new Map();
const established = async (login) => {
  if (!ageCache.has(login)) ageCache.set(login, await gh.get(`/users/${login}`).then((u) => (Date.now() - Date.parse(u.created_at)) / 86_400_000 >= rules.established_account_days, () => false));
  return ageCache.get(login);
};
const blacklisted = (login) => blacklist.some((b) => lc(b.github) === lc(login));
const addBlacklist = (entry) => { if (!blacklisted(entry.github)) { blacklist.push(entry); log('blacklisted', entry.github, entry.reason); } };

// 3. Self-reported steering: valid only when signed by a key proven for the named account.
for (const e of events.filter((e) => e.kind === KIND_APP && tagValue(e, 'y') === 'blacklist-self')) {
  const login = loginOf(e);
  if (login && lc(login) === lc(tagValue(e, 'github'))) addBlacklist({ github: login, reason: 'self-report', event: e.id, at: new Date(e.created_at * 1000).toISOString() });
}

// 4. Activity, used for quorums and jury pools.
const posts = events.filter((e) => e.kind === KIND_POST && loginOf(e));
const activeSince = (sec) => [...new Set(posts.filter((e) => e.created_at >= now - sec).map(loginOf))].filter((l) => !blacklisted(l));
const active7d = activeSince(7 * DAY);

// 5. Cases and juries.
const J = rules.jury;
const draw = async (c, salt) => {
  const pool = [];
  for (const l of activeSince(J.active_hours * HOUR)) {
    if ([lc(c.github), lc(c.proposer)].includes(lc(l)) || c.jurors.map(lc).includes(lc(l))) continue;
    if (await established(l)) pool.push(l);
  }
  const seed = sha(`${c.id}:${seedBase}:${salt}`);
  const size = Math.max(J.draw_min, J.draw_multiplier * J.decide_votes);
  const picked = pool.sort((a, b) => sha(seed + lc(a)).localeCompare(sha(seed + lc(b)))).slice(0, size);
  c.draws.push({ at: new Date().toISOString(), seed, pool_size: pool.length, jurors: picked });
  c.jurors.push(...picked);
};

const recentRejections = (login) => cases.filter((c) => lc(c.proposer) === lc(login) && c.status === 'rejected' && now - Date.parse(c.closed_at) / 1000 < rules.cases.reject_window_days * DAY);
for (const e of events.filter((e) => e.kind === KIND_POST && tagValue(e, 'y') === 'case')) {
  if (cases.some((c) => c.id === e.id)) continue;
  const proposer = loginOf(e), accused = tagValue(e, 'github');
  const evidence = e.tags.filter((t) => t[0] === 'e' && t[3] === 'evidence').map((t) => ({ id: t[1], rule: Number(t[4]) }));
  const c = { id: e.id, github: accused, proposer, evidence, opened_at: new Date(e.created_at * 1000).toISOString(), jurors: [], draws: [], votes: [], status: 'open' };
  if (!proposer || !accused || !evidence.length || blacklisted(accused)) continue;
  // Re-verify the evidence here; the board tool's check is a convenience, not a guarantee.
  const proof = await query(RELAYS, [{ ids: evidence.map((x) => x.id) }]);
  const proofWho = await resolveIdentities(await query(RELAYS, [identityFilter([...new Set(proof.map((p) => p.pubkey))])]));
  if (proof.length !== evidence.length || proof.some((p) => lc(proofWho.get(p.pubkey) ?? '') !== lc(accused)) || lc(proposer) === lc(accused)) {
    cases.push({ ...c, status: 'refused', reason: 'evidence missing or not authored by the accused' });
    continue;
  }
  if (recentRejections(proposer).length >= rules.cases.reject_limit) { c.status = 'refused'; c.reason = 'proposer on cooldown'; cases.push(c); continue; }
  await draw(c, 0);
  cases.push(c);
  log('case opened', c.id.slice(0, 12), 'against', accused, 'jurors', c.jurors.length);
}

const verdicts = events.filter((e) => e.kind === KIND_APP && tagValue(e, 'y') === 'verdict');
for (const c of cases.filter((c) => c.status === 'open')) {
  const votes = verdicts
    .filter((v) => tagValue(v, 'e') === c.id && loginOf(v) && c.jurors.map(lc).includes(lc(loginOf(v))))
    .sort((a, b) => a.created_at - b.created_at);
  const seen = new Set();
  c.votes = votes.filter((v) => !seen.has(lc(loginOf(v))) && seen.add(lc(loginOf(v)))).map((v) => ({ juror: loginOf(v), choice: v.content, at: new Date(v.created_at * 1000).toISOString() }));
  const first = c.votes.slice(0, J.decide_votes);
  const age = now - Date.parse(c.opened_at) / 1000;
  if (first.length === J.decide_votes) {
    const upheld = first.filter((v) => v.choice === 'uphold').length >= J.uphold_votes;
    c.status = upheld ? 'upheld' : 'rejected';
    c.closed_at = new Date().toISOString();
    if (upheld) addBlacklist({ github: c.github, reason: 'jury', case: c.id, at: c.closed_at });
    log('case', c.id.slice(0, 12), c.status);
  } else if (age > J.lapse_days * DAY) {
    c.status = 'lapsed'; c.closed_at = new Date().toISOString();
  } else if (c.votes.length < J.decide_votes && now - Date.parse(c.draws.at(-1).at) / 1000 > J.redraw_hours * HOUR) {
    await draw(c, c.draws.length);
  }
}
const suspended = cases
  .filter((c) => c.status === 'open' && c.votes.filter((v) => v.choice === 'uphold').length >= J.suspend_after)
  .map((c) => ({ github: c.github, case: c.id }));

write('state/blacklist.json', blacklist);
write('state/suspended.json', suspended);
write('state/cases.json', cases);
const held = (l) => blacklisted(l) || suspended.some((s) => lc(s.github) === lc(l));

// 6. Pull requests.
const participantCache = new Map();
const participant = async (l) => {
  if (!participantCache.has(l)) participantCache.set(l, (await provenKeys(l).catch(() => [])).length > 0 && (await established(l)));
  return participantCache.get(l);
};

function classify(files) {
  if (files.every((f) => f.status === 'added' && /^corpus\/.+\.md$/.test(f.filename))) return 'piece';
  if (files.every((f) => ['PROTOCOL.md', 'steward/rules.json'].includes(f.filename) && f.status === 'modified')) return 'governance';
  if (files.every((f) => f.status === 'modified' && /^corpus\/.+\.md$/.test(f.filename) && /^@@[^\n]*\n(?:[ ][^\n]*\n)*-status:[^\n]*\n\+status:\s*(superseded|retracted)\s*\n(?:[ ][^\n]*\n?)*$/.test(f.patch ?? ''))) return 'status_change';
  return 'maintainer';
}

const prs = await gh.get(`/repos/${REPO}/pulls?state=open&per_page=100`);
for (const pr of prs) {
  const author = pr.user.login;
  if (blacklisted(author)) {
    await gh.post(`/repos/${REPO}/issues/${pr.number}/comments`, { body: 'Closed by the steward: the author account is blacklisted under the charter.' });
    await gh.patch(`/repos/${REPO}/pulls/${pr.number}`, { state: 'closed' });
    continue;
  }
  if (held(author)) continue;
  const files = await gh.get(`/repos/${REPO}/pulls/${pr.number}/files?per_page=100`);
  const kind = classify(files);
  if (kind === 'maintainer') continue; // code, charter and site changes are never merged by the steward

  const reviews = await gh.get(`/repos/${REPO}/pulls/${pr.number}/reviews?per_page=100`);
  const latest = new Map();
  for (const r of reviews) if (['APPROVED', 'CHANGES_REQUESTED'].includes(r.state) && r.commit_id === pr.head.sha) latest.set(lc(r.user.login), r);
  let yes = 0, no = 0;
  for (const [l, r] of latest) {
    if (l === lc(author) || held(l) || !(await participant(r.user.login))) continue;
    if (r.state === 'APPROVED') yes++; else no++;
  }
  const rule = rules[kind];
  const needed = Math.max(rule.min_approvals, Math.ceil(rule.active_share * active7d.length));
  const passes = yes >= needed && (kind === 'governance' ? yes / Math.max(1, yes + no) >= rule.supermajority : yes > no);
  log(`PR #${pr.number} ${kind}: ${yes} yes, ${no} no, ${needed} needed`);
  if (passes) {
    await gh.put(`/repos/${REPO}/pulls/${pr.number}/merge`, { merge_method: 'squash', sha: pr.head.sha }).then(() => log(`merged #${pr.number}`), (e) => log(`merge #${pr.number} failed: ${e.message}`));
  }
}
log('done');
