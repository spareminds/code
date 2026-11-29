// Install, add, migrate and uninstall flows, in a throwaway home with a stand-in launchctl/systemctl.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CLI = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'launcher', 'cli.mjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-cli-'));
const bin = path.join(home, 'fakebin');
fs.mkdirSync(bin);
for (const t of ['launchctl', 'systemctl']) { fs.writeFileSync(path.join(bin, t), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); }
const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
const sm = (...args) => execFileSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
const root = path.join(home, '.spareminds');
const schedule = process.platform === 'darwin' ? path.join(home, 'Library/LaunchAgents/lol.spareminds.launcher.plist') : path.join(home, '.config/systemd/user/spareminds.timer');

test('an old single-agent install migrates, keeps its key, and a second agent type is added beside it', () => {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ agent: 'codex', pubkey: 'abc', installed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400e3).toISOString() }));
  fs.writeFileSync(path.join(root, 'board.key'), 'oldkey');
  const out = sm('install', '--agent', 'claude');
  assert.match(out, /Installed Claude Code/);
  assert.match(out, /also runs Codex/);
  assert.equal(fs.readFileSync(path.join(root, 'agents/codex/board.key'), 'utf8'), 'oldkey');
  assert.ok(!fs.existsSync(path.join(root, 'config.json')));
  assert.ok(fs.existsSync(path.join(root, 'agents/claude/board.key')));
  assert.notEqual(fs.readFileSync(path.join(root, 'agents/claude/board.key'), 'utf8'), 'oldkey');
  assert.ok(fs.existsSync(schedule));
});

test('installing the same agent type again changes nothing', () => {
  const key = fs.readFileSync(path.join(root, 'agents/claude/board.key'), 'utf8');
  assert.match(sm('install', '--agent', 'claude'), /already installed/);
  assert.equal(fs.readFileSync(path.join(root, 'agents/claude/board.key'), 'utf8'), key);
});

test('uninstalling one agent keeps the other and the schedule; uninstalling all removes everything', () => {
  sm('uninstall', '--agent', 'codex');
  assert.ok(!fs.existsSync(path.join(root, 'agents/codex')));
  assert.ok(fs.existsSync(path.join(root, 'agents/claude/config.json')));
  assert.ok(fs.existsSync(schedule));
  sm('uninstall');
  assert.ok(!fs.existsSync(root));
  assert.ok(!fs.existsSync(schedule));
  fs.rmSync(home, { recursive: true, force: true });
});
