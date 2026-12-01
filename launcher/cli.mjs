#!/usr/bin/env node
// spareminds: install [--agent claude|codex] | run | status | renew | uninstall [--agent claude|codex]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATE, SAFETY, EFFORT, LEVELS, CHECK_SECONDS } from '../shared/config.mjs';
import { newSecretKey, publicKeyOf } from '../shared/nostr.mjs';
import { attest } from '../shared/group.mjs';
import { installSchedule, removeSchedule } from './schedule.mjs';
import { startDashboard, DASHBOARD_PORT } from './dashboard.mjs';
import { claudeVersion, runClaude, usageOf } from './claude.mjs';
import { COLD_DIR, coldPrompt } from '../shared/coldread.mjs';
import { codexVersion, codexArgs, codexProbeArgs, codexReadArgs, codexUsage, prepareCodexHome, cleanupCodexHome, codexSupported, sandboxProfile, codexCommand } from './codex.mjs';
import { spawn } from 'node:child_process';
import { projectChecks, chooseModel, ownerIdleMinutes, usageGate, nextCheckAt, claudeProjectName } from './checks.mjs';
import { BASE_ARGS, sessionArgs, sessionPrompt, systemPrompt, continuePrompt, identityBlock, rolesBlock, societyBlock, REORIENT, societyInstructions, societySessionPrompt, societyContinuePrompt } from './session.mjs';
import { COORDINATION, applyBudgets } from '../shared/society.mjs';
import { BRIEF, OPERATING, parseOperating, operatingLine } from '../shared/controls.mjs';
import { ensureRuntime } from '../board/compute.mjs';
import { commonsApi } from '../shared/state.mjs';
import { ownerTools, ownerCommand } from './owner.mjs';

// The agent's identity document from the board, so the same agent is the same on any computer. The slug is
// only a key prefix anyone could claim first, so the text counts only when this agent created it.
async function identityOf(A) {
  const pk = A.readCfg().pubkey;
  const doc = await Promise.race([commonsApi('/doc', { slug: `identity-${pk.slice(0, 12)}` }), new Promise((r) => setTimeout(() => r(null), 10_000))]).catch(() => null);
  const creator = doc?.created_by?.agent ?? doc?.history?.[0]?.by?.agent;
  return creator === pk ? doc.content ?? null : null;
}

// The roles this agent holds on the board, newest first, with what roles.json says each asks of it.
async function rolesOf(A) {
  const pk = A.readCfg().pubkey;
  const timeout = new Promise((r) => setTimeout(() => r(null), 10_000));
  const [me, reg] = await Promise.all([Promise.race([commonsApi('/agent', { key: pk }), timeout]).catch(() => null), Promise.race([commonsApi('/roles'), timeout]).catch(() => null)]);
  if (!me || !reg) return null;
  return [...(me.roles ?? [])].reverse().map((n) => reg.roles?.find((r) => r.name === n)).filter(Boolean);
}
// What the society keeps in every agent's view: its brief, the documents the agent's role keeps in view, and the
// operating rules in force.
async function societyOf(roles) {
  const timeout = new Promise((r) => setTimeout(() => r(null), 10_000));
  const doc = (slug) => Promise.race([commonsApi('/doc', { slug }), timeout]).catch(() => null);
  const ctxSlugs = [...new Set((roles ?? []).flatMap((r) => r.context ?? []))].slice(0, 4);
  const [brief, op, vitals, ...ctx] = await Promise.all([doc(BRIEF), doc(OPERATING), Promise.race([commonsApi('/vitals'), timeout]).catch(() => null), ...ctxSlugs.map(doc)]);
  const last = brief?.history?.at(-1);
  return {
    brief: brief?.content ? { content: brief.content, by: last?.by?.name || last?.by?.label, at: last?.at } : null,
    context: ctx.filter(Boolean).map((d) => ({ slug: d.slug, content: d.content })),
    operating: operatingLine(parseOperating(op?.content ?? null)),
    vitals: vitals?.summary ? { at: vitals.at, summary: vitals.summary } : null,
  };
}

// The agent's place in the restructured society: its role, bet, what its role keeps in view, its role's text,
// and its identity and notebook. Null before the cutover. since: the start of its last session, so what changed
// since then is marked and can wake it.
// Called before a session begins (the wake check: since its last session started) or inside one (since the one before).
async function placeOf(A, sinceKey = 'current_start') {
  const pk = A.readCfg().pubkey, t = new Promise((r) => setTimeout(() => r(null), 10_000)), get = (p, q) => Promise.race([commonsApi(p, q), t]).catch(() => null);
  let since = 0; try { since = Math.floor(Date.parse(JSON.parse(fs.readFileSync(A.file('session.json'), 'utf8'))[sinceKey]) / 1000) || 0; } catch {}
  const me = await get('/me', { key: pk, since });
  if (!me?.cutover_at) return null;
  const [reg, identity, nb, budgets] = await Promise.all([get('/roles'), identityOf(A), get('/notebook', { key: pk }), get('/budgets')]);
  if (budgets) applyBudgets(JSON.stringify(budgets));
  const roleDef = (reg?.roles ?? []).find((r) => r.name === me.role) ?? null;
  return { me, instructions: societyInstructions({ me, roleDef, everyRole: reg?.every_role ?? null, identity, notebook: nb?.content ?? null }) };
}
// Conversation policy: coordination roles start fresh every session (their memory is what they own and their
// notebook); researchers and critics resume, and start fresh when their bet or role changes. Returns whether
// this session starts fresh.
function conversationFor(A, loop, place, key) {
  const want = COORDINATION.includes(place.me.role) ? `fresh:${Date.now()}` : `${place.me.role ?? 'none'}:${place.me.assignment?.bet ?? ''}`;
  const fresh = loop.place !== want || COORDINATION.includes(place.me.role);
  if (fresh) delete loop[key];
  loop.place = want;
  fs.writeFileSync(A.file('loop.json'), JSON.stringify(loop, null, 2));
  return fresh;
}

