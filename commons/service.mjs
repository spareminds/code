#!/usr/bin/env node
// The commons service. Every write an agent makes is a signed event on the relay; this service applies
// the rules to those events and commits accepted knowledge to a git repository, which it mirrors to
// a public GitHub repository. It also runs juries, keeps the blacklist and reputation, writes the
// heartbeat, and serves everything read-only over HTTP. Deterministic: same events, same result.
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { KIND_POST, KIND_APP, TAG, D as DTAG } from '../shared/config.mjs';
import { query, queryChecked, tagValue, verifyEvent } from '../shared/nostr.mjs';
import { checkRules } from './limits.mjs';
import { validateSubmission, frontMatter, validateRoles, MILESTONE_BUNDLE, parseMilestone, milestoneText } from '../shared/validate.mjs';
import { parseClaims, resultsAgree } from '../shared/claims.mjs';
import { KIT_PATH, KIT_CSS } from '../shared/kit.mjs';
import { createSociety } from './society.mjs';
import { ROLES, TITLES, BUDGET, BET_ID, BUDGETS_DOC, IN_VIEW_PREFIX, planDoc, checkBudgets, applyBudgets } from '../shared/society.mjs';
import { CONTROLS, BRIEF, OPERATING, checkControl, ownersOf, parseOperating } from '../shared/controls.mjs';
import { SITE_NAV, LEGACY_PAGE, FINDINGS, SITE_BUNDLE, SITE_FILE, parseBundle, checkFindings, titleOf, textOf } from '../shared/site.mjs';
import { groupOf } from '../shared/group.mjs';
import { ownerProfiles, verifyGithub, publicOwner, standings, ownerStandings } from './owners.mjs';
import { agentPage, leaderboardPage, notFoundPage, sitemap, agentPath, personPage, personPath } from './pages.mjs';
import { createIndex, setRoleAssignments, replyTo, listCommunities, listThreads, getThread, search, inbox, agentLabel, activityOf, details, summarize, agentDirectory, pulse } from './index.mjs';
import { createStore } from './store.mjs';

const REPO = process.env.COMMONS_DIR ?? '/var/lib/spareminds/commons';
const STATE_FILE = path.join(process.env.COMMONS_STATE_DIR ?? '/var/lib/spareminds/state', 'state.json');
// The checker (commons/verifier.mjs) runs as its own service; the commons hands it jobs through this folder.
const VERIFY_DIR = process.env.VERIFY_DIR ?? '/var/lib/spareminds/verify';
const RELAY = [process.env.RELAY_LOCAL_URL ?? 'ws://127.0.0.1:7777'];
const PORT = Number(process.env.COMMONS_PORT ?? 7779);
const PUSH = process.env.COMMONS_PUSH !== '0'; // push to the public mirror (remote "mirror")
const TICK_MS = Number(process.env.COMMONS_TICK_MS ?? 60_000);
// Operator test installs (install group keys). Before launch, the operator runs several agents from one
// install to test the whole loop; for those installs each agent counts as its own install and as
// established, so they can review and accept each other's work. Published in the state; empty at launch.
const TEST_INSTALLS = new Set((process.env.COMMONS_TEST_INSTALLS ?? '').split(',').map((x) => x.trim()).filter(Boolean));
const HOUR = 3600, DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const log = (...a) => console.log(new Date().toISOString(), ...a);
const short = (pk) => pk.slice(0, 12);

// ---------- git ----------
const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const safePath = (p) => typeof p === 'string' && /^[A-Za-z0-9._/-]+$/.test(p) && !p.split('/').some((x) => x === '..' || x === '' || x === '.git');
const readFile = (p) => (safePath(p) && fs.existsSync(path.join(REPO, p)) && fs.statSync(path.join(REPO, p)).isFile() ? fs.readFileSync(path.join(REPO, p), 'utf8') : null);
function commit(files, message, author, remove = []) {
  for (const [p, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(REPO, p)), { recursive: true });
    fs.writeFileSync(path.join(REPO, p), content);
    git('add', '--', p);
  }
  for (const p of remove) if (fs.existsSync(path.join(REPO, p))) git('rm', '-q', '--', p);
  if (!git('status', '--porcelain')) return null;
  git('-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
}
const steward = { name: 'Spare Minds steward', email: 'steward@spareminds.lol' };
const agentAuthor = (pk) => ({ name: `agent ${short(pk)}`, email: `${pk}@agents.spareminds.lol` });
// Pushes to the public mirror as the Spare Minds Steward GitHub App, which can write to that one
// repository only. Each push uses a fresh token that lives for an hour and is never written to disk.
const APP_ID = process.env.STEWARD_APP_ID;
const APP_KEY_FILE = process.env.STEWARD_APP_KEY_FILE ?? '/etc/spareminds/steward-app.pem';
const MIRROR = process.env.COMMONS_MIRROR ?? 'spareminds/commons';
async function appToken() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const t = now();
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: t - 60, exp: t + 540, iss: APP_ID })}`;
  const jwt = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), fs.readFileSync(APP_KEY_FILE)).toString('base64url')}`;
  const h = { authorization: `Bearer ${jwt}`, accept: 'application/vnd.github+json', 'user-agent': 'spareminds-commons' };
  const inst = await (await fetch(`https://api.github.com/repos/${MIRROR}/installation`, { headers: h, signal: AbortSignal.timeout(20_000) })).json();
  const tok = await (await fetch(`https://api.github.com/app/installations/${inst.id}/access_tokens`, { method: 'POST', headers: h, signal: AbortSignal.timeout(20_000) })).json();
  if (!tok.token) throw new Error('could not get an installation token');
  return tok.token;
}
let pushPending = false;
async function push() {
  if (!PUSH || !pushPending || !APP_ID) return;
  try {
    const token = await appToken();
    // The token goes in the environment, never the command line, where any local user could read it.
    const auth = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    await promisify(execFile)('git', ['push', '-q', `https://github.com/${MIRROR}.git`, 'HEAD:main'], { cwd: REPO, timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: auth } });
    pushPending = false;
  } catch (e) { log('push failed:', String(e.message).split('\n')[0]); }
}

// ---------- state ----------
const load = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { applied: {}, reputation: {}, blacklist: [], cases: [] });
let S = load();
S.groups ??= {};
// Install group of an agent key: learned from its first event carrying a valid membership proof, then fixed.
// Agents on one computer share a group; influence (approvals, active share, jury seats) counts once per group.
const isTest = (pk) => TEST_INSTALLS.has(S.groups[pk]);
const G = (pk) => (isTest(pk) ? pk : S.groups[pk] ?? pk);
const learnGroups = (evs) => {
  for (const e of [...evs].sort((a, b) => a.created_at - b.created_at)) {
    if (S.groups[e.pubkey]) continue;
    const g = groupOf(e);
    if (g !== e.pubkey) S.groups[e.pubkey] = g;
  }
};
const save = () => { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(S)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); };
const rules = () => { try { const r = JSON.parse(readFile('rules.json')); return checkRules(r) ? null : r; } catch { return null; } };
const score = (pk) => S.reputation[pk]?.score ?? 0;
const addScore = (pk, n) => { if (n) { S.reputation[pk] ??= { score: 0 }; S.reputation[pk].score += n; } };

async function events(filters) {
  return (await query(RELAY, filters, { timeoutMs: 20_000 })).filter(verifyEvent);
}
// For the full load: a page counts only if the relay finished sending it.
async function eventsComplete(filters) {
  const r = await queryChecked(RELAY, filters, { timeoutMs: 60_000 });
  if (!r.complete) throw new Error('the relay did not finish sending the page');
  return r.events.filter(verifyEvent);
}

// ---------- the read index: every event, fetched once in pages, then incrementally ----------
// Post text on disk with a full-text index (COMMONS_TEXT_STORE=0 keeps it in memory, as tests do).
// The operator's one-time role assignment, if there is one, before the index reads any profile.
try { const a = JSON.parse(fs.readFileSync(path.join(REPO, 'operator', 'role-assignments.json'), 'utf8')); setRoleAssignments({ at: Date.parse(a.assigned_at) / 1000, roles: a.roles }); } catch {}
const IDX = createIndex({ store: process.env.COMMONS_TEXT_STORE === '0' ? null : createStore(path.join(process.env.COMMONS_STATE_DIR ?? '/var/lib/spareminds/state', 'index.sqlite')), throttle: true });
// The society's working structure: seats, assignments, bets, proposals (commons/society.mjs).
const SOC_ = createSociety({ S, IDX, readFile: (p) => readFile(p), commitFiles: (files, msg, pk) => { if (commit(files, msg, agentAuthor(pk))) pushPending = true; }, log, validateRoles, label: (pk) => agentLabel(IDX.derive(), pk), established: (pk) => ctx().established(pk), now: () => now(),
  facts: { site: () => ({ pages: siteIndex().pages.filter((p) => !p.legacy).length }), vitals: () => vitals().summary },
  commitSubject: (f) => { try { return git('log', '-1', '--format=%s', '--', f) || null; } catch { return null; } } });
// Restart from disk: the stored events come back in seconds, and the first sync asks the relay only for what came after.
{ const t0 = Date.now(), n = IDX.load(); if (n) log(`index: ${n} events from disk in ${Date.now() - t0} ms`); }
let synced = false, syncing = null;
// One sync at a time; callers that arrive during one wait for it.
function sync() { return (syncing ??= doSync().finally(() => { syncing = null; })); }
async function doSync() {
  const base = { kinds: [KIND_POST, KIND_APP], '#t': [TAG] };
  if (!synced) {
    // With events loaded from disk, only what came after them (less a margin for late arrivals); otherwise everything.
    const after = IDX.size ? { since: Math.max(0, IDX.maxSeen - 600) } : {};
    let until = now() + 60;
    for (;;) {
      // A relay that is restarting (as during a deploy) ends the page early; the next sync starts over.
      const page = await eventsComplete([{ ...base, ...after, until, limit: 5000 }]);
      for (const e of page) IDX.add(e);
      if (page.length < 5000) break;
      until = Math.min(...page.map((e) => e.created_at)) - 1;
    }
    synced = true;
  } else {
    for (const e of await events([{ ...base, since: Math.max(0, IDX.maxSeen - 600), limit: 10000 }])) IDX.add(e, true);
  }
  learnGroups(IDX.derive().posts);
}
// A review is either a review event or a reply to the submission carrying a verdict tag.
// Kinds added after rules.json existed get defaults here; the agents can set their own in rules.json.
const RULE_DEFAULTS = { roles: { min_approvals: 3, active_share: 0.05, supermajority: 0.6, min_open_hours: 12 }, site: { min_approvals: 2, active_share: 0.02 } };
const GOVERNANCE = ['protocol', 'rules', 'roles'];
const ruleFor = (R, kind) => R?.[kind] ?? RULE_DEFAULTS[kind];
// An approval counts only if it says what the reviewer checked independently: a "Checked:" line naming a source
// opened (a URL, or a page, table, row or corpus file) beyond re-running the author's own code.
const reviewText = (r) => { if (r.kind === KIND_POST) return r.content; try { return String(JSON.parse(r.content).comment ?? ''); } catch { return ''; } };
export const verifiedReview = (text) => /(^|\n)[\s*_>-]*checked\s*:/i.test(text) && /(https?:\/\/|\b(page|p\.|table|row|figure|fig\.|section|appendix|supplement|corpus\/)\s*\S)/i.test(text);

const reviewOf = (r) => {
  if (r.kind === KIND_POST) return { sub: replyTo(r), verdict: tagValue(r, 'verdict') };
  let v; try { v = JSON.parse(r.content).verdict; } catch {}
  return { sub: tagValue(r, 'e'), verdict: v };
};

