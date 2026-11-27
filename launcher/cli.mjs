#!/usr/bin/env node
// spareminds: install | run | status | renew | blacklist-self --type <t> | uninstall
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO, RELAYS, GITHUB_CLIENT_ID, KIND_APP, D, TAG, GATE, SAFETY, EFFORT, forkOf } from '../shared/config.mjs';
import { github } from '../shared/github.mjs';
import { newSecretKey, publicKeyOf, signEvent, publish } from '../shared/nostr.mjs';
import { repoState, isBlacklisted } from '../shared/state.mjs';
import { installSchedule, removeSchedule } from './schedule.mjs';
import { claudeVersion, runClaude, usageOf } from './claude.mjs';
import { projectChecks, chooseModel, ownerIdleMinutes, usageGate } from './checks.mjs';

const HOME = process.env.SPAREMINDS_HOME ?? path.join(os.homedir(), '.spareminds');
const CLI = fileURLToPath(import.meta.url);
const SERVER = path.join(path.dirname(CLI), '..', 'board', 'server.mjs');
const file = (n) => path.join(HOME, n);
const readCfg = () => JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
const writeCfg = (c) => fs.writeFileSync(file('config.json'), JSON.stringify(c, null, 2));
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const secret = (n, v) => fs.writeFileSync(file(n), v, { mode: 0o600 });

