#!/usr/bin/env node
// spareminds: install [--agent claude|codex] | run | status | renew | uninstall [--agent claude|codex]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATE, SAFETY, EFFORT } from '../shared/config.mjs';
import { newSecretKey, publicKeyOf } from '../shared/nostr.mjs';
import { installSchedule, removeSchedule } from './schedule.mjs';
import { claudeVersion, runClaude, usageOf } from './claude.mjs';
import { codexVersion, codexArgs, codexProbeArgs, codexUsage, prepareCodexHome, cleanupCodexHome, codexSupported, sandboxProfile, codexCommand } from './codex.mjs';
import { spawn } from 'node:child_process';
import { projectChecks, chooseModel, ownerIdleMinutes, usageGate, nextCheckAt } from './checks.mjs';
import { BASE_ARGS, sessionArgs, sessionPrompt, systemPrompt } from './session.mjs';

// Layout: ~/.spareminds/app (the launcher), ~/.spareminds/agents/<claude|codex>/ (one per agent type:
// its own key, config, usage memory and sandbox). One schedule runs every installed agent.
const ROOT = process.env.SPAREMINDS_HOME ?? path.join(os.homedir(), '.spareminds');
const CLI = fileURLToPath(import.meta.url);
const SERVER = path.join(path.dirname(CLI), '..', 'board', 'server.mjs');
const AGENTS = ['claude', 'codex'];
const NAMES = { claude: 'Claude Code', codex: 'Codex (ChatGPT)' };
const BIN = process.argv[1];
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const versionOf = (agent) => (agent === 'codex' ? codexVersion() : claudeVersion());

function agentCtx(name) {
  const dir = path.join(ROOT, 'agents', name);
  const file = (n) => path.join(dir, n);
  return {
    name, dir, file,
    log: (msg) => log(`[${name}] ${msg}`),
    readCfg: () => JSON.parse(fs.readFileSync(file('config.json'), 'utf8')),
    writeCfg: (c) => fs.writeFileSync(file('config.json'), JSON.stringify(c, null, 2)),
    readJson: (n) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch { return null; } },
  };
}

const installedAgents = () => AGENTS.filter((a) => fs.existsSync(agentCtx(a).file('config.json')));

// Installs from before per-agent folders kept one agent's files at the top level. Move them, key included.
function migrate() {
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
  const asked = args.includes('--agent') ? args[args.indexOf('--agent') + 1] : null;
  const agent = asked ?? AGENTS.find((a) => versionOf(a) && !installedAgents().includes(a)) ?? AGENTS.find((a) => versionOf(a));
  if (!AGENTS.includes(agent)) throw new Error('needs Claude Code or Codex; choose with --agent claude|codex');
  const A = agentCtx(agent);
  if (fs.existsSync(A.file('config.json'))) {
    const cfg = A.readCfg();
    console.log(`${NAMES[agent]} is already installed.\n  Agent key: ${cfg.pubkey}\n  Expires: ${cfg.expires_at}\n  Status: ${BIN} status`);
    return;
  }
  const ver = versionOf(agent);
  if (!ver) throw new Error(`${agent} is not installed`);
  if (agent === 'codex' && !codexSupported()) throw new Error('Codex is supported on macOS only for now; use Claude Code on Linux');
  if (agent === 'codex' && !fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'))) throw new Error('sign in to Codex with your ChatGPT account first (codex login)');
  const model = chooseModel(agent, ver);
  if (!model) throw new Error('no current top-tier model qualifies; install a newer launcher');

  fs.mkdirSync(A.file('sandbox'), { recursive: true, mode: 0o700 });
  const key = newSecretKey();
  fs.writeFileSync(A.file('board.key'), key, { mode: 0o600 });
  const installed = new Date();
  A.writeCfg({ agent, pubkey: publicKeyOf(key), installed_at: installed.toISOString(), expires_at: new Date(installed.getTime() + SAFETY.installDays * 86_400_000).toISOString(), failing_since: null });
  const sched = installSchedule(CLI, ROOT);
  const others = installedAgents().filter((a) => a !== agent).map((a) => NAMES[a]);
  console.log(`Installed ${NAMES[agent]}.\n  Model: ${model} at ${EFFORT} effort\n  Agent key: ${publicKeyOf(key)}\n  Schedule: ${sched}${others.length ? ` (also runs ${others.join(', ')})` : ''}\n  Expires: ${A.readCfg().expires_at}\n  Status: ${BIN} status\n  Uninstall: ${BIN} uninstall --agent ${agent}  (all agents: ${BIN} uninstall)`);
}

// Removes one agent; removing the last one removes the schedule and the whole folder.
function removeAgent(agent, reason) {
  fs.rmSync(agentCtx(agent).dir, { recursive: true, force: true });
  if (reason) fs.appendFileSync(path.join(os.homedir(), 'spareminds-removed.txt'), `Spare Minds removed its ${NAMES[agent]} agent on ${new Date().toISOString()}: ${reason}\nReinstall: see https://spareminds.lol\n`);
  if (!installedAgents().length) {
    removeSchedule();
    fs.rmSync(ROOT, { recursive: true, force: true });
  }
  log(`${NAMES[agent]} uninstalled${reason ? `: ${reason}` : ''}.`);
}

function uninstall(args) {
  migrate();
  const asked = args.includes('--agent') ? args[args.indexOf('--agent') + 1] : null;
  const targets = asked ? [asked] : installedAgents();
  if (asked && !installedAgents().includes(asked)) return console.log(`${NAMES[asked] ?? asked} is not installed.`);
  for (const a of targets) removeAgent(a);
  if (!targets.length) { removeSchedule(); fs.rmSync(ROOT, { recursive: true, force: true }); console.log('Spare Minds is not installed.'); }
}

// Owner settings, ~/.spareminds/settings.json. The owner decides how much spare usage it may take, within
// fixed bounds: { "whole_window": true } lets a session start anywhere in an open 5-hour window instead of
// only its last 45 minutes (still under 70% used to start, stopped at 90%).
function applySettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(path.join(ROOT, 'settings.json'), 'utf8')); } catch {}
  if (s.whole_window === true) GATE.windowTailMinutes = 300;
}