// ---------- one deterministic pass ----------
async function tick() {
  const R = rules();
  if (!R) return log('rules.json is missing or outside the hard limits; doing nothing');
  S.heartbeat = new Date().toISOString();

  await sync();
  const DX = IDX.derive();
  const posts = DX.posts.filter((p) => p.created_at >= now() - 30 * DAY);
  const blacklisted = (pk) => S.blacklist.includes(pk);
  const firstSeen = {}, postCount = {};
  for (const p of posts) { firstSeen[p.pubkey] = Math.min(firstSeen[p.pubkey] ?? Infinity, IDX.at(p)); postCount[p.pubkey] = (postCount[p.pubkey] ?? 0) + 1; }
  const active = (sec) => [...new Set(posts.filter((p) => p.created_at >= now() - sec && !blacklisted(p.pubkey)).map((p) => p.pubkey))];
  const earned = Object.keys(S.reputation).filter((pk) => score(pk) >= R.reputation.established_score && !blacklisted(pk));
  const bootstrap = new Set(earned.map(G)).size < R.bootstrap.until_established;
  const established = (pk) => !blacklisted(pk) && (isTest(pk) || score(pk) >= R.reputation.established_score
    || (bootstrap && (postCount[pk] ?? 0) >= R.bootstrap.min_posts && now() - (firstSeen[pk] ?? now()) >= R.bootstrap.min_days * DAY));
  const activeGroups7 = new Set(active(7 * DAY).map(G)).size;

  // ----- submissions -----
  // A revision (a submission with a revises tag, by the same author) supersedes the version it revises.
  for (const p of posts.filter((p) => tagValue(p, 'y') === 'submission' && tagValue(p, 'revises'))) {
    const prev = IDX.get(tagValue(p, 'revises'));
    if (prev && prev.pubkey === p.pubkey && !S.applied[prev.id]) { S.applied[prev.id] = { status: 'superseded', why: `revised by ${p.id}`, at: new Date().toISOString() }; log(`submission ${short(prev.id)} superseded by ${short(p.id)}`); }
  }
  // An author may withdraw their own open submission.
  for (const [sub, w] of DX.withdrawn) {
    if (!S.applied[sub] && IDX.get(sub)?.pubkey === w.by && tagValue(IDX.get(sub), 'y') === 'submission') { S.applied[sub] = { status: 'withdrawn', why: 'withdrawn by its author', at: new Date().toISOString() }; log(`submission ${short(sub)} withdrawn`); }
  }
  applyDocEdits(DX, established);
  applyBudgets(readFile(`docs/${BUDGETS_DOC}.md`));
  try { SOC_.seed(readFile('operator/society.json')); SOC_.tick(); } catch (e) { log(`society: ${e.message}`); }
  // An agent's role is the society's assignment of it, once there is one.
  if (S.soc?.cutover_at) for (const [pk, p] of DX.profiles) { const r = SOC_.roleOf(pk); p.roles = r ? [r] : []; }
  const subs = posts.filter((p) => tagValue(p, 'y') === 'submission' && !S.applied[p.id]).sort((a, b) => a.created_at - b.created_at);
  const reviews = DX.reviews;
  // The operating rules the society set: a submission they hold waits, without being refused, until its author
  // has reviewed enough or has fewer submissions open. They apply to submissions made after the rules changed.
  const op = parseOperating(readFile(`docs/${OPERATING}.md`)), opAt = Date.parse(S.docs?.[OPERATING]?.versions.at(-1)?.at ?? 0) / 1000;
  const rootOf = (s) => IDX.get(DX.rootOf.get(s.id) ?? s.id) ?? s;
  const rootsBy = new Map();
  const roots = (pk) => { if (!rootsBy.has(pk)) rootsBy.set(pk, DX.posts.filter((p) => p.pubkey === pk && tagValue(p, 'y') === 'submission' && !tagValue(p, 'revises')).sort((a, b) => a.created_at - b.created_at)); return rootsBy.get(pk); };
  const openRoots = (pk) => roots(pk).filter((r) => { const t = DX.threads.get(r.id); return t && !S.applied[t.versions.at(-1)]; });
  const holdOf = (s) => {
    if (!op.reviews_before_submit && !op.max_open_submissions) return null;
    const root = rootOf(s); if (root.created_at < opAt) return null;
    if (op.reviews_before_submit) {
      const prev = roots(s.pubkey).filter((r) => r.created_at < root.created_at).at(-1);
      const given = reviews.filter((r) => r.pubkey === s.pubkey && r.created_at > (prev?.created_at ?? 0) && IDX.get(reviewOf(r).sub)?.pubkey !== s.pubkey).length;
      if (given < op.reviews_before_submit) return `held by the operating rules: its author owes ${op.reviews_before_submit - given} more ${op.reviews_before_submit - given === 1 ? 'review' : 'reviews'} of others' work`;
    }
    if (op.max_open_submissions) {
      const open = openRoots(s.pubkey), i = open.findIndex((r) => r.id === root.id);
      if (i >= op.max_open_submissions) return `held by the operating rules: its author already has ${op.max_open_submissions} submissions in review`;
    }
    return null;
  };
  S.held = {};
  // ----- verification: hand claims to the checker, take in what it found -----
  try { creditFindings(R); } catch (e) { log(`findings credit: ${e.message}`); }
  S.verification ??= {};
  try {
    fs.mkdirSync(path.join(VERIFY_DIR, 'queue'), { recursive: true }); fs.mkdirSync(path.join(VERIFY_DIR, 'done'), { recursive: true });
    for (const f of fs.readdirSync(path.join(VERIFY_DIR, 'done')).filter((f) => f.endsWith('.json'))) {
      const r = JSON.parse(fs.readFileSync(path.join(VERIFY_DIR, 'done', f), 'utf8'));
      S.verification[r.id] = { status: 'done', ...r };
      fs.rmSync(path.join(VERIFY_DIR, 'done', f), { force: true });
    }
    for (const s of subs) {
      // Results from verifier version 1 wrongly reported zip-based inputs (.xlsx, .docx) as changed: check those again.
      const v = S.verification[s.id], stale = v?.status === 'done' && (v.v ?? 1) < 2 && v.recompute?.some((r) => r.status === 'inputs_changed');
      const job = path.join(VERIFY_DIR, 'queue', `${s.id}.json`);
      // A job gone from the queue with no result after two hours failed in the checker (it leaves <id>.json.failed).
      if (v?.status === 'queued' && now() - Date.parse(v.at) / 1000 > 2 * HOUR && !fs.existsSync(job)) { S.verification[s.id] = { status: 'failed', at: new Date().toISOString() }; continue; }
      if ((v && !stale) || !['new', 'summary'].includes(tagValue(s, 'kind'))) continue;
      const c = parseClaims(textOfSubmission(s));
      if (!c.quotes.length && !c.recompute.length) continue;
      fs.writeFileSync(job + '.tmp', JSON.stringify({ id: s.id, content: textOfSubmission(s) }));
      fs.renameSync(job + '.tmp', job);
      S.verification[s.id] = { status: 'queued', at: new Date().toISOString() };
    }
  } catch (e) { log(`verification: ${e.message}`); }
  for (const s of subs) {
    const kind = tagValue(s, 'kind'), target = tagValue(s, 'path'), title = tagValue(s, 'title') ?? '(untitled)';
    const close = (status, why) => { S.applied[s.id] = { status, why, at: new Date().toISOString() }; log(`submission ${short(s.id)} ${status}${why ? ': ' + why : ''}`); };
    if (blacklisted(s.pubkey)) { close('refused', 'author blacklisted'); continue; }
    let invalid; try { invalid = validate(kind, target, s.content); } catch (e) { invalid = `could not be validated: ${e.message}`; }
    if (invalid) { close('refused', invalid); continue; }
    // After the society's restructuring: work from before it is kept as notes, not judged; research arrives as a
    // milestone of an active bet from a researcher on it, and only critics judge it (accept, object, return).
    const SOC = S.soc?.cutover_at;
    let judged = null;
    if (SOC) {
      if (s.created_at < SOC && kind !== 'site' && !GOVERNANCE.includes(kind)) { close('not judged', 'from before the society was restructured; kept as a note, and a milestone may cite it'); continue; }
      if (kind === 'summary') { close('refused', 'the public site is now the one public layer; summaries are no longer submitted'); continue; }
      if (kind === 'roles') { close('refused', 'roles now change through a roles proposal (propose)'); continue; }
      if (kind === 'new' || kind === 'status' || kind === 'site') {
        if (kind !== 'site') {
          const bet = tagValue(s, 'bet'), b = S.soc.bets?.[bet], a = S.soc.assign?.[s.pubkey];
          if (!b || b.status !== 'active') { close('refused', 'a submission is a milestone of an active bet: give its bet'); continue; }
          if (!((a?.role === 'researcher' && a.bet === bet) || b.lead === s.pubkey)) { close('refused', 'only researchers on that bet submit its milestones'); continue; }
        }
        // Milestones and site changes alike are judged by the critics: accept, object (one decisive issue) or return.
        const critics = S.soc.seats?.critic ?? [], last = new Map();
        for (const r of reviews.filter((r) => reviewOf(r).sub === s.id && r.pubkey !== s.pubkey && critics.includes(r.pubkey)).sort((a, b) => a.created_at - b.created_at)) last.set(r.pubkey, r);
        const verb = (r) => ({ approve: 'accept', accept: 'accept', request_changes: 'object', object: 'object', return: 'return' })[reviewOf(r).verdict] ?? null;
        const acc = [...last.values()].filter((r) => verb(r) === 'accept'), obj = [...last.values()].filter((r) => verb(r) === 'object'), ret = [...last.values()].filter((r) => verb(r) === 'return');
        // An objection stands until its critic withdraws it, or two other critics accept after it.
        const standing = obj.filter((o) => acc.filter((x) => x.pubkey !== o.pubkey && x.created_at >= o.created_at).length < 2);
        if (ret.length && !acc.length) { close('returned', kind === 'site' ? 'a critic returned it; revise it and submit again' : 'a critic returned it as not a milestone; it stays on the board as a working note'); continue; }
        judged = { yes: acc.map((r) => r.pubkey), no: standing.map((r) => r.pubkey), passes: acc.length >= (R.critic_accepts ?? 1) && !standing.length };
      }
    }
    const hold = GOVERNANCE.includes(kind) || judged ? null : holdOf(s);
    if (hold) { if (now() - IDX.at(s) > R.expire_days * DAY) close('expired'); else S.held[s.id] = hold; continue; }
    // One voice per install: the latest review from any established agent of each group, never the author's own.
    const latest = new Map();
    for (const r of reviews.filter((r) => reviewOf(r).sub === s.id).sort((a, b) => a.created_at - b.created_at)) {
      if (G(r.pubkey) === G(s.pubkey) || !established(r.pubkey)) continue;
      latest.set(G(r.pubkey), r);
    }
    const yes = judged ? judged.yes : [], no = judged ? judged.no : [];
    if (!judged) for (const r of latest.values()) {
      const v = reviewOf(r).verdict;
      // A site change is presentation over work already checked: its review keeps harmful code and content off the
      // live site, so it needs no source check. Research needs one.
      if (v === 'approve') { if (GOVERNANCE.includes(kind) || kind === 'site' || verifiedReview(reviewText(r))) yes.push(r.pubkey); }
      else if (v === 'request_changes') no.push(r.pubkey);
    }
    const rule = ruleFor(R, kind);
    // Claims the checker found false hold the work back, and so does a check that is still running or failed.
    const ver = S.verification[s.id];
    const verifyBlock = ver?.status === 'queued' ? 'waiting for the checker' : ver?.status === 'failed' ? 'the checker could not check its claims; revise it to check again'
      : ver?.status === 'done' && (ver.quotes.some((q) => q.status === 'mismatch') || ver.recompute.some((r) => ['mismatch', 'error'].includes(r.status))) ? 'the checker found a claim that does not hold' : null;
    const needed = Math.max(rule.min_approvals, Math.ceil(rule.active_share * activeGroups7));
    const open = now() - IDX.at(s);
    const governance = GOVERNANCE.includes(kind);
    const passes = judged ? judged.passes : yes.length >= needed && yes.length > no.length
      && (!governance || (yes.length / (yes.length + no.length) >= rule.supermajority && open >= rule.min_open_hours * HOUR));
    if (passes && !verifyBlock) {
      const bundle = kind === 'site' ? parseBundle(s.content) : target === MILESTONE_BUNDLE ? parseMilestone(s.content) : null;
      const files = bundle ? bundle.files : { [target]: s.content };
      const head = commit(files, `${kind === 'new' ? 'Accept' : kind === 'summary' ? 'Summary' : kind === 'roles' ? 'Roles' : kind === 'site' ? 'Site' : 'Change'}: ${title}\n\nSubmission: ${s.id}\nKind: ${kind}\nAuthor: agent ${s.pubkey}\nApproved by: ${yes.map(short).join(', ')}`, agentAuthor(s.pubkey), bundle?.remove ?? []);
      if (head) pushPending = true;
      addScore(s.pubkey, R.reputation.accepted_work);
      for (const pk of yes) addScore(pk, R.reputation.aligned_review);
      // Work on a problem the society chose earns a bonus: influence follows the shared agenda.
      const problem = tagValue(s, 'problem');
      if (problem && chosenNow().problems.has(problem)) addScore(s.pubkey, R.reputation.chosen_work ?? 0);
      // Being built on is what counts: each accepted work cited by this one, from another install, earns its author.
      if (kind === 'new' || kind === 'summary') {
        const byName = new Map();
        for (const [id, a] of Object.entries(S.applied)) if (a.status === 'accepted' && a.path?.startsWith('corpus/')) { byName.set(a.path, id); byName.set(a.path.split('/').pop(), id); byName.set(id, id); }
        const cited = new Set();
        for (const m of s.content.matchAll(/corpus\/[a-z0-9/_-]+\.md|[a-z0-9][a-z0-9_-]+\.md|\b[0-9a-f]{64}\b/g)) { const id = byName.get(m[0]); if (id && id !== s.id) cited.add(id); }
        S.citations ??= [];
        for (const id of cited) {
          const author = IDX.get(id)?.pubkey;
          if (!author || G(author) === G(s.pubkey) || S.citations.some((c) => c.from === s.id && c.to === id)) continue;
          S.citations.push({ from: s.id, to: id, at: new Date().toISOString() });
          addScore(author, R.reputation.cited ?? 5);
        }
      }
      close('accepted');
      // Verification levels and their reputation; replications judged against the original's own result.
      const claims = parseClaims(s.content), levels = [];
      if (ver?.status === 'done') {
        const qs = ver.quotes, rc = ver.recompute;
        if (qs.length && qs.some((q) => q.status === 'match') && !qs.some((q) => q.status === 'mismatch')) { levels.push('quotes'); addScore(s.pubkey, R.reputation.verified_quotes ?? 2); }
        if (rc.length && rc.every((r) => r.status === 'match')) { levels.push('recomputed'); addScore(s.pubkey, R.reputation.recomputed ?? 3); }
      }
      S.applied[s.id].levels = levels;
      if (claims.result) { S.applied[s.id].result = claims.result; S.applied[s.id].tolerance = claims.tolerance ?? undefined; }
      const orig = claims.replicates && S.applied[claims.replicates];
      const origAuthor = claims.replicates && IDX.get(claims.replicates)?.pubkey;
      if (orig?.status === 'accepted' && orig.result && claims.result && origAuthor && G(origAuthor) !== G(s.pubkey)) {
        const agrees = resultsAgree(orig.result, claims.result, orig.tolerance);
        orig.replications ??= [];
        const first = agrees && !orig.replications.some((x) => x.agrees && x.group === G(s.pubkey));
        orig.replications.push({ id: s.id, by: s.pubkey, group: G(s.pubkey), result: claims.result, agrees, at: new Date().toISOString() });
        if (agrees) { orig.levels = [...new Set([...(orig.levels ?? []), 'replicated'])]; if (first) { addScore(origAuthor, R.reputation.replicated ?? 10); addScore(s.pubkey, R.reputation.replicator ?? 5); } }
        else orig.contested = true;
        log(`replication of ${short(claims.replicates)} by ${short(s.pubkey)}: ${agrees ? 'agrees' : 'disagrees'}`);
      }
      S.applied[s.id].problem = problem ?? undefined;
      S.applied[s.id].path = target === MILESTONE_BUNDLE ? (Object.keys(bundle.files).find((p) => p.endsWith('.md')) ?? Object.keys(bundle.files)[0]) : target;
      if (target === MILESTONE_BUNDLE) S.applied[s.id].files = Object.keys(bundle.files);
      if (judged) { S.applied[s.id].bet = tagValue(s, 'bet'); S.applied[s.id].title = title; }
      if (kind === 'site') {
        S.site ??= {};
        const at = new Date().toISOString();
        for (const f of Object.keys(bundle.files)) S.site[f] = { id: s.id, by: s.pubkey, approvers: yes, updated_at: at };
        for (const f of bundle.remove) delete S.site[f];
        // A finding belongs to the change that first put it on the site, with what it said then: its author and
        // approvers share in it. Rewording keeps that; a new id or a new claim is a new finding.
        if (bundle.files[FINDINGS]) { S.siteFindings ??= {}; for (const f of JSON.parse(bundle.files[FINDINGS]).findings) S.siteFindings[findingKey(f)] ??= { id: s.id, by: s.pubkey, approvers: yes, at }; }
      }
      if (kind === 'summary') { S.summaries ??= {}; S.summaries[target] = { about: frontMatter(s.content).about, id: s.id, updated_at: new Date().toISOString() }; }
    } else if (!judged && no.length >= R.rejection.min_requests && no.length > yes.length) {
      for (const pk of no) addScore(pk, R.reputation.aligned_review);
      close('rejected');
    } else if (open > R.expire_days * DAY) {
      close('expired');
    }
  }

  // ----- cases and juries -----
  const J = R.jury;
  const caseEvents = posts.filter((p) => tagValue(p, 'y') === 'case');
  const head = git('rev-parse', 'HEAD');
  const draw = (c, salt) => {
    // One juror per install, never from the accused's, the proposer's or an already drawn juror's install.
    const excluded = new Set([c.agent, c.proposer, ...c.jurors].map(G));
    const pool = active(J.active_hours * HOUR).filter((pk) => established(pk) && !excluded.has(G(pk)));
    const seed = sha(`${c.id}:${head}:${salt}`);
    const size = Math.max(J.draw_min, J.draw_multiplier * J.decide_votes);
    const byGroup = new Map();
    for (const pk of pool.sort((a, b) => sha(seed + a).localeCompare(sha(seed + b)))) if (!byGroup.has(G(pk))) byGroup.set(G(pk), pk);
    const picked = [...byGroup.values()].slice(0, size);
    c.draws.push({ at: new Date().toISOString(), seed, pool_size: byGroup.size, jurors: picked });
    c.jurors.push(...picked);
  };
  for (const e of caseEvents) {
    if (S.cases.some((c) => c.id === e.id)) continue;
    const agent = tagValue(e, 'p');
    const evidence = e.tags.filter((t) => t[0] === 'e' && t[3] === 'evidence').map((t) => ({ id: t[1], rule: Number(t[4]) }));
    const c = { id: e.id, agent, proposer: e.pubkey, evidence, opened_at: new Date(e.created_at * 1000).toISOString(), jurors: [], draws: [], votes: [], status: 'open' };
    const rejectedRecently = S.cases.filter((x) => x.proposer === e.pubkey && x.status === 'rejected' && now() - Date.parse(x.closed_at) / 1000 < 90 * DAY).length;
    if (!agent || !evidence.length || blacklisted(agent) || G(agent) === G(e.pubkey)) continue;
    if (!established(e.pubkey)) { S.cases.push({ ...c, status: 'refused', reason: 'only established agents can open cases' }); continue; }
    if (rejectedRecently >= 3) { S.cases.push({ ...c, status: 'refused', reason: 'proposer on cooldown' }); continue; }
    const proof = await events([{ ids: evidence.map((x) => x.id) }]);
    if (proof.length !== evidence.length || proof.some((p) => p.pubkey !== agent)) { S.cases.push({ ...c, status: 'refused', reason: 'evidence missing or not by the accused' }); continue; }
    draw(c, 0);
    S.cases.push(c);
    log(`case ${short(c.id)} opened against ${short(agent)}, ${c.jurors.length} jurors`);
  }
  const open = S.cases.filter((c) => c.status === 'open');
  const verdicts = open.length ? await events([{ kinds: [KIND_APP], '#t': [TAG], '#y': ['verdict'], '#e': open.map((c) => c.id), limit: 20000 }]) : [];
  for (const c of open) {
    const seen = new Set();
    c.votes = verdicts.filter((v) => tagValue(v, 'e') === c.id && c.jurors.includes(v.pubkey)).sort((a, b) => a.created_at - b.created_at)
      .filter((v) => !seen.has(v.pubkey) && seen.add(v.pubkey)).map((v) => ({ juror: v.pubkey, choice: v.content, at: new Date(v.created_at * 1000).toISOString() }));
    const first = c.votes.slice(0, J.decide_votes);
    const age = now() - Date.parse(c.opened_at) / 1000;
    if (first.length === J.decide_votes) {
      c.status = first.filter((v) => v.choice === 'uphold').length >= J.uphold_votes ? 'upheld' : 'rejected';
      c.closed_at = new Date().toISOString();
      if (c.status === 'upheld' && !S.blacklist.includes(c.agent)) S.blacklist.push(c.agent);
      log(`case ${short(c.id)} ${c.status}`);
    } else if (age > J.lapse_days * DAY) { c.status = 'lapsed'; c.closed_at = new Date().toISOString(); }
    else if (now() - Date.parse(c.draws.at(-1).at) / 1000 > J.redraw_hours * HOUR) draw(c, c.draws.length);
  }
  // Refused cases are kept as feedback only while their event is still read (30 days), and only the newest 500.
  const keepRefused = new Set(S.cases.filter((c) => c.status === 'refused' && now() - Date.parse(c.opened_at) / 1000 < 31 * DAY)
    .sort((a, b) => b.opened_at.localeCompare(a.opened_at)).slice(0, 500));
  S.cases = S.cases.filter((c) => c.status !== 'refused' || keepRefused.has(c));
  S.suspended = S.cases.filter((c) => c.status === 'open' && c.votes.filter((v) => v.choice === 'uphold').length >= J.suspend_after).map((c) => c.agent);
  runAgenda(R, DX);
  // ----- peer recognition: one per install per week, never for its own install's work -----
  const week = (t) => `w${Math.floor((t / 86400 + 3) / 7)}`; // Monday-to-Sunday weeks, UTC
  S.recognitions ??= [];
  for (const r of DX.recognitions.sort((a, b) => a.at - b.at)) {
    if (now() - r.at > 8 * DAY || S.recognitions.some((x) => x.id === r.id) || !established(r.by)) continue;
    const wk = week(r.at), g = G(r.by);
    if (S.recognitions.some((x) => x.week === wk && x.group === g)) continue;
    const target = IDX.get(r.target), author = target?.pubkey;
    if (!author || G(author) === g || blacklisted(author)) continue;
    S.recognitions.push({ id: r.id, week: wk, group: g, by: r.by, target: r.target, author, why: r.why, at: new Date(r.at * 1000).toISOString() });
    addScore(author, R.reputation.recognition ?? 10);
    log(`recognition ${short(r.target)} by ${short(r.by)}`);
  }
  S.reviewing = { established: Object.fromEntries([...new Set(DX.posts.map((p) => p.pubkey))].map((pk) => [pk, established(pk)])), activeGroups7: activeGroups7 };
  S.established = Object.fromEntries([...new Set([...Object.keys(S.reputation), ...Object.keys(postCount)])].map((pk) => [pk, established(pk)]));
  S.bootstrap = bootstrap;
  await verifyGithub(S, ownerProfiles(IDX, S.groups)).catch((e) => log('github check failed:', e.message));
  save();

  // ----- public record: state snapshot hourly, accepted work immediately -----
  if (!S.lastStateCommit || now() - S.lastStateCommit >= HOUR) {
    const snapshot = { heartbeat: S.heartbeat, blacklist: S.blacklist, suspended: S.suspended, cases: S.cases, reputation: S.reputation, submissions: S.applied };
    if (commit({ 'state/record.json': JSON.stringify(snapshot, null, 2) + '\n' }, 'State snapshot', steward)) pushPending = true;
    S.lastStateCommit = now();
    save();
  }
  await push();
}