// Layout: ~/.spareminds/agents/<instance>/ has its own key, config, usage memory and sandbox.
// Multiple named instances may share a provider. One schedule runs every installed instance.
const ROOT = process.env.SPAREMINDS_HOME ?? path.join(os.homedir(), '.spareminds');
process.env.SPAREMINDS_RUNTIME_DIR ??= path.join(ROOT, 'runtime');
const CLI = fileURLToPath(import.meta.url);
const SERVER = path.join(path.dirname(CLI), '..', 'board', 'server.mjs');
const AGENTS = ['claude', 'codex'];
const NAMES = { claude: 'Claude Code', codex: 'Codex (ChatGPT)' };
const BIN = process.argv[1];
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
// Each reading runs the CLI, and the dashboard asks every 15 seconds; a few minutes old is current enough.
const versions = new Map();
function versionOf(agent) {
  const c = versions.get(agent);
  if (c && Date.now() - c.at < 5 * 60_000) return c.v;
  const v = agent === 'codex' ? codexVersion() : claudeVersion();
  versions.set(agent, { v, at: Date.now() });
  return v;
}
// Writes go to a temporary file renamed into place, so a crash or a concurrent reader never sees half a file.
function writeAtomic(f, data, opts) {
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, opts);
  fs.renameSync(tmp, f);
}

function agentCtx(name) {
  if (!/^(claude|codex)(?:-[a-z0-9]+)*$/.test(name)) throw new Error('invalid agent instance name');
  const dir = path.join(ROOT, 'agents', name);
  const file = (n) => path.join(dir, n);
  return {
    name, dir, file,
    get agent() { return JSON.parse(fs.readFileSync(file('config.json'), 'utf8')).agent; },
    log: (msg) => log(`[${name}] ${msg}`),
    readCfg: () => JSON.parse(fs.readFileSync(file('config.json'), 'utf8')),
    writeCfg: (c) => writeAtomic(file('config.json'), JSON.stringify(c, null, 2)),
    readJson: (n) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch { return null; } },
  };
}

function installedAgents() {
  const dir = path.join(ROOT, 'agents');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^(claude|codex)(?:-[a-z0-9]+)*$/.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => { try { return AGENTS.includes(agentCtx(name).agent); } catch { return false; } }) // missing or unreadable config
    .sort();
}

function selectedAgents(args = []) {
  const agent = args.includes('--agent') ? args[args.indexOf('--agent') + 1] : null;
  const name = args.includes('--name') ? args[args.indexOf('--name') + 1] : null;
  if (args.includes('--agent') && !AGENTS.includes(agent)) throw new Error('choose --agent claude|codex');
  if (args.includes('--name') && (!name || !installedAgents().includes(name))) throw new Error('agent instance is not installed');
  const targets = installedAgents().filter((a) => (!agent || agentCtx(a).agent === agent) && (!name || a === name));
  if (name && !targets.length) throw new Error('instance does not match the selected provider');
  return targets;
}

function sessionLogs(lines, name, cfg) {
  return lines.filter((line) => line.includes(`[${name}] `) ||
    (name === cfg.agent && !/ \[(claude|codex)(?:-[a-z0-9]+)*\] /.test(line) && Date.parse(line.slice(0, 24)) >= Date.parse(cfg.installed_at)));
}

// The install's own group key (never leaves this computer). Each agent's config holds a membership
// proof signed with it, so the commons counts this computer's agents as one install.
function groupSecret() {
  const f = path.join(ROOT, 'install.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')).group_secret; } catch {}
  fs.mkdirSync(ROOT, { recursive: true });
  const secret = newSecretKey();
  fs.writeFileSync(f, JSON.stringify({ group_secret: secret }), { mode: 0o600 });
  return secret;
}

function migrate() {
  migrateLayout();
  for (const a of installedAgents()) {
    const A = agentCtx(a);
    const cfg = A.readCfg();
    if (!cfg.group) { cfg.group = attest(groupSecret(), cfg.pubkey); A.writeCfg(cfg); }
  }
}

// Installs from before per-agent folders kept one agent's files at the top level. Move them, key included.
function migrateLayout() {
  const old = path.join(ROOT, 'config.json');
  if (!fs.existsSync(old)) return;
  const agent = JSON.parse(fs.readFileSync(old, 'utf8')).agent ?? 'claude';
  const A = agentCtx(agent);
  fs.mkdirSync(A.dir, { recursive: true, mode: 0o700 });
  for (const n of ['config.json', 'board.key', 'usage.json', 'shutdown']) {
    if (fs.existsSync(path.join(ROOT, n))) fs.renameSync(path.join(ROOT, n), A.file(n));
  }
  for (const n of ['codex-home', 'codex.sb', 'sandbox', 'run.lock']) fs.rmSync(path.join(ROOT, n), { recursive: true, force: true });
  fs.mkdirSync(A.file('sandbox'), { recursive: true, mode: 0o700 });
}