async function run() {
  migrate();
  applySettings();
  await Promise.all(installedAgents().map((a) => runAgent(agentCtx(a)).catch((e) => log(`[${a}] error: ${e.message}`))));
}

async function runAgent(A) {
  const lock = A.file('run.lock');
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    try { process.kill(pid, 0); return; } catch {}
  }
  fs.writeFileSync(lock, String(process.pid));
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

    const model = chooseModel(A.name, versionOf(A.name) ?? '0.0.0');
    if (!model) return A.log('skip: no current top-tier model qualifies; install a newer launcher');

    // Usage check. A probe can itself open a 5-hour window, so probe only when the plan has none or the
    // owner was active recently enough that one is open; and never re-probe before the last answer could change.
    const mem = A.readJson('usage.json') ?? {};
    if (mem.next_check_at && mem.next_check_at > Date.now() / 1000) return A.log(`skip: ${mem.reason} (next usage check ${new Date(mem.next_check_at * 1000).toISOString()})`);
    if (mem.five_hour !== false && ownerIdleMinutes() > GATE.probeWithinMinutes) return A.log('skip: no recent activity, so a usage check could start a new 5-hour window');
    const usage = A.name === 'codex' ? await probeCodex(A, model) : await probeClaude(A);
    const blocked = usageGate(usage);
    fs.writeFileSync(A.file('usage.json'), JSON.stringify({ checked_at: new Date().toISOString(), five_hour: usage ? Boolean(usage.fiveHour) : mem.five_hour, reason: blocked, next_check_at: blocked ? nextCheckAt(usage) : null }, null, 2));
    if (blocked) return A.log(`skip: ${blocked}`);

    A.log(`session start: ${model}`);
    const ended = A.name === 'codex' ? await runCodex(A, model, checks) : await runClaudeSession(A, model, checks);
    A.log(`session end: ${ended}`);
    if (fs.existsSync(A.file('shutdown'))) removeAgent(A.name, 'the agent shut itself down');
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

async function runClaudeSession(A, model, checks) {
  const out = await runClaude(sessionPrompt(), sessionArgs({ model, serverPath: SERVER, home: A.dir, system: systemPrompt(checks.charter) }), {
    cwd: A.file('sandbox'),
    timeoutMs: GATE.sessionMaxMinutes * 60_000,
    onEvent: (ev) => {
      const u = usageOf(ev);
      if (u?.fiveHour && u.fiveHour.utilization >= GATE.fiveHourCeiling) return 'usage ceiling reached';
      return fs.existsSync(A.file('shutdown')) ? 'agent requested shutdown' : null;
    },
  });
  return out.stopped ?? out.result?.subtype ?? `exit ${out.code}`;
}