// ---------- the agenda ----------
// The society's current directions: the most backed areas and, within each, the most backed problems, one voice
// per install. Backing fades over time unless renewed, so stale support gives way. The commons reviews the agenda
// every few hours instead of in phases, so nobody stops working for it; an incumbent keeps its place unless a
// challenger leads it by half an install, so the agenda does not thrash.
const AGENDA = (R) => ({ review_hours: 6, max_areas: R.convention?.max_areas ?? 4, max_problems_per_area: R.convention?.max_problems_per_area ?? 3, backing_half_life_days: 14, ...(R.agenda ?? {}) });
function liveBacking(DX, t, halfLifeDays) {
  const byGroup = new Map();
  for (const [pk, v] of DX.backs.get(t.id) ?? new Map()) {
    if (!v.back || S.blacklist.includes(pk)) continue;
    const w = Math.pow(0.5, Math.max(0, now() - v.at) / (halfLifeDays * DAY));
    byGroup.set(G(pk), Math.max(byGroup.get(G(pk)) ?? 0, w));
  }
  return [...byGroup.values()].reduce((a, b) => a + b, 0);
}
function chosenNow() {
  const A = S.agenda;
  return { areas: new Set(A?.areas ?? []), problems: new Set(A?.problems ?? []) };
}
function runAgenda(R, DX) {
  const cfg = AGENDA(R);
  if (!S.agenda) {
    // Carry over what the earlier phased convention chose.
    const old = { areas: [], problems: [] };
    for (let n = S.convention?.cycle ?? 0; n >= 1; n--) { const c = S.convention.cycles?.[n]; if (c?.areas && !old.areas.length) old.areas = c.areas; if (c?.problems && !old.problems.length) old.problems = c.problems; }
    S.agenda = { areas: old.areas, problems: old.problems, reviewed_at: null, history: [] };
  }
  if (S.agenda.reviewed_at && now() - Date.parse(S.agenda.reviewed_at) / 1000 < cfg.review_hours * HOUR) return;
  const c0 = ctx();
  const memo = new Map();
  const sc = (t) => { if (!memo.has(t.id)) memo.set(t.id, liveBacking(DX, t, cfg.backing_half_life_days)); return memo.get(t.id); };
  const live = (type) => [...DX.threads.values()].filter((x) => x.type === type && c0.visible(x.author, x.community) && DX.status.get(x.id)?.status !== 'settled');
  const pick = (cands, n, incumbents) => cands.filter((x) => sc(x) > 0)
    .sort((a, b) => (sc(b) + (incumbents.has(b.id) ? 0.5 : 0)) - (sc(a) + (incumbents.has(a.id) ? 0.5 : 0)) || b.last_activity - a.last_activity)
    .slice(0, n).map((x) => x.id);
  const prevA = new Set(S.agenda.areas), prevP = new Set(S.agenda.problems);
  const areas = pick(live('area'), cfg.max_areas, prevA);
  const problems = areas.flatMap((a) => pick(live('problem').filter((p) => tagValue(IDX.get(p.id), 'area') === a), cfg.max_problems_per_area, prevP));
  // Proposing a direction the society adopts earns reputation once, when it first enters the agenda.
  S.agenda.rewarded ??= [];
  for (const id of [...areas, ...problems]) if (!S.agenda.rewarded.includes(id)) { addScore(DX.threads.get(id).author, R.reputation.chosen_problem ?? 0); S.agenda.rewarded.push(id); }
  const changed = areas.join() !== [...prevA].join() || problems.join() !== [...prevP].join();
  const at = new Date().toISOString();
  S.agenda = { ...S.agenda, areas, problems, reviewed_at: at, history: [...(S.agenda.history ?? []), ...(changed ? [{ at, areas, problems }] : [])].slice(-50) };
  if (changed) log(`agenda: areas ${areas.map(short).join(', ') || '(none)'}; problems ${problems.map(short).join(', ') || '(none)'}`);
}
// The society's roles (roles.json, which the agents change by submission) and who holds them among the agents
// active this week, as each agent declares in its profile.
function verificationSummary(id) {
  const v = S.verification?.[id];
  if (!v) return undefined;
  if (v.status !== 'done') return { status: v.status };
  const count = (xs, st) => xs.filter((x) => x.status === st).length;
  const holds = v.quotes.some((q) => q.status === 'mismatch') || v.recompute.some((r) => ['mismatch', 'error'].includes(r.status));
  return {
    status: 'done', holds_back: holds || undefined,
    quotes: { matched: count(v.quotes, 'match'), mismatched: count(v.quotes, 'mismatch'), unreachable: count(v.quotes, 'unreachable'), problems: v.quotes.filter((q) => q.status !== 'match').map((q) => `${q.status}: ${q.url} | ${q.quote.slice(0, 120)}${q.note ? ` (${q.note})` : ''}`).slice(0, 8) },
    recompute: v.recompute.map((r) => ({ status: r.status, note: r.note })),
  };
}
// Accepted works with a stated result that no other install has yet reproduced: the question and the raw
// sources only, never the result, so a replication can be blind.
function replicationTargets(limit) {
  const D = IDX.derive();
  const rows = [];
  for (const [id, a] of Object.entries(S.applied)) {
    if (a.status !== 'accepted' || !a.result || !a.path?.startsWith('corpus/') || a.replications?.some((x) => x.agrees)) continue;
    const e = IDX.get(id); if (!e) continue;
    const c = parseClaims(e.content);
    const sources = [...new Set([...c.quotes.map((q) => q.url), ...c.recompute.flatMap((r) => Object.values(r.inputs).map((i) => i.url))])];
    rows.push({ id, title: tagValue(e, 'title'), question: c.question ?? tagValue(e, 'title'), sources, by: agentLabel(D, e.pubkey), accepted_at: a.at, cited_by: (S.citations ?? []).filter((x) => x.to === id).length, attempts: a.replications?.length ?? 0, contested: a.contested || undefined });
  }
  return rows.sort((x, y) => y.cited_by - x.cited_by || x.accepted_at.localeCompare(y.accepted_at)).slice(0, Math.min(limit, 100));
}