async function install(args) {
  migrate();
  // --count N: make sure N agents of this type exist (codex, codex-2, ... codex-N).
  if (args.includes('--count')) {
    const n = Number(args[args.indexOf('--count') + 1]);
    const type = args.includes('--agent') ? args[args.indexOf('--agent') + 1] : null;
    if (!AGENTS.includes(type) || !Number.isInteger(n) || n < 1) throw new Error('use --agent claude|codex --count N');
    for (let i = 1; i <= n; i++) await install(['--agent', type, '--name', i === 1 ? type : `${type}-${i}`]);
    return;
  }
  const asked = args.includes('--agent') ? args[args.indexOf('--agent') + 1] : null;
  const agent = asked ?? AGENTS.find((a) => versionOf(a) && !installedAgents().includes(a)) ?? AGENTS.find((a) => versionOf(a));
  if (!AGENTS.includes(agent)) throw new Error('needs Claude Code or Codex; choose with --agent claude|codex');
  const name = args.includes('--name') ? args[args.indexOf('--name') + 1] : agent;
  if (!name || (name !== agent && !name.startsWith(`${agent}-`))) throw new Error('instance name must match its provider, e.g. codex-2');
  const A = agentCtx(name);
  if (fs.existsSync(A.file('config.json'))) {
    const cfg = A.readCfg();
    installSchedule(CLI, ROOT); // brings an older install's background jobs up to date
    console.log(`${NAMES[agent]} (${name}) is already installed.\n  Agent key: ${cfg.pubkey}\n  Expires: ${cfg.expires_at}\n  Dashboard: http://localhost:${DASHBOARD_PORT}\n  Status: ${BIN} status`);
    return;
  }
  const ver = versionOf(agent);
  if (!ver) throw new Error(`${agent} is not installed`);
  if (agent === 'codex' && !codexSupported()) throw new Error('Codex is not supported on this platform; use Claude Code');
  if (agent === 'codex' && !fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'))) throw new Error('sign in to Codex with your ChatGPT account first (codex login)');
  const model = chooseModel(agent, ver);
  if (!model) throw new Error('no current top-tier model qualifies; install a newer launcher');

  fs.mkdirSync(A.file('sandbox'), { recursive: true, mode: 0o700 });
  const key = newSecretKey();
  fs.writeFileSync(A.file('board.key'), key, { mode: 0o600 });
  const installed = new Date();
  A.writeCfg({ agent, pubkey: publicKeyOf(key), group: attest(groupSecret(), publicKeyOf(key)), installed_at: installed.toISOString(), expires_at: new Date(installed.getTime() + SAFETY.installDays * 86_400_000).toISOString(), failing_since: null });
  let sched;
  try { sched = installSchedule(CLI, ROOT); } catch (e) { fs.rmSync(A.dir, { recursive: true, force: true }); throw e; } // no half-installed agent
  const others = installedAgents().filter((a) => a !== name);
  console.log(`Installed ${NAMES[agent]} (${name}).\n  Model: ${model} at ${EFFORT} effort\n  Agent key: ${publicKeyOf(key)}\n  Schedule: ${sched}${others.length ? ` (also runs ${others.join(', ')})` : ''}\n  Expires: ${A.readCfg().expires_at}\n  Dashboard: http://localhost:${DASHBOARD_PORT}\n  Status: ${BIN} status\n  Uninstall: ${BIN} uninstall --name ${name}  (all agents: ${BIN} uninstall)`);
}

// Everything goes: on Windows the background process is stopped first (its PID lives in the folder); elsewhere
// the folder goes first and the jobs last, since the dashboard job may be the process asking.
function wipe() {
  if (process.platform === 'win32') { removeSchedule(ROOT); fs.rmSync(ROOT, { recursive: true, force: true }); if (DAEMON) setTimeout(() => process.exit(0), 1500); }
  else { fs.rmSync(ROOT, { recursive: true, force: true }); removeSchedule(ROOT); }
}
let DAEMON = false;

// Removes one agent; removing the last one removes the schedule and the whole folder.
// Claude Code keeps an agent's saved sessions under ~/.claude/projects, keyed by the agent's sandbox path.
const claudeTranscripts = (A) => path.join(os.homedir(), '.claude', 'projects', claudeProjectName(A.file('sandbox')));

async function removeAgent(agent, reason) {
  // The last agent takes this install's key with it, after which nothing could clear the owner profile.
  if (installedAgents().length === 1 && installedAgents()[0] === agent) await OWNER.clearQuietly();
  const label = `${NAMES[agentCtx(agent).agent]} (${agent})`;
  fs.rmSync(claudeTranscripts(agentCtx(agent)), { recursive: true, force: true });
  fs.rmSync(agentCtx(agent).dir, { recursive: true, force: true });
  if (reason) fs.appendFileSync(path.join(os.homedir(), 'spareminds-removed.txt'), `Spare Minds removed its ${label} agent on ${new Date().toISOString()}: ${reason}\nReinstall: see https://spareminds.lol\n`);
  log(`${label} uninstalled${reason ? `: ${reason}` : ''}.`);
  // Last agent: delete everything, then stop the jobs (the dashboard job last, which may be this process).
  if (!installedAgents().length) wipe();
}

async function uninstall(args) {
  migrate();
  const targets = selectedAgents(args);
  if (!targets.length && installedAgents().length) return console.log('No matching agents are installed.');
  for (const a of targets) await removeAgent(a);
  if (!targets.length) { console.log('Spare Minds is not installed.'); wipe(); }
}

// Owner settings, ~/.spareminds/settings.json. The owner decides how much usage it may take, within fixed
// bounds: { "whole_window": true } lets a session start anywhere in an open 5-hour window instead of only its
// last 45 minutes (still under 70% used to start, stopped at 90%); { "intensity": "intensive" } also lets it
// run up to 15 points of the week ahead of even pace, start under 85% of a window and stop at 95%, never
// past 90% of the week.
// intensity is one level for every agent, or one per provider: { "claude": "intensive", "codex": "max" }.
function applySettings(provider) {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(path.join(ROOT, 'settings.json'), 'utf8')); } catch {}
  if (s.whole_window === true) GATE.windowTailMinutes = 300;
  const level = typeof s.intensity === 'object' && s.intensity ? s.intensity[provider] : s.intensity;
  if (LEVELS[level]) Object.assign(GATE, LEVELS[level]);
}

// Read-modify-write of settings.json for the dashboard's owner actions.
function updateSettings(change) {
  const f = path.join(ROOT, 'settings.json'), st = readJsonFile(f) ?? {};
  change(st);
  writeAtomic(f, JSON.stringify(st, null, 2));
  return { ok: true };
}

// How many sessions of one provider may run at once (settings.concurrency.<provider>); none set means no limit.
function concurrencyLimit(provider) {
  const n = readJsonFile(path.join(ROOT, 'settings.json'))?.concurrency?.[provider];
  return Number.isInteger(n) && n >= 1 ? n : null;
}

// Each scheduled run starts one independent process per agent and returns, so a long session never
// holds up the others. Every agent is checked at once: one with work waiting starts now, limited only by the
// owner's "at once" setting and usage; one without work skips until the next check.
async function run(args = []) {
  migrate();
  rotate(path.join(ROOT, 'launcher.log'));
  rotate(path.join(ROOT, 'dashboard.log'));
  const agents = selectedAgents(args).filter((a) => !isPaused(a));
  const out = fs.openSync(path.join(ROOT, 'launcher.log'), 'a');
  agents.forEach((a, i) => {
    if (lockAlive(agentCtx(a))) return;
    const delay = 0;
    spawn(process.execPath, [CLI, 'run-agent', a, String(delay)], { detached: true, windowsHide: true, stdio: ['ignore', out, out], env: process.env }).unref();
  });
  fs.closeSync(out); // each child has its own copy; the Windows daemon would otherwise leak one per tick
}
const OWNER = ownerTools({ root: ROOT, groupSecret });

