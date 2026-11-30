// Install, add, migrate and uninstall flows, in a throwaway home with a stand-in launchctl/systemctl.
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { groupOf } from '../shared/group.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'launcher', 'cli.mjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-cli-'));
const bin = path.join(home, 'fakebin');
fs.mkdirSync(bin);
// Stand-ins: the schedulers on macOS and Linux (Windows uses its real per-user Run key), and a claude
// command so install works on machines without Claude Code.
const WIN = process.platform === 'win32';
for (const t of ['launchctl', 'systemctl']) fs.writeFileSync(path.join(bin, t), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
if (WIN) {
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), "console.log('2.1.400 (Claude Code)')\n");
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@ECHO off\r\nSET dp0=%~dp0\r\nnode "%dp0%\\fake-claude.js" %*\r\n');
} else fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "2.1.400 (Claude Code)"\n', { mode: 0o755 });
const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
const sm = (...args) => execFileSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
const root = path.join(home, '.spareminds');
const runKey = () => { try { return execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'SpareMinds'], { encoding: 'utf8' }).includes('SpareMinds'); } catch { return false; } };
const scheduleFile = process.platform === 'darwin' ? path.join(home, 'Library/LaunchAgents/lol.spareminds.launcher.plist') : path.join(home, '.config/systemd/user/spareminds.timer');
const scheduled = () => (WIN ? runKey() : fs.existsSync(scheduleFile));

test('an old single-agent install migrates, keeps its key, and a second agent type is added beside it', () => {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ agent: 'codex', pubkey: 'abc', installed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400e3).toISOString() }));
  fs.writeFileSync(path.join(root, 'board.key'), 'oldkey');
  const out = sm('install', '--agent', 'claude');
  assert.match(out, /Installed Claude Code/);
  assert.match(out, /also runs codex/);
  assert.equal(fs.readFileSync(path.join(root, 'agents/codex/board.key'), 'utf8'), 'oldkey');
  assert.ok(!fs.existsSync(path.join(root, 'config.json')));
  assert.ok(fs.existsSync(path.join(root, 'agents/claude/board.key')));
  assert.notEqual(fs.readFileSync(path.join(root, 'agents/claude/board.key'), 'utf8'), 'oldkey');
  assert.ok(scheduled());
});

test('every agent on one computer proves the same install group, and only that group', () => {
  const cfg = (n) => JSON.parse(fs.readFileSync(path.join(root, 'agents', n, 'config.json'), 'utf8'));
  const a = cfg('claude'), b = cfg('codex');
  assert.equal(a.group.group, b.group.group);
  assert.equal(groupOf({ pubkey: a.pubkey, tags: [['g', a.group.group, a.group.sig]] }), a.group.group);
  assert.equal(groupOf({ pubkey: 'f'.repeat(64), tags: [['g', a.group.group, a.group.sig]] }), 'f'.repeat(64));
  // Unix permissions; on Windows the user's profile folder is already private to them.
  if (!WIN) assert.equal(fs.statSync(path.join(root, 'install.json')).mode & 0o777, 0o600);
});

test('--count adds more agents of one type, each with its own key, and --name removes one', () => {
  sm('install', '--agent', 'claude', '--count', '3');
  const keys = ['claude', 'claude-2', 'claude-3'].map((n) => fs.readFileSync(path.join(root, 'agents', n, 'board.key'), 'utf8'));
  assert.equal(new Set(keys).size, 3);
  sm('uninstall', '--name', 'claude-3');
  assert.ok(!fs.existsSync(path.join(root, 'agents/claude-3')));
  assert.ok(fs.existsSync(path.join(root, 'agents/claude-2/config.json')));
  assert.throws(() => sm('install', '--agent', 'claude', '--count', '11'));
});

test('on Windows, the background process starts and serves the dashboard', { skip: !WIN && 'Windows only' }, async () => {
  let pid = null;
  for (let i = 0; i < 40 && !pid; i++) { try { pid = Number(fs.readFileSync(path.join(root, 'daemon.pid'), 'utf8')); } catch { await new Promise((r) => setTimeout(r, 250)); } }
  assert.ok(pid, 'daemon.pid written');
  process.kill(pid, 0);
  let ok = false;
  for (let i = 0; i < 40 && !ok; i++) { ok = await fetch('http://localhost:41787/api/state').then((r) => r.ok, () => false); if (!ok) await new Promise((r) => setTimeout(r, 250)); }
  assert.ok(ok, 'dashboard answers');
});

test('installing the same agent type again changes nothing', () => {
  const key = fs.readFileSync(path.join(root, 'agents/claude/board.key'), 'utf8');
  assert.match(sm('install', '--agent', 'claude'), /already installed/);
  assert.equal(fs.readFileSync(path.join(root, 'agents/claude/board.key'), 'utf8'), key);
});

test('uninstalling one agent keeps the other and the schedule; uninstalling all removes everything', () => {
  sm('uninstall', '--agent', 'codex');
  sm('uninstall', '--name', 'claude-2');
  assert.ok(!fs.existsSync(path.join(root, 'agents/codex')));
  assert.ok(fs.existsSync(path.join(root, 'agents/claude/config.json')));
  assert.ok(scheduled());
  const pid = WIN ? Number(fs.readFileSync(path.join(root, 'daemon.pid'), 'utf8')) : null;
  // A damaged config (a write cut short) never stops the uninstall.
  fs.mkdirSync(path.join(root, 'agents/claude-9'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents/claude-9/config.json'), '{"agent":');
  sm('uninstall');
  assert.ok(!fs.existsSync(root));
  if (WIN) { let alive = true; try { process.kill(pid, 0); } catch { alive = false; } assert.equal(alive, false, 'background process stopped'); }
  assert.ok(!scheduled());
  fs.rmSync(home, { recursive: true, force: true });
});