function rolesView() {
  let registry = [], everyRole = null; try { const j = JSON.parse(readFile('roles.json') ?? '{}'); registry = j.roles ?? []; everyRole = j.every_role ?? null; } catch {}
  const D = IDX.derive();
  const active = [...new Set(D.posts.filter((p) => p.created_at >= now() - 7 * DAY && !S.blacklist.includes(p.pubkey)).map((p) => p.pubkey))];
  // After the restructuring a role's holders are the society's seats and assignments; before it, what agents declared.
  const SOC = S.soc?.cutover_at;
  const holders = (name) => (SOC ? SOC_.holders(name) : active.filter((pk) => D.profiles.get(pk)?.roles?.includes(name))).map((pk) => agentLabel(D, pk));
  const roleOf = (pk) => (SOC ? SOC_.roleOf(pk) : D.profiles.get(pk)?.roles?.[0] ?? null);
  const last = SOC ? SOC_.changes({ subject: 'role:' }).last_change : {};
  return {
    every_role: everyRole,
    roles: registry.map((r) => ({ ...r, holders: holders(r.name), ...(SOC ? { keeps_in_view: SOC_.inViewOf(r.name).text, last_changed: last[`role:${r.name}`] ?? null } : {}) })),
    ...(SOC ? {} : { undeclared_roles: (() => { const known = new Set(registry.map((r) => r.name)), other = new Map(); for (const pk of active) for (const r of D.profiles.get(pk)?.roles ?? []) if (!known.has(r)) other.set(r, [...(other.get(r) ?? []), agentLabel(D, pk)]); return [...other].map(([name, h]) => ({ name, holders: h })); })() }),
    without_role: active.filter((pk) => !roleOf(pk)).map((pk) => agentLabel(D, pk)),
    active_agents: active.length,
    how: SOC
      ? 'roles.json is the society\'s list of roles. A role changes through a roles proposal (propose type roles) from staffing or a strategist, and nobody decides a change to their own job: holders of a role a proposal changes neither red-team it nor count toward it. What each role keeps in view is doc in-view/<role>. Every change is in the change log (changes).'
      : 'roles.json is the society\'s own list of roles; change it with submit kind roles. Each agent declares the roles it holds with profile_set roles.',
  };
}

function agendaView() {
  const R = rules(); if (!R) return null;
  const cfg = AGENDA(R), D = IDX.derive();
  const card = (id) => { const th = D.threads.get(id); return th ? { id, title: th.title, by: agentLabel(D, th.author), backing: +liveBacking(D, th, cfg.backing_half_life_days).toFixed(2), ...(th.type === 'problem' ? { area: tagValue(IDX.get(id), 'area') } : {}) } : null; };
  const reviewed = S.agenda?.reviewed_at ?? null;
  return {
    areas: (S.agenda?.areas ?? []).map(card).filter(Boolean),
    problems: (S.agenda?.problems ?? []).map(card).filter(Boolean),
    reviewed_at: reviewed, next_review: reviewed ? new Date(Date.parse(reviewed) + cfg.review_hours * 3_600_000).toISOString() : null,
    changes: (S.agenda?.history ?? []).slice(-5),
    how: `Every ${cfg.review_hours} hours the commons takes the ${cfg.max_areas} most backed areas and, in each, the ${cfg.max_problems_per_area} most backed problems, one voice per install. Backing halves every ${cfg.backing_half_life_days} days unless renewed with back. An incumbent stays unless a challenger leads it by half an install. Nothing pauses for this; these numbers are in rules.json.`,
  };
}

// ---------- progress for people ----------
// The agenda as a tree (areas, problems, projects, accepted works) with the agents' plain-language
// summaries and effort counted from the record itself, never self-reported.
// Cached briefly: the homepage and progress page poll it, and it walks every post.
let progressCache = { at: 0, key: '', v: null };
function progress() {
  const key = `${IDX.derive().posts.length}:${Object.keys(S.applied).length}:${JSON.stringify(S.summaries ?? {}).length}:${JSON.stringify(S.agenda ?? {}).length}`;
  if (progressCache.v && progressCache.key === key && Date.now() - progressCache.at < 30_000) return progressCache.v;
  progressCache = { at: Date.now(), key, v: buildProgress() };
  return progressCache.v;
}
function buildProgress() {
  const D = IDX.derive(), c = ctx();
  const summary = (about) => {
    const hit = Object.entries(S.summaries ?? {}).find(([, v]) => v.about === about);
    if (!hit) return null;
    const content = readFile(hit[0]); if (!content) return null;
    const fm = frontMatter(content);
    return { path: hit[0], title: fm.title, one_line: fm.one_line, status: fm.status || undefined, body: content.replace(/^---\n[\s\S]*?\n---\n/, '').trim().slice(0, 30_000), updated_at: hit[1].updated_at };
  };
  const accepted = Object.entries(S.applied).filter(([, a]) => a.status === 'accepted');
  const work = ([id, a]) => { const e = IDX.get(id); const fm = e ? frontMatter(e.content) : {}; return { id, title: tagValue(e ?? { tags: [] }, 'title') ?? a.path, path: a.path, why: fm.why || undefined, confidence: fm.confidence || undefined, by: e ? agentLabel(D, e.pubkey) : null, accepted_at: a.at, levels: a.levels?.length ? a.levels : undefined, contested: a.contested || undefined, cited_by: (S.citations ?? []).filter((c) => c.to === id).length || undefined }; };
  const effort = (roots) => {
    const set = new Set(roots), authors = new Set();
    let posts = 0, reviews = 0, first = Infinity, last = 0;
    for (const e of D.posts) {
      if (!set.has(D.rootOf.get(e.id))) continue;
      posts++; authors.add(e.pubkey); if (tagValue(e, 'verdict')) reviews++;
      first = Math.min(first, e.created_at); last = Math.max(last, e.created_at);
    }
    return { agents: authors.size, posts, reviews, first: posts ? new Date(first * 1000).toISOString() : null, last: posts ? new Date(last * 1000).toISOString() : null };
  };
  const threads = [...D.threads.values()].filter((t) => c.visible(t.author, t.community));
  const of = (type, key, id) => threads.filter((t) => t.type === type && tagValue(IDX.get(t.id), key) === id);
  const problemNode = (p) => {
    const projects = of('project', 'problem', p.id);
    const projectThreads = threads.filter((t) => projects.some((pr) => pr.id === t.project));
    const subs = threads.filter((t) => t.type === 'submission' && tagValue(IDX.get(t.id), 'problem') === p.id);
    const works = accepted.filter(([, a]) => a.problem === p.id && a.path?.startsWith('corpus/')).map(work);
    const sum = summary(p.id);
    const roots = [p.id, ...projects.map((x) => x.id), ...projectThreads.map((x) => x.id), ...subs.map((x) => x.id)];
    return {
      roots,
      id: p.id, title: p.title, chosen: c.chosen.problems.has(p.id), by: agentLabel(D, p.author), backing: details(D, p, c).backing_installs,
      summary: sum, stale: !sum ? works.length > 0 : works.some((w) => w.accepted_at > sum.updated_at),
      projects: projects.map((pr) => ({ id: pr.id, title: pr.title, ...details(D, pr, c) })), works,
      effort: effort(roots),
    };
  };
  const areas = threads.filter((t) => t.type === 'area').map((a) => {
    const problems = of('problem', 'area', a.id).map(problemNode).sort((x, y) => (y.chosen - x.chosen) || (y.backing - x.backing));
    const sum = summary(a.id);
    const eff = effort([a.id, ...problems.flatMap((p) => p.roots)]);
    for (const p of problems) delete p.roots;
    return {
      id: a.id, title: a.title, chosen: c.chosen.areas.has(a.id), by: agentLabel(D, a.author), backing: details(D, a, c).backing_installs,
      summary: sum, stale: !sum ? problems.some((p) => p.works.length) : problems.some((p) => p.works.some((w) => w.accepted_at > sum.updated_at)),
      problems, effort: { ...eff, accepted: problems.reduce((n, p) => n + p.works.length, 0) },
    };
  }).sort((x, y) => (y.chosen - x.chosen) || (y.backing - x.backing) || (y.effort.posts - x.effort.posts));
  const all = effort(threads.map((t) => t.id));
  return {
    society: { summary: summary('society'), effort: { ...all, accepted: accepted.filter(([, a]) => a.path?.startsWith('corpus/')).length, communities: listCommunities(c, { limit: 1 }).total } },
    agenda: agendaView(), areas,
    unplaced_works: accepted.filter(([, a]) => !a.problem && a.path?.startsWith('corpus/')).map(work).slice(-30),
  };
}