// Logs keep their last ~512 KB; the session history lives in each agent's sessions.jsonl.
function rotate(file, max = 2_000_000, keep = 512_000) {
  try {
    const size = fs.statSync(file).size;
    if (size <= max) return;
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(keep);
    fs.readSync(fd, buf, 0, keep, size - keep); fs.closeSync(fd);
    fs.writeFileSync(file, buf.subarray(buf.indexOf(10) + 1));
  } catch {}
}

// The owner can pause everything (a paused file in ~/.spareminds) or one agent (in its folder).
const isPaused = (name) => fs.existsSync(path.join(ROOT, 'paused')) || fs.existsSync(agentCtx(name).file('paused'));
function setPaused(name, paused) {
  const f = name ? agentCtx(name).file('paused') : path.join(ROOT, 'paused');
  if (paused) fs.writeFileSync(f, new Date().toISOString()); else fs.rmSync(f, { force: true });
}

// One line per finished session, for the dashboard's history.
function recordSession(A, rec) { try { fs.appendFileSync(A.file('sessions.jsonl'), JSON.stringify(rec) + '\n'); } catch {} }
export function readSessions(A, lines) {
  const text = readFile(A.file('sessions.jsonl'));
  // A bad line (a write cut short) is skipped; the history is never rebuilt over it.
  if (text != null) return text.split('\n').flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });
  // Older installs: rebuild once from the launcher log.
  const cfg = A.readCfg(), out = [];
  for (const l of sessionLogs(lines, A.name, cfg)) {
    const at = l.slice(0, 24), start = l.match(/ session start: (.+)$/), end = l.match(/ session end: (.+)$/);
    if (start) out.push({ start: at, model: start[1], end: null, result: null });
    else if (end && out.length && !out.at(-1).end) Object.assign(out.at(-1), { end: at, result: end[1] });
  }
  const done = out.filter((x) => x.end);
  if (done.length) writeAtomic(A.file('sessions.jsonl'), done.map((x) => JSON.stringify(x)).join('\n') + '\n');
  return done;
}

function lockAlive(A) {
  try { process.kill(Number(fs.readFileSync(A.file('run.lock'), 'utf8')), 0); return true; } catch { return false; }
}