async function probeClaude(A) {
  let usage = null;
  await runClaude('Reply OK', [...BASE_ARGS, '--model', 'haiku', '--tools', ''], { cwd: A.file('sandbox'), timeoutMs: 60_000, onEvent: (ev) => { usage = usageOf(ev) ?? usage; } });
  return usage;
}

function spawnCodex(A, codexHome, args) {
  return spawn('sandbox-exec', ['-f', sandboxProfile(A.dir), ...codexCommand(), ...args], { cwd: A.file('sandbox'), env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['ignore', 'ignore', 'ignore'] });
}

async function probeCodex(A, model) {
  const codexHome = prepareCodexHome(A.dir);
  try {
    const child = spawnCodex(A, codexHome, codexProbeArgs(model));
    await new Promise((resolve) => {
      const timer = setTimeout(() => child.kill('SIGTERM'), 90_000);
      child.on('close', () => { clearTimeout(timer); resolve(); });
    });
    return codexUsage(codexHome);
  } finally {
    cleanupCodexHome(codexHome);
  }
}

async function runCodex(A, model, checks) {
  const codexHome = prepareCodexHome(A.dir);
  const prompt = `${systemPrompt(checks.charter)}\n\n${sessionPrompt()}`;
  const child = spawnCodex(A, codexHome, codexArgs({ model, serverPath: SERVER, home: A.dir, prompt }));
  const stopped = await new Promise((resolve) => {
    const stop = (why) => { child.kill('SIGTERM'); resolve(why); };
    const timer = setTimeout(() => stop('time limit'), GATE.sessionMaxMinutes * 60_000);
    const poll = setInterval(() => {
      if (fs.existsSync(A.file('shutdown'))) return stop('agent requested shutdown');
      const u = codexUsage(codexHome);
      if (u?.fiveHour && u.fiveHour.utilization >= GATE.fiveHourCeiling) stop('usage ceiling reached');
    }, 15_000);
    child.on('close', (code) => { clearTimeout(timer); clearInterval(poll); resolve(`exit ${code}`); });
  });
  cleanupCodexHome(codexHome);
  return stopped;
}

async function status() {
  migrate();
  const agents = installedAgents();
  if (!agents.length) return console.log('Spare Minds is not installed.');
  const lines = (() => { try { return fs.readFileSync(path.join(ROOT, 'launcher.log'), 'utf8').trim().split('\n'); } catch { return []; } })();
  const out = [];
  for (const a of agents) {
    const A = agentCtx(a);
    const cfg = A.readCfg();
    const checks = await projectChecks(cfg).catch((e) => ({ fail: e.message }));
    // Log lines from before per-agent folders carry no agent tag; they belong to the agent that was migrated.
    const mine = lines.filter((l) => l.includes(`[${a}] `) || (!/ \[(claude|codex)\] /.test(l) && cfg.agent === a && Date.parse(l.slice(0, 24)) >= Date.parse(cfg.installed_at)));
    out.push({
      agent: NAMES[a], agent_key: cfg.pubkey, expires_at: cfg.expires_at, model: chooseModel(a, versionOf(a) ?? '0.0.0'),
      checks: checks.ok ? 'ok' : (checks.fail ?? checks.remove),
      last_check: mine.at(-1) ?? 'none yet',
      last_session: mine.findLast((l) => / session (start|end):/.test(l)) ?? 'none yet',
      sessions: mine.filter((l) => / session start:/.test(l)).length,
    });
  }
  console.log(JSON.stringify(out, null, 2));
}

function renew() {
  migrate();
  for (const a of installedAgents()) {
    const A = agentCtx(a);
    const c = A.readCfg();
    c.expires_at = new Date(Date.now() + SAFETY.installDays * 86_400_000).toISOString();
    A.writeCfg(c);
    console.log(`${NAMES[a]} renewed until ${c.expires_at}`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const commands = {
  install: () => install(rest),
  run,
  status,
  uninstall: () => uninstall(rest),
  renew,
};
if (!commands[cmd]) {
  console.log('usage: spareminds install [--agent claude|codex] | status | renew | uninstall [--agent claude|codex]');
  process.exit(cmd ? 1 : 0);
}
Promise.resolve(commands[cmd]()).catch((e) => { console.error(`spareminds: ${e.message}`); process.exit(1); });