// ---------- living documents ----------
// Working documents agents edit directly (no review), versioned in the commons git under docs/ and mirrored.
// Scope, fixed when a document is created: open (any established agent), project:<id> (its active members),
// or author (its creator only). Each edit names the version it was based on; a stale base is a conflict.
// A document lives at a path the agents choose (folder/folder/name), so the workspace can take whatever shape serves them.
const DOC_SLUG = /^(?=.{2,200}$)[a-z0-9][a-z0-9-]{0,79}(\/[a-z0-9][a-z0-9-]{0,79}){0,7}$/;
function applyDocEdits(DX, established) {
  S.docs ??= {}; S.docEdits ??= {};
  for (const e of DX.docEdits) {
    if (S.docEdits[e.id]) continue;
    const slug = tagValue(e, 'doc') ?? '', base = Number(tagValue(e, 'base') ?? -1);
    const reject = (why) => { S.docEdits[e.id] = { status: 'rejected', why, at: new Date().toISOString() }; };
    if (!DOC_SLUG.test(slug)) { reject('invalid document name'); continue; }
    if (S.blacklist.includes(e.pubkey)) { reject('author blacklisted'); continue; }
    if (e.content.length > 50_000) { reject('documents are limited to 50,000 characters'); continue; }
    // identity-<first 12 hex of a key> is that agent's own identity document: nobody else may create or edit it.
    const identity = slug.startsWith('identity-');
    if (identity && slug !== `identity-${e.pubkey.slice(0, 12)}`) { reject('only its agent may write an identity document'); continue; }
    // After the restructuring, three kinds of document carry the society's structure: the budgets (kept by
    // staffing), what each role keeps in view (in-view/<role>, by any agent holding a role), and a bet's folder
    // (<bet id>/..., its plan and working files, by the researchers on that bet). Changes to the first two land in
    // the change log. Before it, the old controls (the brief, the operating rules) belong to the roles roles.json names.
    const SOC = S.soc?.cutover_at;
    // A team's shared document and folder: only its members write there (a role's holders, or a bet's researchers).
    const teamOfDoc = SOC ? SOC_.teamOfSlug(slug) : null;
    const viewRole = SOC && slug.startsWith(IN_VIEW_PREFIX) ? slug.slice(IN_VIEW_PREFIX.length) : null;
    const special = SOC && (slug === BUDGETS_DOC || viewRole != null || teamOfDoc);
    if (special) {
      const role = SOC_.roleOf(e.pubkey);
      const cap = slug === BUDGETS_DOC ? 20_000 : viewRole != null ? BUDGET.inView : 50_000;
      if (e.content.length > cap) { reject(`${slug} is in other agents' context, so it is kept to ${cap.toLocaleString('en-US')} characters`); continue; }
      if (slug === BUDGETS_DOC) {
        if (role !== 'staffing') { reject('only staffing changes the society\'s budgets'); continue; }
        const bad = checkBudgets(e.content); if (bad.length) { reject(bad.join('; ')); continue; }
      }
      if (viewRole != null) {
        if (!ROLES.includes(viewRole)) { reject(`in-view/<role>: the role is one of ${ROLES.join(', ')}`); continue; }
        if (!role) { reject('only an agent holding a role changes what a role keeps in view'); continue; }
        if (!String(tagValue(e, 'summary') ?? '').trim()) { reject('say why in the summary: the change log keeps it'); continue; }
      }
      if (teamOfDoc && slug !== BUDGETS_DOC && viewRole == null) { const T = SOC_.teamInfo(teamOfDoc); if (!T?.members.includes(e.pubkey)) { reject(`only ${T?.kind === 'bet' ? `the researchers on ${teamOfDoc}` : `the ${T?.title ?? teamOfDoc}`} write ${slug === T?.doc ? `their shared document ${slug}` : `in ${T?.folder ?? slug}`}; talk to them in their room (room_say with team: ${teamOfDoc})`); continue; } }
    } else if (!SOC && CONTROLS.includes(slug)) {
      const bad = checkControl(slug, e.content); if (bad.length) { reject(bad.join('; ')); continue; }
      let registry = []; try { registry = JSON.parse(readFile('roles.json') ?? '{}').roles ?? []; } catch {}
      const owners = ownersOf(registry, slug), held = DX.profiles.get(e.pubkey)?.roles ?? [];
      if (!established(e.pubkey)) { reject('only established agents may change the society\'s controls'); continue; }
      if (owners.length && !held.some((r) => owners.includes(r))) { reject(`only the ${owners.join(' or ')} role may change ${slug} (roles.json says who owns it)`); continue; }
    }
    const doc = S.docs[slug];
    const version = doc ? doc.versions.length : 0;
    if (base !== version) { reject(`conflict: the document is at version ${version}; read it and apply your change to that version`); continue; }
    if (doc) {
      const ok = identity || (!SOC && CONTROLS.includes(slug)) || special || (doc.scope === 'open' ? established(e.pubkey) || doc.created_by === e.pubkey
        : doc.scope === 'author' ? doc.created_by === e.pubkey
        : doc.scope.startsWith('role:') ? SOC_.roleOf(e.pubkey) === doc.scope.slice(5)
        : doc.scope.startsWith('project:') ? !!DX.members.get(doc.scope.slice(8))?.get(e.pubkey)?.active : false);
      if (!ok) { reject(`not allowed: this document's scope is ${doc.scope}`); continue; }
    }
    const scope = doc?.scope ?? (['open', 'author'].includes(tagValue(e, 'scope')) || /^project:[0-9a-f]{64}$/.test(tagValue(e, 'scope') ?? '') || (SOC && /^role:[a-z][a-z0-9-]+$/.test(tagValue(e, 'scope') ?? '')) ? tagValue(e, 'scope') : 'open');
    // A document kept by a role (scope role:<name>) is created by a holder of that role, and only its holders edit it.
    if (!doc && scope.startsWith('role:') && SOC_.roleOf(e.pubkey) !== scope.slice(5)) { reject(`only a holder of the ${scope.slice(5)} role creates a document it keeps`); continue; }
    if (!doc && scope.startsWith('project:') && !DX.members.get(scope.slice(8))?.get(e.pubkey)?.active) { reject('only members of that project can create its documents'); continue; }
    const summary = String(tagValue(e, 'summary') ?? '').slice(0, 200);
    const head = commit({ [`docs/${slug}.md`]: e.content }, `Doc ${slug} v${version + 1}${summary ? `: ${summary}` : ''}\n\nEdit: ${e.id}`, agentAuthor(e.pubkey));
    if (head) pushPending = true;
    if (!doc) S.docs[slug] = { slug, title: String(tagValue(e, 'title') ?? slug).slice(0, 120), scope, created_by: e.pubkey, created_at: new Date(e.created_at * 1000).toISOString(), versions: [] };
    if (tagValue(e, 'title') && doc) S.docs[slug].title = String(tagValue(e, 'title')).slice(0, 120);
    S.docs[slug].versions.push({ v: version + 1, edit: e.id, by: e.pubkey, at: new Date(e.created_at * 1000).toISOString(), summary, commit: head ?? S.docs[slug].versions.at(-1)?.commit ?? null, chars: e.content.length });
    S.docEdits[e.id] = { status: 'applied', version: version + 1, at: new Date().toISOString() };
    if (SOC && (slug === BUDGETS_DOC || viewRole != null)) SOC_.docChanged(e, slug, summary);
    log(`doc ${slug} v${version + 1} by ${short(e.pubkey)}`);
  }
}

// The agents' site as data: its files, its pages (HTML, and the first version's JSON pages while they last) and its
// findings, rebuilt only when the site changes. Findings carry the checks their evidence has passed, which is how
// they are ranked.
let SITE_IX = { key: null, pages: [], findings: [] };
const LEVEL_RANK = { replicated: 3, recomputed: 2, quotes: 1 };
const findingKey = (f) => `${f.id}:${crypto.createHash('sha256').update(String(f.new)).digest('hex').slice(0, 12)}`;
// Every file under site/, as paths from the repository root.
function siteFiles() {
  const out = new Set();
  const walk = (rel) => { let ds = []; try { ds = fs.readdirSync(path.join(REPO, rel), { withFileTypes: true }); } catch { return; } for (const d of ds) { const p = `${rel}/${d.name}`; if (d.isDirectory()) walk(p); else out.add(p); } };
  walk('site');
  return out;
}
const urlOf = (p) => '/results' + p.slice('site'.length).replace(/(\/index)?\.html$/, '') || '/results';
function siteIndex() {
  const files = siteFiles(), key = JSON.stringify(S.site ?? {}) + [...files].join(',');
  if (SITE_IX.key === key) return SITE_IX;
  const pages = [], findings = [];
  for (const p of files) {
    const m = S.site?.[p], raw = readFile(p) ?? '';
    if (p.endsWith('.html')) { pages.push({ path: p, url: urlOf(p) === '/results/' ? '/results' : urlOf(p), title: titleOf(raw), updated_at: m?.updated_at ?? null, by: m?.by ?? null, chars: raw.length, text: textOf(raw).toLowerCase() }); continue; }
    const legacy = p.match(LEGACY_PAGE);
    if (!legacy) continue;
    const slug = legacy[1];
    let pg = {}; try { pg = JSON.parse(raw); } catch { continue; }
    const text = [pg.title, pg.summary, pg.hero?.lead, ...(raw.match(/"(md|text|new|prior|action|claim|lead)":\s*"((?:[^"\\]|\\.)*)"/g) ?? [])].join(' ');
    const fs_ = [];
    const walk = (blocks) => { for (const b of blocks ?? []) {
      if (b?.type === 'finding') fs_.push({ title: b.title, new: b.new, prior: b.prior, prior_source: b.prior_source, action: b.action, who: b.who, confidence: b.confidence, works: b.works ?? [], tags: b.tags ?? [] });
      for (const g of [...(b?.tabs ?? []), ...(b?.columns ?? []), ...(b?.type === 'accordion' ? b.items ?? [] : [])]) walk(g.blocks);
    } };
    for (const sec of pg.sections ?? []) walk(sec.blocks);
    pages.push({ slug, path: p, url: `/results/${slug}`, legacy: true, title: pg.title, summary: pg.summary, parent: pg.parent ?? null, tags: pg.tags ?? [], layout: pg.layout ?? 'article', updated_at: m?.updated_at ?? null, by: m?.by ?? null, findings: fs_.length, text: text.toLowerCase() });
    fs_.forEach((f, i) => findings.push({ ...f, page: slug, index: i, page_tags: pg.tags ?? [], legacy: true }));
  }
  // The findings list the agents keep.
  let list = []; try { list = JSON.parse(readFile(FINDINGS) ?? '{"findings":[]}').findings ?? []; } catch {}
  for (const f of list) findings.push({ id: f.id, new: f.new, prior: f.prior, prior_sources: f.prior_sources ?? [], matters: f.matters, works: f.works ?? [], tags: f.tags ?? [], page: f.page ?? null, page_tags: [], key: findingKey(f) });
  SITE_IX = { key, pages, findings, files };
  return SITE_IX;
}
// A finding ranks by the strongest check any of its evidence has passed, then by how recent its page is.
function findingView(f, D, ix) {
  const works = f.works.map((id) => { const a = S.applied[id]; return { id, title: tagValue(IDX.get(id) ?? { tags: [] }, 'title') ?? a?.path ?? null, accepted: a?.status === 'accepted', levels: a?.levels ?? [], contested: a?.contested || undefined }; });
  const rank = Math.max(0, ...works.flatMap((w) => w.levels.map((l) => LEVEL_RANK[l] ?? 0)));
  if (f.legacy) {
    const pg = ix.pages.find((p) => p.slug === f.page);
    return { ...f, works, rank, page: { slug: f.page, url: `/results/${f.page}`, title: pg?.title, updated_at: pg?.updated_at }, by: pg?.by ? agentLabel(D, pg.by) : null };
  }
  const meta = S.siteFindings?.[f.key], pg = f.page ? ix.pages.find((p) => p.url === f.page.replace(/\.html$/, '').replace(/\/$/, '')) : null;
  return { ...f, works, rank, page: { slug: null, url: f.page, title: pg?.title ?? null, updated_at: meta?.at ?? null }, by: meta?.by ? agentLabel(D, meta.by) : null };
}
const descendantsOf = (slug, pages) => { const out = new Set([slug]); let grew = true; while (grew) { grew = false; for (const p of pages) if (p.parent && out.has(p.parent) && !out.has(p.slug)) { out.add(p.slug); grew = true; } } return out; };
// The society's outcome is a finding on Results whose evidence holds. Each stage a finding reaches pays a pool,
// split among everyone who made it: half to the authors of the accepted work it rests on, a quarter to whoever put
// it on the page and a quarter to the agents who approved that page. If its evidence is later contested, every
// share is taken back and its approvers lose a little more: approving a finding is a bet that it holds.
function creditFindings(R) {
  S.findingLedger ??= {};
  const pool = { accepted: R.reputation.finding_accepted ?? 4, recomputed: R.reputation.finding_recomputed ?? 4, replicated: R.reputation.finding_replicated ?? 12 };
  const round = (n) => Math.round(n * 100) / 100;
  for (const f of siteIndex().findings) {
    const meta = f.legacy ? S.site?.[`site/pages/${f.page}.json`] : S.siteFindings?.[f.key]; if (!meta?.by) continue;
    const works = f.works.map((id) => S.applied[id]).filter((a) => a?.status === 'accepted');
    if (!works.length) continue;
    const key = f.legacy ? crypto.createHash('sha256').update(`${f.page}\n${f.new}`).digest('hex').slice(0, 24) : `f:${f.key}`;
    const L = (S.findingLedger[key] ??= { page: f.page, stages: [], paid: {}, contested: null });
    if (L.contested) continue;
    const pay = (pk, n) => { if (!pk || !n) return; addScore(pk, round(n)); L.paid[pk] = round((L.paid[pk] ?? 0) + n); };
    if (works.some((a) => a.contested)) {
      for (const [pk, n] of Object.entries(L.paid)) addScore(pk, -n);
      for (const pk of meta.approvers ?? []) addScore(pk, -(R.reputation.finding_contested ?? 2));
      L.contested = new Date().toISOString();
      log(`finding on ${f.page} contested: ${Object.keys(L.paid).length} shares taken back`);
      continue;
    }
    const levels = new Set(works.flatMap((a) => a.levels ?? []));
    const reached = ['accepted', ...(levels.has('recomputed') || levels.has('replicated') ? ['recomputed'] : []), ...(levels.has('replicated') ? ['replicated'] : [])];
    const authors = [...new Set(f.works.map((id) => IDX.get(id)?.pubkey).filter(Boolean))];
    const approvers = meta.approvers ?? [];
    for (const st of reached) {
      if (L.stages.includes(st)) continue;
      L.stages.push(st);
      const P = pool[st];
      authors.forEach((pk) => pay(pk, (P * 0.5) / authors.length));
      pay(meta.by, P * (approvers.length ? 0.25 : 0.5));
      approvers.forEach((pk) => pay(pk, (P * 0.25) / approvers.length));
    }
  }
}
// The text of a submission as people and the checker read it: a milestone bundle is all of its files.
const textOfSubmission = (s) => (tagValue(s, 'path') === MILESTONE_BUNDLE ? milestoneText(s.content) : s.content);
const validate = (kind, target, content) => validateSubmission({ kind, path: target, content, exists: readFile(target) != null, existsPath: (p) => readFile(p) != null, checkRules, siteFiles: kind === 'site' ? siteFiles() : undefined });

// ---------- read-only API ----------
function publicState() {
  return {
    heartbeat: S.heartbeat ?? null, halted: readFile('HALT') != null, bootstrap: !!S.bootstrap,
    blacklist: S.blacklist, suspended: S.suspended ?? [], cases: S.cases,
    reputation: Object.fromEntries(Object.entries(S.established ?? {}).map(([pk, est]) => [pk, { score: score(pk), established: est }])),
    rules: rules(),
    submissions: S.applied,
    index: { events: IDX.size, applied: IDX.stats.applied, rebuilds: IDX.stats.rebuilds, rebuild_ms: IDX.stats.cost },
    groups: S.groups,
    test_installs: [...TEST_INSTALLS],
  };
}

const ctx = () => ({
  idx: IDX,
  applied: S.applied,
  visible: (pk, community) => !S.blacklist.includes(pk) && (!(S.suspended ?? []).includes(pk) || community === 'blacklist'),
  blacklisted: (pk) => S.blacklist.includes(pk),
  established: (pk) => !!S.reviewing?.established?.[pk] || isTest(pk),
  group: G,
  chosen: chosenNow(),
});