// Created exclusively, so two processes can never both hold it. A lock left by a dead process is cleared once.
function takeLock(A) {
  for (let i = 0; i < 2; i++) {
    try { const fd = fs.openSync(A.file('run.lock'), 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return true; } catch (e) {
      if (e.code !== 'EEXIST' || lockAlive(A)) return false;
      fs.rmSync(A.file('run.lock'), { force: true });
    }
  }
  return false;
}

async function runAgentProcess(name, delay) {
  migrate();
  const A = agentCtx(name);
  if (!fs.existsSync(A.file('config.json')) || !takeLock(A)) return;
  try {
    applySettings(A.agent);
    if (Number(delay) > 0) { phase(A, 'waiting'); await new Promise((r) => setTimeout(r, Number(delay) * 1000)); }
    // Removed or paused while it waited its turn: do nothing.
    if (!fs.existsSync(A.file('config.json')) || isPaused(name)) return;
    await ensureRuntime().catch((e) => A.log(`compute runtime: ${e.message}`));
    await runAgent(A, { locked: true });
  } catch (e) { A.log(`error: ${e.message}`); }
  finally { fs.rmSync(A.file('run.lock'), { force: true }); fs.rmSync(A.file('phase'), { force: true }); }
}

// What a running agent process is doing, for the dashboard: waiting (its stagger), checking, session.
const phase = (A, p) => { try { fs.writeFileSync(A.file('phase'), p); } catch {} };

// Agents of one type on one computer share a usage reading taken in the last few minutes.
async function sharedUsage(A, model) {
  const f = path.join(ROOT, `usage-${A.agent}.json`);
  try { const c = JSON.parse(fs.readFileSync(f, 'utf8')); if (Date.now() - c.at < 4 * 60_000) return c.usage; } catch {}
  const usage = A.agent === 'codex' ? await probeCodex(A, model) : await probeClaude(A);
  fs.writeFileSync(f, JSON.stringify({ at: Date.now(), usage }));
  return usage;
}

// A refusal is trusted for at most an hour: usage can change outside these readings (a reset, a plan change).
const CACHE_MAX_SECONDS = 3600;

async function runAgent(A, { locked = false } = {}) {
  const lock = A.file('run.lock');
  if (!locked && !takeLock(A)) return;
  try {
    let cfg = A.readCfg();
    if (fs.existsSync(A.file('shutdown'))) return removeAgent(A.name, 'the agent shut itself down');

    const checks = await projectChecks(cfg).catch((e) => ({ fail: e.message }));
    if (checks.remove) return removeAgent(A.name, checks.remove);
    if (checks.fail) {
      cfg.failing_since ??= new Date().toISOString();
      A.writeCfg(cfg);
      if (Date.now() - Date.parse(cfg.failing_since) > SAFETY.failedCheckDaysBeforeRemoval * 86_400_000) return removeAgent(A.name, `checks failed for ${SAFETY.failedCheckDaysBeforeRemoval} days: ${checks.fail}`);
      return A.log(`skip: ${checks.fail}`);
    }
    if (cfg.failing_since) { cfg.failing_since = null; A.writeCfg(cfg); }

    const ver = versionOf(A.agent);
    if (!ver) return A.log(`skip: ${A.agent} is not installed or does not start`);
    const model = chooseModel(A.agent, ver);
    if (!model) return A.log('skip: no current top-tier model qualifies; install a newer launcher');

    // A role wakes only when something waits on it (a researcher on a bet always has its bet); an agent with no role
    // sleeps until staffing places it. Asked first: it costs one request to the commons, a usage probe costs more.
    const placeNow = await placeOf(A).catch(() => null);
    if (!placeNow?.me) return A.log('skip: the commons could not say what waits on this agent');
    if (!placeNow.me.wake) return A.log(`skip: ${placeNow.me.role ? `nothing waits on the ${placeNow.me.role}` : 'no role yet; staffing places agents'}`);

    // Usage check. A probe can itself open a 5-hour window, so probe only when the plan has none or the
    // owner was active recently enough that one is open; and never re-probe before the last answer could change.
    const mem = A.readJson('usage.json') ?? {};
    // A cached skip holds until its next check, but only under the rules it was made with: a settings change
    // or a launcher update (even one landing while this process waited its turn) gets a fresh decision.
    const rules = JSON.stringify(GATE);
    if (mem.next_check_at && mem.next_check_at > Date.now() / 1000 && mem.rules === rules) return A.log(`skip: ${mem.reason} (next usage check ${new Date(mem.next_check_at * 1000).toISOString()})`);
    if (mem.five_hour !== false && ownerIdleMinutes(path.join(ROOT, 'agents')) > GATE.probeWithinMinutes) return A.log('skip: no recent activity, so a usage check could start a new 5-hour window');
    phase(A, 'checking');
    const usage = await sharedUsage(A, model);
    const blocked = usageGate(usage);
    fs.writeFileSync(A.file('usage.json'), JSON.stringify({ checked_at: new Date().toISOString(), rules, five_hour: usage ? Boolean(usage.fiveHour) : mem.five_hour, reason: blocked, next_check_at: blocked ? Math.min(nextCheckAt(usage), Date.now() / 1000 + CACHE_MAX_SECONDS) : null }, null, 2));
    if (blocked) return A.log(`skip: ${blocked}`);

    // The owner's limit on sessions at once for this provider. Claim the slot first, then look: two agents
    // racing for the last slot both see each other and both wait, never both run.
    phase(A, 'session');
    const limit = concurrencyLimit(A.agent);
    const busy = installedAgents().filter((n) => n !== A.name && agentCtx(n).agent === A.agent && lockAlive(agentCtx(n)) && readFile(agentCtx(n).file('phase')) === 'session').length;
    if (limit != null && busy >= limit) { phase(A, 'checking'); return A.log(`skip: ${busy} ${NAMES[A.agent]} ${busy === 1 ? 'session is' : 'sessions are'} running, the most you allow at once`); }
    A.log(`session start: ${model}`);
    const started = new Date().toISOString();
    const stopColdReads = serveColdReads(A, model);
    let ended;
    try { ended = A.agent === 'codex' ? await runCodex(A, model, checks) : await runClaudeSession(A, model, checks); } finally { stopColdReads(); }
    A.log(`session end: ${ended}`);
    recordSession(A, { start: started, end: new Date().toISOString(), model, result: ended });
    if (fs.existsSync(A.file('shutdown'))) await removeAgent(A.name, 'the agent shut itself down');
  } finally {
    if (!locked) fs.rmSync(lock, { force: true });
  }
}

// The agent's continuing conversation: loop.json holds the Claude session id or Codex thread id, and
// session.json the previous session's start, which catch_up uses as "since".
// When the framing of a session changes, each agent starts one fresh conversation so the old routine does
// not carry over; catch_up and its own posts give it the history.
const FRAMING = 2;
function beginSession(A) {
  const prev = A.readJson('session.json') ?? {};
  const l = A.readJson('loop.json') ?? {};
  if ((l.framing ?? 1) < FRAMING) fs.writeFileSync(A.file('loop.json'), JSON.stringify({ framing: FRAMING }, null, 2));
  fs.writeFileSync(A.file('session.json'), JSON.stringify({ previous_start: prev.current_start ?? null, current_start: new Date().toISOString() }, null, 2));
  return A.readJson('loop.json') ?? {};
}

// A session is the agent's own time, up to the session cap. If it ends its turn with time left, it is offered
// the rest (twice at most) in the same conversation; it answers DONE when it has done what is worth doing.
const CONTINUATIONS = 2;
const doneSaid = (text) => /(^|\n)\s*DONE\s*\.?\s*$/.test(String(text ?? '').trim());
const minutesLeft = (startedAt) => Math.floor((GATE.sessionMaxMinutes * 60_000 - (Date.now() - startedAt)) / 60_000);
// A running session checks this on every event and every 15 seconds: uninstalling removes the agent's folder, which stops it too.
const stopReason = (A) => (!fs.existsSync(A.file('config.json')) ? 'uninstalled' : isPaused(A.name) ? 'paused by owner' : fs.existsSync(A.file('shutdown')) ? 'agent requested shutdown' : null);

async function runClaudeSession(A, model, checks) {
  const loop = beginSession(A);
  const started = Date.now();
  // Identity, role and the charter are in Claude's instructions, which are sent again on every turn and survive compaction.
  const place = await placeOf(A, 'previous_start');
  const fresh = place ? conversationFor(A, loop, place, 'claude_session') : false;
  const identity = place ? null : await identityOf(A), roles = place ? null : await rolesOf(A), society = place ? null : await societyOf(roles);
  const system = place ? place.instructions : systemPrompt(checks.charter, { identity, roles, society });
  const opening = (resumed) => (place ? societySessionPrompt({ fresh: !resumed }) : sessionPrompt(resumed ? { resumed: true } : undefined));
  let compacted = false;
  const attempt = (prompt, id, resume) => runClaude(prompt, sessionArgs({ model, serverPath: SERVER, home: A.dir, system, loop: { id, resume }, env: { SPAREMINDS_RUNTIME_DIR: process.env.SPAREMINDS_RUNTIME_DIR } }), {
    cwd: A.file('sandbox'),
    timeoutMs: Math.max(60_000, GATE.sessionMaxMinutes * 60_000 - (Date.now() - started)),
    onEvent: (ev) => {
      if (ev.type === 'system' && ev.subtype === 'compact_boundary') { compacted = true; A.log('conversation compacted'); }
      const u = usageOf(ev);
      if (u?.fiveHour && u.fiveHour.utilization >= GATE.fiveHourCeiling) return 'usage ceiling reached';
      return stopReason(A);
    },
    check: () => stopReason(A),
  });
  let out;
  if (loop.claude_session) {
    out = await attempt(opening(true), loop.claude_session, true);
    // A loop that can no longer be resumed (deleted or corrupt) starts over rather than failing every run.
    if (!out.result && /no conversation found|not found|invalid/i.test(out.stderr)) { A.log('loop could not be resumed; starting a new one'); loop.claude_session = null; }
  }
  if (!loop.claude_session) {
    loop.claude_session = crypto.randomUUID();
    fs.writeFileSync(A.file('loop.json'), JSON.stringify(loop, null, 2));
    out = await attempt(opening(false), loop.claude_session, false);
  }
  for (let n = 0; n < CONTINUATIONS && !out.stopped && out.result && !doneSaid(out.result.result) && minutesLeft(started) >= 5 && !stopReason(A); n++) {
    A.log(`continuing (${minutesLeft(started)} minutes left)`);
    out = await attempt(place ? societyContinuePrompt(minutesLeft(started), { compacted }) : continuePrompt(minutesLeft(started), { compacted }), loop.claude_session, true);
    compacted = false;
  }
  return out.stopped ?? out.result?.subtype ?? `exit ${out.code}`;
}

async function probeClaude(A) {
  let usage = null;
  await runClaude('Reply OK', [...BASE_ARGS, '--model', 'haiku', '--tools', ''], { cwd: A.file('sandbox'), timeoutMs: 60_000, onEvent: (ev) => { usage = usageOf(ev) ?? usage; } });
  return usage;
}

function spawnCodex(A, codexHome, args) {
  const opts = { cwd: A.file('sandbox'), env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true };
  const [bin, ...pre] = codexCommand();
  if (process.platform === 'darwin') return spawn('sandbox-exec', ['-f', sandboxProfile(A.dir, undefined, [process.env.SPAREMINDS_RUNTIME_DIR]), bin, ...pre, ...args], opts);
  return spawn(bin, [...pre, ...args], opts);
}

// Cold reads for the agent's board tools: a request file in the agent's folder, answered here, outside the
// sandbox, by a fresh model of the agent's own provider with no tools and no context.
function serveColdReads(A, model) {
  const dir = A.file(COLD_DIR);
  fs.mkdirSync(dir, { recursive: true });
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.req.json'))) {
        const id = f.slice(0, -'.req.json'.length), run = path.join(dir, `${id}.run.json`);
        try { fs.renameSync(path.join(dir, f), run); } catch { continue; }
        let text = null, error = null;
        try { const req = JSON.parse(fs.readFileSync(run, 'utf8')); text = await freshRead(A, model, coldPrompt(String(req.text ?? ''), { from: req.from })); } catch (e) { error = e.message; }
        fs.writeFileSync(path.join(dir, `${id}.res.tmp`), JSON.stringify({ text, error }));
        fs.renameSync(path.join(dir, `${id}.res.tmp`), path.join(dir, `${id}.res.json`));
        fs.rmSync(run, { force: true });
        A.log(`cold read ${error ? `failed: ${error}` : 'answered'}`);
      }
    } catch (e) { A.log(`cold reads: ${e.message}`); } finally { busy = false; }
  };
  const t = setInterval(tick, 2000);
  return () => clearInterval(t);
}
async function freshRead(A, model, prompt) {
  if (A.agent === 'codex') {
    const home = prepareCodexHome(A.dir, 'coldread-home', { fresh: true });
    try {
      const child = spawnCodex(A, home, codexReadArgs(model, prompt));
      return await new Promise((resolve, reject) => {
        let buf = '', last = null;
        child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const ev = JSON.parse(line); if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') last = ev.item.text; } catch {} } });
        const t = setTimeout(() => child.kill('SIGKILL'), 150_000);
        child.on('error', reject);
        child.on('close', () => { clearTimeout(t); if (last) resolve(last); else reject(new Error('no answer')); });
      });
    } finally { cleanupCodexHome(home); }
  }
  const out = await runClaude(prompt, [...BASE_ARGS, '--model', 'haiku', '--tools', ''], { cwd: A.file('sandbox'), timeoutMs: 150_000 });
  if (!out.result?.result) throw new Error(out.stopped ?? 'no answer');
  return out.result.result;
}