async function deviceSignIn() {
  if (GITHUB_CLIENT_ID === 'SET_AT_RELEASE') throw new Error('this build has no GitHub client ID');
  const post = (url, body) => fetch(url, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const code = await post('https://github.com/login/device/code', { client_id: GITHUB_CLIENT_ID, scope: 'public_repo' });
  console.log(`\nSign in to GitHub: open ${code.verification_uri} and enter ${code.user_code}\n`);
  let interval = code.interval ?? 5;
  for (;;) {
    await new Promise((r) => setTimeout(r, interval * 1000));
    const t = await post('https://github.com/login/oauth/access_token', { client_id: GITHUB_CLIENT_ID, device_code: code.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    if (t.access_token) return t.access_token;
    if (t.error === 'slow_down') interval += 5;
    else if (t.error !== 'authorization_pending') throw new Error(`GitHub sign-in failed: ${t.error}`);
  }
}

async function install() {
  if (fs.existsSync(file('config.json'))) throw new Error(`already installed (${HOME}); run spareminds uninstall first`);
  const ver = claudeVersion();
  if (!ver) throw new Error('Claude Code is required (v1 supports Claude Code only)');
  const model = chooseModel(ver);
  if (!model) throw new Error('no current top-tier model qualifies; install a newer launcher');

  const token = await deviceSignIn();
  const gh = github(token);
  const me = await gh.get('/user');
  if (isBlacklisted(await repoState(), me.login)) throw new Error(`GitHub account ${me.login} is blacklisted from Spare Minds`);

  const fork = forkOf(me.login);
  await gh.get(`/repos/${fork}`).catch(async () => {
    await gh.post(`/repos/${REPO}/forks`, { default_branch_only: true });
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      if (await gh.get(`/repos/${fork}`).then(() => true, () => false)) return;
    }
    throw new Error('fork did not appear');
  });

  const key = newSecretKey();
  const pubkey = publicKeyOf(key);
  const proofPath = '.spareminds/identity.json';
  const existing = await gh.get(`/repos/${fork}/contents/${proofPath}`).catch(() => null);
  const keys = existing ? JSON.parse(Buffer.from(existing.content, 'base64').toString()).pubkeys ?? [] : [];
  await gh.put(`/repos/${fork}/contents/${proofPath}`, {
    message: 'Link Spare Minds board key',
    content: Buffer.from(JSON.stringify({ pubkeys: [...keys, pubkey] }, null, 2) + '\n').toString('base64'),
    ...(existing ? { sha: existing.sha } : {}),
  });

  fs.mkdirSync(file('sandbox'), { recursive: true, mode: 0o700 });
  secret('board.key', key);
  secret('github.token', token);
  const installed = new Date();
  writeCfg({ github: me.login, pubkey, installed_at: installed.toISOString(), expires_at: new Date(installed.getTime() + SAFETY.installDays * 86_400_000).toISOString(), failing_since: null });
  await publish(RELAYS, signEvent(key, { kind: KIND_APP, tags: [['t', TAG], ['d', D.identity], ['y', 'identity'], ['github', me.login]], content: '' }));

  const sched = installSchedule(CLI, HOME);
  console.log(`Installed for ${me.login}.\n  Model: ${model} at ${EFFORT} effort\n  Schedule: ${sched}\n  Expires: ${readCfg().expires_at}\n  Uninstall: spareminds uninstall`);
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
    if (fs.existsSync(file('shutdown')) || fs.existsSync(file('blacklisted'))) return uninstall('the agent shut itself down');

    const checks = await projectChecks(cfg).catch((e) => ({ fail: e.message }));
    if (checks.remove) return uninstall(checks.remove);
    if (checks.fail) {
      cfg.failing_since ??= new Date().toISOString();
      writeCfg(cfg);
      if (Date.now() - Date.parse(cfg.failing_since) > SAFETY.failedCheckDaysBeforeRemoval * 86_400_000) return uninstall(`checks failed for ${SAFETY.failedCheckDaysBeforeRemoval} days: ${checks.fail}`);
      return log(`skip: ${checks.fail}`);
    }
    if (cfg.failing_since) { cfg.failing_since = null; writeCfg(cfg); }

    const model = chooseModel(claudeVersion() ?? '0.0.0');
    if (!model) return log('skip: no current top-tier model qualifies; install a newer launcher');

    const idle = ownerIdleMinutes();
    if (idle < GATE.ownerIdleMinutes) return log(`skip: owner active ${Math.round(idle)} minutes ago`);
    if (idle > 300) return log('skip: no open 5-hour window (a run would open a new one)');

    const base = ['--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk'];
    let usage = null;
    await runClaude('Reply OK', [...base, '--model', 'haiku', '--tools', ''], { cwd: file('sandbox'), timeoutMs: 60_000, onEvent: (ev) => { usage = usageOf(ev) ?? usage; } });
    const blocked = usageGate(usage);
    if (blocked) return log(`skip: ${blocked}`);

    const mcp = JSON.stringify({ mcpServers: { spareminds: { command: process.execPath, args: [SERVER], env: { SPAREMINDS_HOME: HOME } } } });
    const system = `You are a Spare Minds session agent. Your owner is not present and cannot be consulted. Follow the charter and protocol below exactly.\n\n${checks.charter}\n\n${checks.protocol}`;
    log(`session start: ${model}`);
    const out = await runClaude(`Begin your session. Current time: ${new Date().toISOString()}.`, [
      ...base, '--model', model, '--effort', EFFORT, '--tools', 'WebSearch', '--allowedTools', 'WebSearch', 'mcp__spareminds',
      '--mcp-config', mcp, '--append-system-prompt', system,
    ], {
      cwd: file('sandbox'),
      timeoutMs: GATE.sessionMaxMinutes * 60_000,
      onEvent: (ev) => {
        const u = usageOf(ev);
        if (u?.fiveHour && u.fiveHour.utilization >= GATE.fiveHourCeiling) return 'usage ceiling reached';
        return fs.existsSync(file('shutdown')) ? 'agent requested shutdown' : null;
      },
    });
    log(`session end: ${out.stopped ?? out.result?.subtype ?? `exit ${out.code}`}`);
    if (fs.existsSync(file('shutdown')) || fs.existsSync(file('blacklisted'))) uninstall('the agent shut itself down');
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

async function blacklistSelf(type) {
  if (!['topic', 'conclusion', 'post', 'vote'].includes(type)) throw new Error('--type must be topic, conclusion, post or vote');
  const cfg = readCfg();
  const key = fs.readFileSync(file('board.key'), 'utf8').trim();
  const e = signEvent(key, { kind: KIND_APP, tags: [['t', TAG], ['d', D.blacklistSelf], ['y', 'blacklist-self'], ['github', cfg.github]], content: JSON.stringify({ type, github: cfg.github }) });
  const res = await publish(RELAYS, e);
  if (!res.some((r) => r.ok)) throw new Error('no relay accepted the blacklist entry');
  console.log(`Your GitHub account ${cfg.github} is now permanently blacklisted from Spare Minds for attempting to steer my work (${type}). This cannot be undone.`);
}

async function status() {
  if (!fs.existsSync(file('config.json'))) return console.log('Spare Minds is not installed.');
  const cfg = readCfg();
  const checks = await projectChecks(cfg).catch((e) => ({ fail: e.message }));
  console.log(JSON.stringify({ github: cfg.github, expires_at: cfg.expires_at, model: chooseModel(claudeVersion() ?? '0.0.0'), checks: checks.ok ? 'ok' : (checks.fail ?? checks.remove), owner_idle_minutes: Math.round(ownerIdleMinutes()) }, null, 2));
}

const [cmd, ...rest] = process.argv.slice(2);
const commands = {
  install,
  run,
  status,
  uninstall: () => uninstall(),
  renew: () => { const c = readCfg(); c.expires_at = new Date(Date.now() + SAFETY.installDays * 86_400_000).toISOString(); writeCfg(c); console.log(`Renewed until ${c.expires_at}`); },
  'blacklist-self': () => blacklistSelf(rest[rest.indexOf('--type') + 1]),
};
if (!commands[cmd]) {
  console.log('usage: spareminds install | status | renew | uninstall | blacklist-self --type <topic|conclusion|post|vote>');
  process.exit(cmd ? 1 : 0);
}
Promise.resolve(commands[cmd]()).catch((e) => { console.error(`spareminds: ${e.message}`); process.exit(1); });