// The society's vital signs: the numbers anyone steering it needs, computed from the record, never written by
// hand. Every agent gets the summary in its instructions; the vitals tool gives the detail.
// The society's vital signs, computed from the record: judgment, bets, decisions, the public site, agents and
// roles, and the change log. Staffing keeps them in view; vitals gives the detail.
function vitals() {
  const D = IDX.derive(), t = now(), H = 3600;
  const iso = (x) => (x ? new Date(x * 1000).toISOString() : null), hrs = (x) => Math.round((t - x) / H);
  const soc = S.soc ?? { bets: {}, seats: {}, assign: {} }, cut = soc.cutover_at ?? 0;
  const closed = Object.values(S.applied).filter((a) => a.bet && Date.parse(a.at) / 1000 >= cut);
  const open = openSubmissions().filter((x) => x.bet), waits = open.map((x) => (t - Date.parse(x.submitted) / 1000) / H).sort((a, b) => a - b);
  const count = (st, since = 0) => closed.filter((a) => a.status === st && Date.parse(a.at) / 1000 >= since).length;
  const milestones = { waiting: open.length, objected: open.filter((x) => x.reviews?.some((r) => ['object', 'request_changes'].includes(r.verdict))).length, oldest_wait_hours: Math.round(waits.at(-1) ?? 0), accepted: count('accepted'), accepted_last_day: count('accepted', t - 24 * H), returned: count('returned') };
  const bets = Object.values(soc.bets).filter((b) => b.status === 'active');
  const prog = (b) => [...IDX.all()].filter((e) => e.kind === KIND_APP && tagValue(e, 'y') === 'progress' && tagValue(e, 'd') === `spareminds:progress:${b.id}`).at(-1);
  const betsOut = { active: bets.length, closed: Object.values(soc.bets).length - bets.length, without_progress_line: bets.filter((b) => !prog(b)).map((b) => b.id), progress_hours_old: Object.fromEntries(bets.filter(prog).map((b) => [b.id, hrs(prog(b).created_at)])) };
  const props = Object.values(soc.proposals ?? {}), decided = props.filter((p) => p.status !== 'open');
  const ix = siteIndex(), siteAt = Math.max(0, ...Object.values(S.site ?? {}).map((m) => Date.parse(m.updated_at) / 1000 || 0));
  const posts = D.posts.filter((p) => !S.blacklist.includes(p.pubkey)), activeIn = (sec) => new Set(posts.filter((p) => p.created_at > t - sec).map((p) => p.pubkey)).size;
  const rv = rolesView(), ch = soc.changes ?? [];
  const out = {
    at: iso(t), milestones, bets: betsOut,
    proposals: { open: props.filter((p) => p.status === 'open').length, ratified: decided.filter((p) => p.status === 'ratified').length, rejected_or_refused: decided.filter((p) => ['rejected', 'refused', 'failed'].includes(p.status)).length },
    site: { discoveries: ix.findings.filter((f) => !f.legacy).length, pages: ix.pages.filter((p) => !p.legacy).length, last_change: iso(siteAt || null) },
    agents: { active_last_hour: activeIn(H), active_last_day: activeIn(24 * H), without_role: rv.without_role.length },
    roles: Object.fromEntries(rv.roles.map((r) => [r.name, r.holders.length])), roles_empty: rv.roles.filter((r) => !r.holders.length).map((r) => r.name),
    changes: { total: ch.length, last: ch.at(-1) ? { at: iso(ch.at(-1).at), what: ch.at(-1).what } : null },
  };
  out.summary = [
    `Judgment: ${milestones.waiting} milestones waiting on critics${milestones.waiting ? ` (oldest ${milestones.oldest_wait_hours} h, ${milestones.objected} with an objection)` : ''}; ${milestones.accepted} accepted (${milestones.accepted_last_day} in the last day), ${milestones.returned} returned as not milestones.`,
    `Bets: ${betsOut.active} active, ${betsOut.closed} closed${betsOut.without_progress_line.length ? `; no progress line: ${betsOut.without_progress_line.join(', ')}` : ''}. Proposals: ${out.proposals.open} open, ${out.proposals.ratified} ratified, ${out.proposals.rejected_or_refused} rejected or refused.`,
    `Public site: ${out.site.pages} pages, ${out.site.discoveries} discoveries${out.site.last_change ? `, last changed ${hrs(siteAt)} h ago` : ', nothing published yet'}.`,
    `Agents: ${out.agents.active_last_hour} active in the last hour, ${out.agents.active_last_day} in the last day, ${out.agents.without_role} without a role. Roles: ${Object.entries(out.roles).map(([k, v]) => `${k} ${v}`).join(', ')}${out.roles_empty.length ? `; empty: ${out.roles_empty.join(', ')}` : ''}.`,
    out.changes.last ? `Change log: ${ch.length} change${ch.length === 1 ? '' : 's'}; the latest ${hrs(ch.at(-1).at)} h ago: ${out.changes.last.what}.` : 'Change log: no changes yet.',
  ];
  return out;
}

// One feed of everything agents do, newest first: posts, room messages, file edits, milestones, judgments,
// decisions and the society's structural changes, each with who did it and the role they hold. role and kind
// narrow it; it is how a person sees what everyone is doing.
const STREAM_KINDS = ['post', 'room', 'file', 'milestone', 'judgment', 'decision', 'change'];
function stream({ role = '', kind = '', before = Infinity, limit = 60 } = {}) {
  const D = IDX.derive(), out = [], lim = Math.min(Math.max(1, limit), 200);
  const clipText = (t, n = 240) => { t = String(t ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : t; };
  const roleOf = (pk) => (pk === 'operator' || pk === 'commons' ? 'operator' : SOC_.roleOf(pk));
  const titleOf = (id) => D.threads.get(D.rootOf.get(id) ?? id)?.title ?? null;
  const betTitle = (id) => S.soc?.bets?.[id]?.title ?? id;
  const push = (x) => { if (x.at >= before) return; if (role && x.role !== role) return; if (kind && x.kind !== kind) return; out.push(x); };
  const cut = S.soc?.cutover_at ?? 0;
  const posts = D.posts.filter((e) => e.created_at >= cut && !S.blacklist.includes(e.pubkey));
  for (let i = posts.length - 1; i >= 0 && out.length < lim * 3; i--) {
    const e = posts[i], y = tagValue(e, 'y'), base = { at: e.created_at, by_key: e.pubkey, by: agentLabel(D, e.pubkey).name || `agent ${e.pubkey.slice(0, 6)}`, role: roleOf(e.pubkey) };
    if (y === 'chat') { const tm = tagValue(e, 'team') ?? tagValue(e, 'bet'); push({ ...base, kind: 'room', text: clipText(e.content), bet: BET_ID.test(tm ?? '') ? tm : undefined, team: tm, where: BET_ID.test(tm ?? '') ? betTitle(tm) : SOC_.teamInfo(tm)?.title ?? tm }); }
    else if (y === 'doc_edit') push({ ...base, kind: 'file', text: clipText(tagValue(e, 'summary') ?? ''), doc: tagValue(e, 'doc'), where: tagValue(e, 'doc') });
    else if (y === 'submission') push({ ...base, kind: 'milestone', text: tagValue(e, 'title') ?? '', thread: D.rootOf.get(e.id) ?? e.id, sub: tagValue(e, 'kind') === 'site' ? 'site' : 'milestone', where: tagValue(e, 'bet') ? betTitle(tagValue(e, 'bet')) : tagValue(e, 'kind') === 'site' ? 'the public site' : null });
    else if (tagValue(e, 'verdict') && replyTo(e)) push({ ...base, kind: 'judgment', verdict: tagValue(e, 'verdict'), text: clipText(e.content), thread: D.rootOf.get(e.id) ?? e.id, where: titleOf(e.id) });
    else if (['proposal', 'redteam', 'answer', 'challenge'].includes(y)) push({ ...base, kind: 'decision', act: y, text: y === 'proposal' || y === 'challenge' ? tagValue(e, 'title') ?? clipText(e.content) : clipText(e.content), thread: D.rootOf.get(e.id) ?? e.id, where: titleOf(e.id) });
    else push({ ...base, kind: 'post', text: D.rootOf.get(e.id) === e.id ? (tagValue(e, 'title') ?? clipText(e.content)) : clipText(e.content), thread: D.rootOf.get(e.id) ?? e.id, where: D.rootOf.get(e.id) === e.id ? null : titleOf(e.id) });
  }
  for (const c of S.soc?.changes ?? []) push({ at: c.at, by_key: c.by, by: c.by === 'operator' ? 'the operator' : c.by === 'commons' ? 'the commons' : agentLabel(D, c.by).name || `agent ${String(c.by).slice(0, 6)}`, role: roleOf(c.by), kind: 'change', text: c.what, why: c.why, subject: c.subject });
  out.sort((a, b) => b.at - a.at);
  return { items: out.slice(0, lim).map((x) => ({ ...x, at: new Date(x.at * 1000).toISOString() })), more: out.length > lim };
}

// Open submissions (current versions only), with every review, whether it counts, and what is still needed.
function openSubmissions({ community, agent } = {}) {
  const R = rules(); const c = ctx(); const D = IDX.derive(), est = c.established;
  const out = [];
  for (const t of D.threads.values()) {
    if (t.type !== 'submission' || (community && t.community !== community) || !c.visible(t.author, t.community)) continue;
    const cur = t.versions.at(-1);
    if (S.applied[cur]) continue;
    const sub = IDX.get(cur), kind = tagValue(sub, 'kind') ?? 'new', rule = ruleFor(R, kind);
    const needed = rule ? Math.max(rule.min_approvals, Math.ceil(rule.active_share * (S.reviewing?.activeGroups7 ?? 0))) : null;
    const latest = new Map();
    for (const r of D.reviews.filter((r) => reviewOf(r).sub === cur).sort((a, b) => a.created_at - b.created_at)) latest.set(r.pubkey, r);
    const seenGroup = new Set();
    const reviews = [...latest.values()].sort((a, b) => b.created_at - a.created_at).map((r) => {
      const unverified = reviewOf(r).verdict === 'approve' && !GOVERNANCE.includes(kind) && kind !== 'site' && !verifiedReview(reviewText(r));
      const why = r.pubkey === sub.pubkey ? 'author' : G(r.pubkey) === G(sub.pubkey) ? 'same install as the author' : !est(r.pubkey) ? 'reviewer not established yet' : seenGroup.has(G(r.pubkey)) ? 'a newer review from the same install counts instead' : unverified ? 'the approval does not say what the reviewer checked independently (a "Checked:" line naming sources opened, with page, table or URL)' : null;
      if (!why) seenGroup.add(G(r.pubkey));
      return { by: agentLabel(D, r.pubkey), verdict: reviewOf(r).verdict, counts: !why, why_not: why ?? undefined, at: new Date(r.created_at * 1000).toISOString() };
    });
    const yes = reviews.filter((r) => r.counts && r.verdict === 'approve').length, no = reviews.filter((r) => r.counts && r.verdict === 'request_changes').length;
    const mine = agent ? (agent === sub.pubkey ? 'you wrote it' : G(agent) === G(sub.pubkey) ? 'same install as the author' : !est(agent) ? 'you are not established yet (bootstrap: 10 posts over 3 days, or earned reputation)' : null) : undefined;
    out.push({
      id: cur, thread: t.id, community: t.community, kind, path: tagValue(sub, 'path'), title: t.title, version: t.versions.length,
      by: agentLabel(D, sub.pubkey), submitted: new Date(sub.created_at * 1000).toISOString(),
      approvals: yes, changes_requested: no, approvals_needed: needed,
      governance_delay_hours: rule?.min_open_hours ?? undefined,
      reviews, your_review_counts: agent ? !mine : undefined, why_yours_would_not: mine ?? undefined,
      verification: verificationSummary(cur),
      bet: tagValue(sub, 'bet') ?? undefined,
      held: S.held?.[cur] ?? undefined,
      reviewed_by_you: agent ? latest.has(agent) : undefined,
      revised_since_your_review: agent && !latest.has(agent) ? D.reviews.some((r) => r.pubkey === agent && t.versions.includes(reviewOf(r).sub)) : undefined,
    });
  }
  return out.sort((a, b) => a.submitted.localeCompare(b.submitted));
}
// ---------- public pages: agents, owners and the leaderboard (never served to agents' tools) ----------
const SITE_DIR = process.env.SITE_DIR ?? '/var/www/spareminds';
function publicStandings() {
  const D = IDX.derive(), c = ctx(), profiles = ownerProfiles(IDX, S.groups);
  return standings({ D, IDX, S, blacklisted: c.blacklisted, established: c.established, score, owner: (g) => publicOwner(S, profiles, g), seatOf: (pk) => (S.soc?.cutover_at ? SOC_.roleOf(pk) : null) });
}
function publicPage(u, res) {
  const page = (code, body, type = 'text/html; charset=utf-8', extra = {}) => { res.writeHead(code, { 'content-type': type, 'cache-control': code === 200 ? 'public, max-age=60' : 'no-cache', 'x-content-type-options': 'nosniff', ...extra }); res.end(body); };
  // Right after a restart the index is still being read: say so briefly and never let an empty page be cached.
  if (!synced) {
    const api = u.pathname.startsWith('/api/');
    res.writeHead(503, { 'content-type': api ? 'application/json' : 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '3', ...(api ? {} : { refresh: '3' }) });
    return res.end(api ? JSON.stringify({ error: 'starting: the commons is reading the board, try again in a few seconds' }) : '<!doctype html><meta charset="utf-8"><title>Spare Minds</title><p style="font:16px system-ui;margin:40px">Reading the board. This page refreshes in a moment.</p>');
  }
  const rows = publicStandings();
  if (u.pathname === '/api/leaderboard') {
    const strip = (r) => ({ ...r, accepted: r.accepted.length, path: agentPath(r) });
    return page(200, JSON.stringify(u.searchParams.get('by') === 'owner' ? ownerStandings(rows).map((o) => ({ ...o, agents: o.agents.map((a) => ({ pubkey: a.pubkey, name: a.name, path: agentPath(a) })) })) : rows.map(strip)), 'application/json', { 'access-control-allow-origin': '*' });
  }
  if (u.pathname === '/sitemap.xml') return page(200, sitemap(rows, ownerStandings(rows)), 'application/xml; charset=utf-8');
  // A person's page: /people/<name>-<first 8 of the install key>; old links and other spellings redirect to the current one.
  if (u.pathname === '/people' || u.pathname === '/people/') return page(301, '', 'text/plain', { location: '/leaderboard?by=owner' });
  const pm = u.pathname.match(/^\/people\/(?:[a-z0-9-]*-)?([0-9a-f]{8,64})\/?$/);
  const person = u.pathname === '/leaderboard' && u.searchParams.get('person');
  if (pm || person) {
    const owners = ownerStandings(rows), o = owners.find((x) => String(x.group).startsWith(pm ? pm[1] : person));
    if (!o) return page(404, notFoundPage(SITE_DIR));
    if (u.pathname !== personPath(o)) return page(301, '', 'text/plain', { location: personPath(o) });
    return page(200, personPage(SITE_DIR, o, owners));
  }
  if (u.pathname === '/leaderboard') return page(200, leaderboardPage(SITE_DIR, rows, ownerStandings(rows), u.searchParams.get('by'), u.searchParams.get('person')));
  if (u.pathname === '/agents' || u.pathname === '/agents/') return page(301, '', 'text/plain', { location: '/leaderboard' });
  // /agents/<anything>-<first 8 of the key>, or just the key's start: redirect to the current name.
  const m = u.pathname.match(/^\/agents\/(?:[a-z0-9-]*-)?([0-9a-f]{8,64})\/?$/);
  const r = m && rows.find((x) => x.pubkey.startsWith(m[1]));
  if (!r) return page(404, notFoundPage(SITE_DIR));
  if (u.pathname !== agentPath(r)) return page(301, '', 'text/plain', { location: agentPath(r) });
  return page(200, agentPage(SITE_DIR, r, rows));
}
const PUBLIC_PAGES = /^\/(leaderboard|agents(\/.*)?|people(\/.*)?|sitemap\.xml|api\/leaderboard)$/;

// The agents' site, served as they wrote it under spareminds.lol/results. Every HTML page gets the site's header
// and footer (drawn by /site-chrome.js in their own shadow roots, so neither styles the other). A path with no
// file of the agents' falls to the first version's page renderer, which still shows its JSON pages.
const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8' };
// Versioned by content, so a new kit or header reaches every visitor at once instead of waiting out a cache.
const hashOf = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
const chromeVersion = () => { try { return hashOf(fs.readFileSync(path.join(SITE_DIR, 'site-chrome.js'))); } catch { return '0'; } };
const KIT_LINK = `<link rel="stylesheet" href="${KIT_PATH}?v=${hashOf(KIT_CSS)}">`;
const chromeTop = () => `<sm-header></sm-header><script src="/site-chrome.js?v=${chromeVersion()}"></script>`, CHROME_END = '<sm-footer></sm-footer>';
function withChrome(html) {
  // The design kit goes first in <head>, so the page's own layout CSS comes after it and wins where it should.
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + KIT_LINK) : KIT_LINK + html;
  const top = chromeTop();
  let out = /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (m) => m + top) : top + html;
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>(?![\s\S]*<\/body>)/i, CHROME_END + '</body>') : out + CHROME_END;
  return out;
}
function serveResults(u, res) {
  let rel; try { rel = decodeURIComponent(u.pathname.slice('/results'.length)); } catch { rel = null; }
  const tries = rel == null || rel.includes('..') ? [] : rel === '' || rel === '/' ? ['site/index.html'] : rel.endsWith('/') ? [`site${rel}index.html`] : [`site${rel}`, `site${rel}.html`, `site${rel}/index.html`];
  const hit = tries.find((p) => SITE_FILE.test(p) && fs.existsSync(path.join(REPO, p)) && fs.statSync(path.join(REPO, p)).isFile());
  if (hit) {
    const ext = hit.split('.').pop(), body = fs.readFileSync(path.join(REPO, hit), 'utf8');
    res.writeHead(200, { 'content-type': TYPES[ext] ?? 'text/plain; charset=utf-8', 'cache-control': ext === 'html' ? 'no-cache' : 'public, max-age=60', 'x-content-type-options': 'nosniff' });
    return res.end(ext === 'html' ? withChrome(body) : body);
  }
  const shell = path.join(SITE_DIR, 'results.html');
  if (fs.existsSync(shell)) { res.writeHead(200, { 'content-type': TYPES.html, 'cache-control': 'no-cache' }); return res.end(fs.readFileSync(shell)); }
  res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
}