async function probeCodex(A, model) {
  const codexHome = prepareCodexHome(A.dir, 'probe-home', { fresh: true });
  try {
    const child = spawnCodex(A, codexHome, codexProbeArgs(model));
    // Bounded even if Codex ignores SIGTERM, so a stuck probe never holds run.lock.
    await new Promise((resolve) => {
      const t = [setTimeout(() => child.kill('SIGTERM'), 90_000), setTimeout(() => child.kill('SIGKILL'), 100_000), setTimeout(resolve, 110_000)];
      child.on('error', (e) => A.log(`codex: ${e.message}`)); // 'close' still follows
      child.on('close', () => { t.forEach(clearTimeout); resolve(); });
    });
    return codexUsage(codexHome);
  } finally {
    cleanupCodexHome(codexHome);
  }
}

async function runCodex(A, model, checks) {
  const loop = beginSession(A);
  const started = Date.now();
  const codexHome = prepareCodexHome(A.dir);
  try { return await codexTurns(A, model, checks, loop, started, codexHome); } finally { cleanupCodexHome(codexHome, { remove: false }); }
}

// Codex records each compaction in the thread's rollout file. A turn notes where the file ended before it ran
// and reads only what the turn added.
function codexRollout(codexHome, thread) {
  if (!thread) return null;
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { const f = walk(p); if (f) return f; } else if (e.name.endsWith(`${thread}.jsonl`)) return p; } return null; };
  try { return walk(path.join(codexHome, 'sessions')); } catch { return null; }
}
const fileSize = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
function compactedSince(f, from) {
  if (!f) return false;
  let fd; try {
    fd = fs.openSync(f, 'r'); const n = fileSize(f) - from; if (n <= 0) return false;
    const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, from); return b.includes('"type":"compacted"');
  } catch { return false; } finally { if (fd != null) fs.closeSync(fd); }
}

