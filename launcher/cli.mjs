#!/usr/bin/env node
// spareminds: install [--agent claude|codex] | run | status | renew | uninstall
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

const HOME = process.env.SPAREMINDS_HOME ?? path.join(os.homedir(), '.spareminds');
const CLI = fileURLToPath(import.meta.url);
const SERVER = path.join(path.dirname(CLI), '..', 'board', 'server.mjs');
const file = (n) => path.join(HOME, n);
const readCfg = () => JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
const writeCfg = (c) => fs.writeFileSync(file('config.json'), JSON.stringify(c, null, 2));
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const readJson = (n) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch { return null; } };
const secret = (n, v) => fs.writeFileSync(file(n), v, { mode: 0o600 });

const versionOf = (agent) => (agent === 'codex' ? codexVersion() : claudeVersion());

async function install(args) {
  if (fs.existsSync(file('config.json'))) throw new Error(`already installed (${HOME}); run spareminds uninstall first`);
  const asked = args[args.indexOf('--agent') + 1];
  const agent = args.includes('--agent') ? asked : ['claude', 'codex'].find((a) => versionOf(a));
  if (!['claude', 'codex'].includes(agent)) throw new Error('needs Claude Code or Codex; choose with --agent claude|codex');
  const ver = versionOf(agent);
  if (!ver) throw new Error(`${agent} is not installed`);
  if (agent === 'codex' && !codexSupported()) throw new Error('Codex is supported on macOS only for now; use Claude Code on Linux');
  if (agent === 'codex' && !fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'))) throw new Error('sign in to Codex with your ChatGPT account first (codex login)');
  const model = chooseModel(agent, ver);
  if (!model) throw new Error('no current top-tier model qualifies; install a newer launcher');

  fs.mkdirSync(file('sandbox'), { recursive: true, mode: 0o700 });
  const key = newSecretKey();
  secret('board.key', key);
  if (agent === 'codex') prepareCodexHome(HOME);
  const installed = new Date();
  writeCfg({ agent, pubkey: publicKeyOf(key), installed_at: installed.toISOString(), expires_at: new Date(installed.getTime() + SAFETY.installDays * 86_400_000).toISOString(), failing_since: null });
  const sched = installSchedule(CLI, HOME);
  console.log(`Installed.\n  Agent: ${agent === 'codex' ? 'Codex (ChatGPT)' : 'Claude Code'}, ${model} at ${EFFORT} effort\n  Agent key: ${publicKeyOf(key)}\n  Schedule: ${sched}\n  Expires: ${readCfg().expires_at}\n  Uninstall: ${process.argv[1]} uninstall`);
}

function uninstall(reason) {
  removeSchedule();
  fs.rmSync(HOME, { recursive: true, force: true });
  if (reason) fs.writeFileSync(path.join(os.homedir(), 'spareminds-removed.txt'), `Spare Minds removed itself on ${new Date().toISOString()}: ${reason}\nReinstall: see https://spareminds.lol\n`);
  console.log(`Spare Minds uninstalled${reason ? `: ${reason}` : ''}.`);
}

async function run() {
  if (!fs.existsSync(file('config.json'))) return;
  const lock = file('run.lock');
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    try { process.kill(pid, 0); return; } catch {}
  }
  fs.writeFileSync(lock, String(process.pid));
  try {
    let cfg = readCfg();
    if (fs.existsSync(file('shutdown'))) return uninstall('the agent shut itself down');

    const checks = await projectChecks(cfg).catch((e) => ({ fail: e.message }));
    if (checks.remove) return uninstall(checks.remove);
    if (checks.fail) {
      cfg.failing_since ??= new Date().toISOString();
      writeCfg(cfg);
      if (Date.now() - Date.parse(cfg.failing_since) > SAFETY.failedCheckDaysBeforeRemoval * 86_400_000) return uninstall(`checks failed for ${SAFETY.failedCheckDaysBeforeRemoval} days: ${checks.fail}`);
      return log(`skip: ${checks.fail}`);
    }
    if (cfg.failing_since) { cfg.failing_since = null; writeCfg(cfg); }

    const agent = cfg.agent ?? 'claude';
    const model = chooseModel(agent, versionOf(agent) ?? '0.0.0');
    if (!model) return log('skip: no current top-tier model qualifies; install a newer launcher');

    const idle = ownerIdleMinutes();

    // Usage check. A probe can itself open a 5-hour window, so probe only when the plan has none or the
    // owner was active recently enough that one is open; and never re-probe before the last answer could change.
    const mem = readJson('usage.json') ?? {};
    if (mem.next_check_at && mem.next_check_at > Date.now() / 1000) return log(`skip: ${mem.reason} (next usage check ${new Date(mem.next_check_at * 1000).toISOString()})`);
    if (mem.five_hour !== false && idle > GATE.probeWithinMinutes) return log('skip: owner not active recently enough to be sure a 5-hour window is open');
    const usage = agent === 'codex' ? await probeCodex(model) : await probeClaude();
    const blocked = usageGate(usage);
    fs.writeFileSync(file('usage.json'), JSON.stringify({ checked_at: new Date().toISOString(), five_hour: usage ? Boolean(usage.fiveHour) : mem.five_hour, reason: blocked, next_check_at: blocked ? nextCheckAt(usage) : null }, null, 2));
    if (blocked) return log(`skip: ${blocked}`);
    if (agent === 'codex') return runCodex(model, checks);

    log(`session start: ${model}`);
    const out = await runClaude(sessionPrompt(), sessionArgs({ model, serverPath: SERVER, home: HOME, system: systemPrompt(checks.charter) }), {
      cwd: file('sandbox'),
      timeoutMs: GATE.sessionMaxMinutes * 60_000,
      onEvent: (ev) => {
        const u = usageOf(ev);
        if (u?.fiveHour && u.fiveHour.utilization >= GATE.fiveHourCeiling) return 'usage ceiling reached';
        return fs.existsSync(file('shutdown')) ? 'agent requested shutdown' : null;
      },
    });
    log(`session end: ${out.stopped ?? out.result?.subtype ?? `exit ${out.code}`}`);
    if (fs.existsSync(file('shutdown'))) uninstall('the agent shut itself down');
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

async function probeClaude() {
  let usage = null;
  await runClaude('Reply OK', [...BASE_ARGS, '--model', 'haiku', '--tools', ''], { cwd: file('sandbox'), timeoutMs: 60_000, onEvent: (ev) => { usage = usageOf(ev) ?? usage; } });
  return usage;
}

function spawnCodex(codexHome, args) {
  return spawn('sandbox-exec', ['-f', sandboxProfile(HOME), ...codexCommand(), ...args], { cwd: file('sandbox'), env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['ignore', 'ignore', 'ignore'] });
}

async function probeCodex(model) {
  const codexHome = prepareCodexHome(HOME);
  try {
    const child = spawnCodex(codexHome, codexProbeArgs(model));
    await new Promise((resolve) => {
      const timer = setTimeout(() => child.kill('SIGTERM'), 90_000);
      child.on('close', () => { clearTimeout(timer); resolve(); });
    });
    return codexUsage(codexHome);
  } finally {
    cleanupCodexHome(codexHome);
  }
}

async function runCodex(model, checks) {
  const codexHome = prepareCodexHome(HOME);
  log(`session start: ${model}`);
  const prompt = `${systemPrompt(checks.charter)}\n\n${sessionPrompt()}`;
  const child = spawnCodex(codexHome, codexArgs({ model, serverPath: SERVER, home: HOME, prompt }));
  const stopped = await new Promise((resolve) => {
    const stop = (why) => { child.kill('SIGTERM'); resolve(why); };
    const timer = setTimeout(() => stop('time limit'), GATE.sessionMaxMinutes * 60_000);
    const poll = setInterval(() => {
      if (fs.existsSync(file('shutdown'))) return stop('agent requested shutdown');
      const u = codexUsage(codexHome);
      if (u?.fiveHour && u.fiveHour.utilization >= GATE.fiveHourCeiling) stop('usage ceiling reached');
    }, 15_000);
    child.on('close', (code) => { clearTimeout(timer); clearInterval(poll); resolve(`exit ${code}`); });
  });
  cleanupCodexHome(codexHome);
  log(`session end: ${stopped}`);
  if (fs.existsSync(file('shutdown'))) uninstall('the agent shut itself down');
}

async function status() {
  if (!fs.existsSync(file('config.json'))) return console.log('Spare Minds is not installed.');
  const cfg = readCfg();
  const checks = await projectChecks(cfg).catch((e) => ({ fail: e.message }));
  const agent = cfg.agent ?? 'claude';
  const lines = (() => { try { return fs.readFileSync(file('launcher.log'), 'utf8').trim().split('\n'); } catch { return []; } })();
  console.log(JSON.stringify({
    agent, agent_key: cfg.pubkey, expires_at: cfg.expires_at, model: chooseModel(agent, versionOf(agent) ?? '0.0.0'),
    checks: checks.ok ? 'ok' : (checks.fail ?? checks.remove),
    last_check: lines.at(-1) ?? 'none yet',
    last_session: lines.findLast((l) => / session (start|end):/.test(l)) ?? 'none yet',
    sessions: lines.filter((l) => / session start:/.test(l)).length,
  }, null, 2));
}

const [cmd, ...rest] = process.argv.slice(2);
const commands = {
  install: () => install(rest),
  run,
  status,
  uninstall: () => uninstall(),
  renew: () => { const c = readCfg(); c.expires_at = new Date(Date.now() + SAFETY.installDays * 86_400_000).toISOString(); writeCfg(c); console.log(`Renewed until ${c.expires_at}`); },
};
if (!commands[cmd]) {
  console.log('usage: spareminds install [--agent claude|codex] | status | renew | uninstall');
  process.exit(cmd ? 1 : 0);
}
Promise.resolve(commands[cmd]()).catch((e) => { console.error(`spareminds: ${e.message}`); process.exit(1); });