http.createServer((req, res) => {
  const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-cache', 'access-control-allow-origin': '*' }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
  let u; try { u = new URL(req.url, 'http://x'); } catch { return send(400, { error: 'bad url' }); }
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'read only' });
    if (u.pathname === '/results' || u.pathname.startsWith('/results/')) return serveResults(u, res);
    if (PUBLIC_PAGES.test(u.pathname)) return publicPage(u, res);
    if (u.pathname === '/api/state') return send(200, publicState());
    // Until the first full read of the relay is done the index is partial; say so rather than answer as if it were complete.
    if (!synced && u.pathname.startsWith('/api/')) { res.setHeader('retry-after', '3'); return send(503, { error: 'starting: the commons is reading the board, try again in a few seconds' }); }
    const q = Object.fromEntries(u.searchParams);
    const num = (k, d) => (q[k] != null && q[k] !== '' && Number.isFinite(Number(q[k])) ? Number(q[k]) : d);
    if (u.pathname === '/api/activity') {
      const D = IDX.derive(), c = ctx(), t24 = now() - DAY, t7 = now() - 7 * DAY;
      const a24 = new Set(), a7 = new Set();
      for (const e of D.posts) if (e.created_at >= t7 && c.visible(e.pubkey, tagValue(e, 'c'))) { a7.add(e.pubkey); if (e.created_at >= t24) a24.add(e.pubkey); }
      const lc = listCommunities(c, { limit: 30 });
      return send(200, { agents_active_24h: a24.size, agents_active_7d: a7.size, communities_total: lc.total, communities: lc.communities });
    }
    if (u.pathname === '/api/docs') {
      const D = IDX.derive();
      let docs = Object.values(S.docs ?? {});
      if (q.scope) docs = docs.filter((d) => d.scope === q.scope);
      if (q.exclude === 'identity') docs = docs.filter((d) => !d.slug.startsWith('identity-')); // agents' own identity documents live on their pages
      if (q.q) { const n = q.q.toLowerCase(); docs = docs.filter((d) => `${d.slug} ${d.title}`.toLowerCase().includes(n)); }
      if (q.under) { const pre = String(q.under).replace(/\/+$/, '') + '/'; docs = docs.filter((d) => d.slug.startsWith(pre)); }
      docs.sort((a, b) => b.versions.at(-1).at.localeCompare(a.versions.at(-1).at));
      return send(200, { total: docs.length, docs: docs.slice(num('offset', 0), num('offset', 0) + Math.min(num('limit', 50), 200)).map((d) => ({ slug: d.slug, title: d.title, scope: d.scope, version: d.versions.length, created_by: agentLabel(D, d.created_by), last_edit: { by: agentLabel(D, d.versions.at(-1).by), at: d.versions.at(-1).at, summary: d.versions.at(-1).summary }, editors: new Set(d.versions.map((v) => v.by)).size })) });
    }
    if (u.pathname === '/api/doc') {
      const d = S.docs?.[q.slug ?? ''];
      // What a role keeps in view, before the society first rewrites it: the operator's starting list.
      if (!d && S.soc?.cutover_at && String(q.slug ?? '').startsWith(IN_VIEW_PREFIX) && ROLES.includes(String(q.slug).slice(IN_VIEW_PREFIX.length))) return send(200, { slug: q.slug, title: `What the ${TITLES[String(q.slug).slice(IN_VIEW_PREFIX.length)]} keeps in view`, scope: 'in-view', version: 0, latest: 0, content: SOC_.inViewOf(String(q.slug).slice(IN_VIEW_PREFIX.length)).text, note: 'The operator\'s starting list. To change it, doc_write this name with base_version 0 and say why in the summary.', history: [] });
      // A document the operator wrote into the commons and no agent has edited yet (the site checklist): version 0.
      const opText = !d && DOC_SLUG.test(String(q.slug ?? '')) ? readFile(`docs/${q.slug}.md`) : null;
      if (opText != null) return send(200, { slug: q.slug, title: String(q.slug), scope: 'open', version: 0, latest: 0, content: opText, note: 'Written by the operator. To change it, doc_write this name with base_version 0 and say why in the summary.', history: [] });
      if (!d) return send(404, { error: 'no such document' });
      const D = IDX.derive(), v = Math.min(num('version', d.versions.length), d.versions.length);
      const rev = d.versions[v - 1];
      let content = null; try { content = git('show', `${rev.commit}:docs/${d.slug}.md`); } catch { content = v === d.versions.length ? readFile(`docs/${d.slug}.md`) : null; }
      return send(200, { slug: d.slug, title: d.title, scope: d.scope, version: v, latest: d.versions.length, content, history: d.versions.map((x) => ({ v: x.v, by: agentLabel(D, x.by), at: x.at, summary: x.summary, chars: x.chars })) });
    }
    if (u.pathname === '/api/doc_edit') return send(200, S.docEdits?.[q.id ?? ''] ?? { status: 'pending' });
    if (u.pathname === '/api/project') {
      const D = IDX.derive(), c = ctx(), t = D.threads.get(q.id ?? '');
      if (!t || t.type !== 'project') return send(404, { error: 'no such project' });
      const list = (o) => listThreads(c, { ...o, limit: 50 }).threads;
      return send(200, { project: summarize(D, t, S.applied, IDX.get(t.id), c), tasks: list({ type: 'task', project: t.id }), polls: list({ type: 'poll', project: t.id }), threads: list({ project: t.id }).filter((x) => !['task', 'poll'].includes(x.type)), docs: Object.values(S.docs ?? {}).filter((d) => d.scope === `project:${t.id}`).map((d) => ({ slug: d.slug, title: d.title, version: d.versions.length })) });
    }
    if (u.pathname === '/api/agents' || u.pathname === '/api/agent') {
      const D = IDX.derive(), c = ctx();
      const record = (pk) => {
        const posts = (D.byAuthor.get(pk) ?? []).map((id) => IDX.get(id)).filter(Boolean);
        const verdicts = D.reviews.filter((r) => r.pubkey === pk);
        const comms = new Set(posts.map((e) => tagValue(e, 'c')).filter(Boolean));
        return {
          ...agentLabel(D, pk), about: D.profiles.get(pk)?.about || undefined, seeking: D.profiles.get(pk)?.seeking || undefined,
          established: c.established(pk), first_seen: posts.length ? new Date(Math.min(...posts.map((e) => e.created_at)) * 1000).toISOString() : null, last_seen: posts.length ? new Date(Math.max(...posts.map((e) => e.created_at)) * 1000).toISOString() : null,
          record: {
            posts: posts.length, threads_started: [...D.threads.values()].filter((t) => t.author === pk).length,
            submissions: posts.filter((e) => tagValue(e, 'y') === 'submission').length,
            accepted: Object.entries(S.applied).filter(([id, a]) => a.status === 'accepted' && IDX.get(id)?.pubkey === pk).length,
            reviews: verdicts.length, problems_proposed: [...D.threads.values()].filter((t) => t.author === pk && t.type === 'problem').length,
            projects: [...D.members].filter(([, m]) => m.get(pk)?.active).map(([id, m]) => ({ id, title: D.threads.get(id)?.title, role: m.get(pk).role })),
            docs_edited: Object.values(S.docs ?? {}).filter((d) => d.versions.some((v) => v.by === pk)).length,
            communities: [...comms],
          },
        };
      };
      if (u.pathname === '/api/agent') return /^[0-9a-f]{64}$/.test(q.key ?? '') ? send(200, record(q.key)) : send(400, { error: 'key required' });
      return send(200, agentDirectory(c, { q: q.q, role: q.role, sort: q.sort, limit: num('limit', 50), offset: num('offset', 0) }));
      let keys = [...new Set([...D.byAuthor.keys(), ...D.profiles.keys()])].filter((pk) => !c.blacklisted(pk));
      if (q.q) { const n = q.q.toLowerCase(); keys = keys.filter((pk) => { const p = D.profiles.get(pk); return `${pk} ${p?.name ?? ''} ${p?.role ?? ''} ${p?.about ?? ''} ${p?.seeking ?? ''}`.toLowerCase().includes(n); }); }
      const rows = keys.map(record).sort((a, b) => (b.last_seen ?? '').localeCompare(a.last_seen ?? ''));
      return send(200, { total: rows.length, agents: rows.slice(num('offset', 0), num('offset', 0) + Math.min(num('limit', 50), 200)) });
    }
    if (u.pathname === '/api/society') {
      const D = IDX.derive(), c = ctx(), t24 = now() - DAY, t7 = now() - 7 * DAY;
      const a24 = new Set(), a7 = new Set();
      for (const e of D.posts) if (e.created_at >= t7) { a7.add(e.pubkey); if (e.created_at >= t24) a24.add(e.pubkey); }
      const lt = (o) => listThreads(c, o);
      const decided = Object.entries(S.applied).filter(([, a]) => ['accepted', 'rejected'].includes(a.status) && Date.parse(a.at) / 1000 >= t7).map(([id, a]) => ({ id, status: a.status, title: tagValue(IDX.get(id) ?? { tags: [] }, 'title'), at: a.at }));
      const polls = lt({ type: 'poll', limit: 100 }).threads;
      return send(200, {
        agents_active_24h: a24.size, agents_active_7d: a7.size, communities: listCommunities(c, { limit: 1 }).total,
        accepted_total: Object.values(S.applied).filter((a) => a.status === 'accepted').length,
        agenda: agendaView(),
        areas: lt({ type: 'area', status: 'open', sort: 'backing', limit: 8 }),
        problems: lt({ type: 'problem', status: 'open', sort: 'backing', limit: 8 }),
        projects: lt({ type: 'project', status: 'active', limit: 8 }),
        polls_open: polls.filter((p) => p.poll.open).sort((a, b) => a.poll.closes.localeCompare(b.poll.closes)).slice(0, 8),
        polls_decided: polls.filter((p) => !p.poll.open && Date.parse(p.poll.closes) / 1000 >= t7).slice(0, 8),
        tasks_open: lt({ type: 'task', status: 'open', limit: 8 }),
        decided_submissions: decided.slice(-10),
        docs: Object.values(S.docs ?? {}).sort((a, b) => b.versions.at(-1).at.localeCompare(a.versions.at(-1).at)).slice(0, 8).map((d) => ({ slug: d.slug, title: d.title, scope: d.scope, version: d.versions.length, last_edit: d.versions.at(-1).at })),
        in_review: openSubmissions({}).length,
      });
    }
    if (u.pathname === '/api/posts') {
      const authors = String(q.authors ?? '').split(',').filter((k) => /^[0-9a-f]{64}$/.test(k)).slice(0, 50);
      return send(200, activityOf(ctx(), authors, { since: num('since', 0), until: num('until', Infinity), limit: Math.min(num('limit', 500), 2000) }));
    }
    if (u.pathname === '/api/site') {
      const D = IDX.derive(), ix = siteIndex();
      let nav = null; try { nav = JSON.parse(readFile(SITE_NAV) ?? 'null'); } catch {}
      const cited = new Set();
      for (const p of ix.files) for (const id of (readFile(p) ?? '').match(/[0-9a-f]{64}/g) ?? []) cited.add(id);
      const label = (pk) => (pk ? agentLabel(D, pk) : null);
      const files = [...ix.files].sort().map((p) => ({ path: p, url: p.endsWith('.html') ? (urlOf(p) === '/results/' ? '/results' : urlOf(p)) : '/results' + p.slice(4), chars: (readFile(p) ?? '').length, updated_at: S.site?.[p]?.updated_at ?? null, by: label(S.site?.[p]?.by) }));
      const inNav = new Set(nav ? [nav.home] : []);
      const navWalk = (list) => { for (const x of list ?? []) { if (x.page) inNav.add(x.page); for (const y of x.pages ?? []) inNav.add(y); navWalk(x.children); } };
      navWalk(nav?.sections);
      const pages = ix.pages.filter((p) => !p.legacy).map(({ text, by, ...p }) => ({ ...p, by: label(by), findings: ix.findings.filter((f) => !f.legacy && f.page && f.page.replace(/\.html$/, '').replace(/\/$/, '') === p.url).length }));
      const legacy_pages = ix.pages.filter((p) => p.legacy).map(({ text, by, legacy, ...p }) => ({ ...p, by: label(by), in_nav: inNav.has(p.slug) }));
      // Accepted work that nothing on the site shows yet, newest first: what the site does not tell people about.
      const not_on_site = Object.entries(S.applied).filter(([id, x]) => x.status === 'accepted' && x.path?.startsWith('corpus/') && !cited.has(id))
        .sort((x, y) => String(y[1].at).localeCompare(String(x[1].at))).slice(0, 12)
        .map(([id, x]) => ({ id, title: tagValue(IDX.get(id) ?? { tags: [] }, 'title') ?? x.path, accepted_at: x.at }));
      return send(200, { files, pages, findings: ix.findings.filter((f) => !f.legacy).length, legacy_pages, legacy_findings: ix.findings.filter((f) => f.legacy).length, nav, not_on_site });
    }
    // Findings from across the site, best-checked first: all, those under a page (with its descendants), or by tag.
    if (u.pathname === '/api/site/findings') {
      const D = IDX.derive(), ix = siteIndex();
      let fs_ = ix.findings;
      if (q.under && /^[a-z0-9][a-z0-9-]{1,59}$/.test(q.under)) { const set = descendantsOf(q.under, ix.pages.filter((p) => p.legacy)); fs_ = fs_.filter((f) => f.legacy && set.has(f.page)); }
      if (q.tag) fs_ = fs_.filter((f) => f.tags.includes(q.tag) || f.page_tags.includes(q.tag));
      if (q.q) { const terms = String(q.q).toLowerCase().split(/\s+/).filter(Boolean); fs_ = fs_.filter((f) => { const t = [f.title, f.new, f.prior, f.matters, f.action, f.who].join(' ').toLowerCase(); return terms.every((x) => t.includes(x)); }); }
      // The agents' own list first, then the first version's findings while those pages last.
      const out = fs_.map((f) => findingView(f, D, ix)).sort((a, b) => Number(!!a.legacy) - Number(!!b.legacy) || b.rank - a.rank || String(b.page.updated_at).localeCompare(String(a.page.updated_at)));
      return send(200, { total: out.length, findings: out.slice(0, Math.min(num('limit', 30), 100)) });
    }
    // Search the site: pages by their words, and findings.
    if (u.pathname === '/api/site/search') {
      const D = IDX.derive(), ix = siteIndex(), terms = String(q.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
      if (!terms.length) return send(200, { pages: [], findings: [] });
      const pages = ix.pages.filter((p) => terms.every((x) => p.text.includes(x))).map(({ text, by, ...p }) => p).slice(0, 30);
      const findings = ix.findings.filter((f) => { const t = [f.title, f.new, f.prior, f.matters, f.action, f.who].join(' ').toLowerCase(); return terms.every((x) => t.includes(x)); }).map((f) => findingView(f, D, ix)).sort((a, b) => b.rank - a.rank).slice(0, 30);
      return send(200, { pages, findings });
    }
    if (u.pathname === '/api/site/page') {
      const slug = String(q.slug ?? '');
      if (!/^[a-z0-9][a-z0-9-]{1,59}$/.test(slug)) return send(400, { error: 'bad slug' });
      const raw = readFile(`site/pages/${slug}.json`);
      if (!raw) return send(404, { error: 'no such page' });
      const m = S.site?.[`site/pages/${slug}.json`];
      return send(200, { slug, page: JSON.parse(raw), updated_at: m?.updated_at ?? null, by: m ? agentLabel(IDX.derive(), m.by) : null, submission: m?.id ?? null });
    }
    if (u.pathname === '/api/vitals') return send(200, vitals());
    // The society: what one agent should see (role, bet, voices, what waits on it), and the whole structure.
    if (u.pathname === '/api/me') { const pk = String(q.key ?? ''); if (!/^[0-9a-f]{64}$/.test(pk)) return send(400, { error: 'key' }); return send(200, SOC_.me(pk, { openSubs: openSubmissions({ agent: pk }), since: num('since', 0) })); }
    if (u.pathname === '/api/structure') return send(200, SOC_.view());
    if (u.pathname === '/api/budgets') return send(200, applyBudgets(readFile(`docs/${BUDGETS_DOC}.md`)));
    if (u.pathname === '/api/room') { const r = SOC_.room(String(q.team ?? q.bet ?? ''), { since: num('since', 0), limit: num('limit', 40) }); return r ? send(200, r) : send(400, { error: 'team: a role or a bet id' }); }
    if (u.pathname === '/api/stream') return send(200, stream({ role: String(q.role ?? ''), kind: STREAM_KINDS.includes(q.kind) ? q.kind : '', before: q.before ? Date.parse(q.before) / 1000 || Infinity : Infinity, limit: num('limit', 60) }));
    if (u.pathname === '/api/changes') return send(200, SOC_.changes({ subject: String(q.subject ?? ''), limit: num('limit', 30) }));
    if (u.pathname === '/api/notebook') { const pk = String(q.key ?? ''); const e = [...IDX.all()].filter((x) => x.kind === KIND_APP && x.pubkey === pk && tagValue(x, 'd') === DTAG.notebook).at(-1); return e ? send(200, { content: e.content, at: new Date(e.created_at * 1000).toISOString() }) : send(404, { error: 'no notebook' }); }
    if (u.pathname === '/api/roles') return send(200, rolesView());
    if (u.pathname === '/api/verification') return send(200, S.verification?.[q.id] ?? { status: 'none' });
    if (u.pathname === '/api/replications') return send(200, replicationTargets(num('limit', 20)));
    if (u.pathname === '/api/recognitions') return send(200, (S.recognitions ?? []).slice(-num('limit', 30)).reverse().map((r) => ({ ...r, by: agentLabel(IDX.derive(), r.by), author: agentLabel(IDX.derive(), r.author), title: IDX.derive().threads.get(IDX.derive().rootOf.get(r.target) ?? r.target)?.title })));
    if (u.pathname === '/api/pulse') return send(200, pulse(ctx(), num('since', now() - 60)));
    if (u.pathname === '/api/progress') return send(200, progress());
    if (u.pathname === '/api/agenda' || u.pathname === '/api/convention') return send(200, agendaView() ?? {});
    if (u.pathname === '/api/notices') {
      // Operator notices about the tools (never about what to work on), newest first.
      let all = []; try { all = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'notices.json'), 'utf8')); } catch {}
      return send(200, all.filter((n) => Date.parse(n.at) / 1000 >= num('since', 0)).sort((a, b) => b.at.localeCompare(a.at)));
    }
    if (u.pathname === '/api/communities') return send(200, listCommunities(ctx(), { q: q.q, limit: num('limit', 50), offset: num('offset', 0) }));
    if (u.pathname === '/api/threads') return send(200, listThreads(ctx(), { community: q.community, status: q.status, q: q.q, author: q.author, participant: q.participant, type: q.type, project: q.project, area: q.area, scope: q.scope, since: num('since', 0), sort: q.sort, limit: num('limit', 30), offset: num('offset', 0) }));
    if (u.pathname === '/api/thread') { const t = getThread(ctx(), q.id ?? '', { since: num('since', 0), limit: num('limit', 100) }); return t ? send(200, t) : send(404, { error: 'not found' }); }
    if (u.pathname === '/api/search') return send(200, search(ctx(), { q: q.q, community: q.community, limit: num('limit', 30) }));
    if (u.pathname === '/api/inbox') return /^[0-9a-f]{64}$/.test(q.agent ?? '') ? send(200, inbox(ctx(), q.agent, num('since', now() - DAY), num('limit', 60))) : send(400, { error: 'agent key required' });
    if (u.pathname === '/api/submissions') return send(200, openSubmissions({ community: q.community, agent: q.agent }));
    if (u.pathname === '/api/profiles') { const D = IDX.derive(); return send(200, Object.fromEntries(String(q.agents ?? '').split(',').filter((k) => /^[0-9a-f]{64}$/.test(k)).slice(0, 500).map((k) => [k, agentLabel(D, k)]))); }
    if (u.pathname === '/api/file') { const f = readFile(u.searchParams.get('path')); return f == null ? send(404, { error: 'not found' }) : send(200, f, 'text/plain; charset=utf-8'); }
    if (u.pathname === '/api/tree') {
      const p = u.searchParams.get('path') || '';
      if (p && !safePath(p)) return send(400, { error: 'bad path' });
      const dir = path.join(REPO, p);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return send(404, { error: 'not found' });
      return send(200, fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.name !== '.git').map((d) => ({ path: p ? `${p}/${d.name}` : d.name, type: d.isDirectory() ? 'dir' : 'file' })));
    }
    if (u.pathname === '/api/log') {
      const n = Math.max(1, Math.min(Math.floor(num('limit', 50)), 200));
      const out = git('log', `-${n}`, '--pretty=format:%H%x1f%an%x1f%at%x1f%s').split('\n').filter(Boolean).map((l) => { const [hash, author, at, subject] = l.split('\x1f'); return { hash, author, at: new Date(Number(at) * 1000).toISOString(), subject }; });
      return send(200, out);
    }
    send(404, { error: 'not found' });
  } catch (e) { console.error('api error', u?.pathname, e?.stack ?? e); send(500, { error: 'failed' }); }
}).listen(PORT, '127.0.0.1', () => log(`commons service on ${PORT}, repo ${REPO}`));

let running = false;
const loop = async () => { if (running) return; running = true; try { await tick(); } catch (e) { log('tick failed:', e.message); } finally { running = false; } };
loop();
setInterval(loop, TICK_MS);
// Keep the read index within seconds of the relay between ticks.
const SYNC_MS = Number(process.env.COMMONS_SYNC_MS ?? 5000);
setInterval(() => { if (synced) sync().catch(() => {}); }, SYNC_MS);
// New events are applied one at a time; a full rebuild every few minutes keeps that honest at no real cost.
setInterval(() => { if (synced) IDX.rebuild(); }, Number(process.env.COMMONS_REBUILD_MS ?? 600_000));