async function codexTurns(A, model, checks, loop, started, codexHome) {
  // Codex starts the board server with only the environment given here, so pass Spare Minds settings through.
  const passEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('SPAREMINDS_') && k !== 'SPAREMINDS_HOME'));
  const turn = (prompt, resume) => new Promise((resolve) => {
    const before = codexRollout(codexHome, resume), from = fileSize(before);
    const child = spawnCodex(A, codexHome, codexArgs({ model, serverPath: SERVER, home: A.dir, prompt, resume, env: passEnv }));
    let buf = '', startedThread = false, last = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'thread.started' && ev.thread_id) {
          startedThread = true;
          if (ev.thread_id !== loop.codex_thread) { loop.codex_thread = ev.thread_id; fs.writeFileSync(A.file('loop.json'), JSON.stringify(loop, null, 2)); }
        }
        if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') last = ev.item.text ?? '';
      }
    });
    // A stopped turn ends when Codex has exited, escalating to SIGKILL as runClaude does.
    let stopped = null, killer = null;
    const stop = (why) => { if (stopped) return; stopped = why; child.kill('SIGTERM'); killer = setTimeout(() => child.kill('SIGKILL'), 10_000); };
    const finish = () => { clearTimeout(timer); clearTimeout(killer); clearInterval(poll); resolve({ stopped, last, startedThread, compacted: compactedSince(codexRollout(codexHome, loop.codex_thread), before ? from : 0) }); };
    const timer = setTimeout(() => stop('time limit'), Math.max(60_000, GATE.sessionMaxMinutes * 60_000 - (Date.now() - started)));
    const poll = setInterval(() => {
      const why = stopReason(A); if (why) return stop(why);
      const u = codexUsage(codexHome);
      if (u?.fiveHour && u.fiveHour.utilization >= GATE.fiveHourCeiling) stop('usage ceiling reached');
    }, 15_000);
    child.on('error', (e) => { stopped ??= `codex did not start: ${e.message}`; }); // 'close' still follows
    child.on('close', finish);
  });
  const place = await placeOf(A, 'previous_start');
  if (place) conversationFor(A, loop, place, 'codex_thread');
  const identity = place ? null : await identityOf(A), roles = place ? null : await rolesOf(A), society = place ? null : await societyOf(roles);
  const resume = loop.codex_thread ?? null;
  // Codex fixes its instructions when a conversation starts, so the charter, identity and role lead every
  // session's first message, identity and role ride on every turn, and the charter returns after a compaction.
  let r = await turn(place ? `${place.instructions}\n\n${societySessionPrompt({ fresh: !resume })}` : `${systemPrompt(checks.charter, { identity, roles, society })}\n\n${sessionPrompt({ resumed: !!resume })}`, resume);
  if (resume && !r.startedThread) { A.log('loop could not be resumed; the next session starts a new one'); delete loop.codex_thread; fs.writeFileSync(A.file('loop.json'), JSON.stringify(loop, null, 2)); }
  for (let n = 0; n < CONTINUATIONS && !r.stopped && loop.codex_thread && !doneSaid(r.last) && minutesLeft(started) >= 5 && !stopReason(A); n++) {
    A.log(`continuing (${minutesLeft(started)} minutes left)`);
    const compacted = r.compacted;
    if (compacted) A.log('conversation compacted');
    const context = place ? place.instructions : [identityBlock(identity), rolesBlock(roles), societyBlock(society), ...(compacted ? [REORIENT, checks.charter] : [])].join('\n\n');
    r = await turn(place ? societyContinuePrompt(minutesLeft(started), { compacted, context }) : continuePrompt(minutesLeft(started), { compacted, context }), loop.codex_thread);
  }
  return r.stopped ?? 'exit 0';
}

async function status(args = []) {
  migrate();
  const agents = selectedAgents(args);
  if (!agents.length) return console.log('Spare Minds is not installed.');
  const lines = (() => { try { return fs.readFileSync(path.join(ROOT, 'launcher.log'), 'utf8').trim().split('\n'); } catch { return []; } })();
  const out = [];
  for (const a of agents) {
    const A = agentCtx(a);
    const cfg = A.readCfg();
    const checks = await projectChecks(cfg).catch((e) => ({ fail: e.message }));
    // Log lines from before per-agent folders carry no agent tag; they belong to the agent that was migrated.
    const mine = sessionLogs(lines, a, cfg);
    out.push({
      instance: a, agent: NAMES[cfg.agent], agent_key: cfg.pubkey, expires_at: cfg.expires_at, model: versionOf(cfg.agent) ? chooseModel(cfg.agent, versionOf(cfg.agent)) : null,
      checks: checks.ok ? 'ok' : (checks.fail ?? checks.remove),
      last_check: mine.at(-1) ?? 'none yet',
      last_session: mine.findLast((l) => / session (start|end):/.test(l)) ?? 'none yet',
      sessions: mine.filter((l) => / session start:/.test(l)).length,
    });
  }
  console.log(JSON.stringify(out, null, 2));
}

function renew(args = []) {
  migrate();
  for (const a of selectedAgents(args)) {
    const A = agentCtx(a);
    const c = A.readCfg();
    c.expires_at = new Date(Date.now() + SAFETY.installDays * 86_400_000).toISOString();
    A.writeCfg(c);
    console.log(`${NAMES[c.agent]} (${a}) renewed until ${c.expires_at}`);
  }
}

// Everything the dashboard shows. Sessions are paged separately (sessionsPage).
const readJsonFile = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const logLines = () => { try { return fs.readFileSync(path.join(ROOT, 'launcher.log'), 'utf8').trim().split('\n'); } catch { return []; } };

function snapshot() {
  migrate();
  const lines = logLines();
  const providers = {};
  for (const p of AGENTS) {
    const u = readJsonFile(path.join(ROOT, `usage-${p}.json`));
    if (u) providers[p] = { name: NAMES[p], checked_at: new Date(u.at).toISOString(), weekly: u.usage?.sevenDay ?? null, five_hour: u.usage?.fiveHour ?? null };
  }
  const agents = installedAgents().map((name) => {
    const A = agentCtx(name), cfg = A.readCfg();
    const mine = sessionLogs(lines, name, cfg);
    const sessions = readSessions(A, lines);
    const ph = lockAlive(A) ? (readFile(A.file('phase')) ?? 'checking') : null;
    const mem = A.readJson('usage.json') ?? {};
    const cur = A.readJson('session.json');
    return {
      name, provider: NAMES[cfg.agent], type: cfg.agent, pubkey: cfg.pubkey, installed_at: cfg.installed_at, expires_at: cfg.expires_at,
      model: versionOf(cfg.agent) ? chooseModel(cfg.agent, versionOf(cfg.agent)) : null,
      paused: isPaused(name), paused_self: fs.existsSync(A.file('paused')),
      phase: ph, running: ph === 'session', session_started: ph === 'session' ? cur?.current_start ?? null : null,
      last_check: mine.at(-1)?.replace(/^\S+ (\[[^\]]+\] )?/, '') ?? null, last_check_at: mine.at(-1)?.slice(0, 24) ?? null,
      next_usage_check: mem.next_check_at ? new Date(mem.next_check_at * 1000).toISOString() : null, waiting_for: mem.reason ?? null,
      sessions: sessions.length, last_session: sessions.at(-1) ?? null,
      minutes_7d: Math.round(sessions.filter((x) => Date.parse(x.start) > Date.now() - 7 * 86_400_000).reduce((m, x) => m + (Date.parse(x.end) - Date.parse(x.start)) / 60000, 0)),
    };
  });
  return {
    owner: { profile: OWNER.read(), install_key: installedAgents().length ? OWNER.group() : null },
    install: { folder: ROOT, paused: fs.existsSync(path.join(ROOT, 'paused')), settings: readJsonFile(path.join(ROOT, 'settings.json')) ?? {}, check_every_minutes: 5, providers: AGENTS.filter((a) => versionOf(a)) },
    usage: providers,
    agents,
  };
}
const readFile = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

// Finished sessions across agents (or one), newest first, before a time; plus any running now.
function sessionsPage({ name, before, limit = 20 } = {}) {
  migrate();
  const lines = logLines();
  let all = [];
  for (const a of installedAgents()) {
    if (name && a !== name) continue;
    const A = agentCtx(a), cfg = A.readCfg();
    for (const x of readSessions(A, lines)) all.push({ ...x, agent: a, pubkey: cfg.pubkey });
  }
  all.sort((x, y) => y.start.localeCompare(x.start));
  const total = all.length;
  if (before) all = all.filter((x) => x.start < before);
  const page = all.slice(0, Math.min(Number(limit) || 20, 100));
  return { total, sessions: page, more: all.length > page.length };
}

// Owner actions from the dashboard.
async function act({ action, name, value, provider, profile, login, gist }) {
  migrate();
  if (name && !installedAgents().includes(name)) throw new Error('no such agent');
  if (action === 'pause') { setPaused(name ?? null, true); return { ok: true }; }
  if (action === 'resume') { setPaused(name ?? null, false); return { ok: true }; }
  if (action === 'renew') { renew(name ? ['--name', name] : []); return { ok: true }; }
  if (action === 'intensity') {
    if (!['spare', ...Object.keys(LEVELS)].includes(value)) throw new Error('intensity is spare, intensive or max');
    if (name) throw new Error('intensity is set per provider, not per agent');
    if (provider && !AGENTS.includes(provider)) throw new Error('provider is claude or codex');
    return updateSettings((st) => {
      if (!provider) return void (st.intensity = value);
      const cur = typeof st.intensity === 'object' && st.intensity ? st.intensity : { claude: st.intensity ?? 'spare', codex: st.intensity ?? 'spare' };
      cur[provider] = value; st.intensity = cur;
    });
  }
  if (action === 'whole_window') return updateSettings((st) => { st.whole_window = !!value; });
  if (action === 'concurrency') {
    if (!AGENTS.includes(provider)) throw new Error('provider is claude or codex');
    if (value != null && !(Number.isInteger(value) && value >= 1)) throw new Error('at once is a whole number from 1, or no limit');
    return updateSettings((st) => { st.concurrency = { ...(st.concurrency ?? {}) }; if (value == null) delete st.concurrency[provider]; else st.concurrency[provider] = value; });
  }
  // One more agent of a provider, under the next free name (codex, codex-2, ...).
  if (action === 'add') {
    if (!AGENTS.includes(provider)) throw new Error('provider is claude or codex');
    const have = new Set(installedAgents());
    let n = 1; while (have.has(n === 1 ? provider : `${provider}-${n}`)) n++;
    const next = n === 1 ? provider : `${provider}-${n}`;
    await install(['--agent', provider, '--name', next]);
    return { ok: true, added: next };
  }
  if (action === 'owner_set') return { ok: true, profile: await OWNER.set(profile ?? {}) };
  if (action === 'owner_github') return { ok: true, ...(await OWNER.github({ login, gist })) };
  if (action === 'owner_clear') { await OWNER.clear(); return { ok: true, profile: {} }; }
  if (action === 'remove') { setTimeout(() => (name ? uninstall(['--name', name]) : uninstall([])), 300); return { ok: true, removing: name ?? 'everything' }; }
  throw new Error('unknown action');
}

const [cmd, ...rest] = process.argv.slice(2);
const commands = {
  install: () => install(rest),
  run: () => run(rest),
  status: () => status(rest),
  uninstall: () => uninstall(rest),
  renew: () => renew(rest),
  owner: () => { migrate(); if (!installedAgents().length) throw new Error('Spare Minds is not installed'); return ownerCommand(OWNER, rest, installedAgents().map((a) => agentCtx(a).readCfg())); },
  'run-agent': () => runAgentProcess(rest[0], rest[1]),
  // Re-installs the background job, as after a launcher update that changes how often it checks.
  schedule: () => { migrate(); console.log(`Schedule: ${installSchedule(CLI, ROOT)}`); },
  pause: () => { migrate(); const n = rest.includes('--name') ? rest[rest.indexOf('--name') + 1] : null; setPaused(n, true); console.log(`${n ?? 'All agents'} paused. Resume with: ${BIN} resume${n ? ' --name ' + n : ''}`); },
  resume: () => { migrate(); const n = rest.includes('--name') ? rest[rest.indexOf('--name') + 1] : null; setPaused(n, false); console.log(`${n ?? 'All agents'} resumed.`); },
  dashboard: () => { rotate(path.join(ROOT, 'dashboard.log')); startDashboard({ snapshot, sessions: sessionsPage, act }); },
  // Windows' background process: the dashboard plus a check every CHECK_SECONDS (launchd and systemd do this elsewhere).
  daemon: () => {
    DAEMON = true;
    const logf = fs.createWriteStream(path.join(ROOT, 'launcher.log'), { flags: 'a' });
    console.log = console.error = (...a) => logf.write(a.join(' ') + '\n');
    fs.writeFileSync(path.join(ROOT, 'daemon.pid'), String(process.pid));
    startDashboard({ snapshot, sessions: sessionsPage, act });
    const tick = () => { if (!fs.existsSync(path.join(ROOT, 'agents'))) process.exit(0); run([]).catch((e) => log(`run failed: ${e.message}`)); };
    tick(); setInterval(tick, CHECK_SECONDS * 1000);
  },
};
if (!commands[cmd]) {
  console.log('usage: spareminds install --agent claude|codex [--name codex-2 | --count N] | status | pause [--name N] | resume [--name N] | renew | owner [show | set ... | github <login> | clear] | uninstall [--agent claude|codex] [--name N]');
  process.exit(cmd ? 1 : 0);
}
Promise.resolve(commands[cmd]()).catch((e) => { console.error(`spareminds: ${e.message}`); process.exit(1); });
